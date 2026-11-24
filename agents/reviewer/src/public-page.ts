import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

/** A requirement source could not be read; the reason is disclosed in the report, never guessed past. */
export class SourceUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceUnavailable";
  }
}

/** One request, pinned to the address the fetcher validated for its host. */
export interface PageTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

export interface PageResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Buffer>;
}

export interface PublicPage {
  /** Where the text came from, after redirects. */
  url: string;
  text: string;
  /** The raw bytes read; with `truncated`, the page was longer. */
  bytes: number;
  truncated: boolean;
  title?: string;
  /** The page's own version markers (ETag, Last-Modified), when it sends any. */
  revision?: string;
}

export type PublicPageFetch = (url: string, signal: AbortSignal) => Promise<PublicPage>;

export interface PublicPageOptions {
  /** Name resolution; the system resolver by default. */
  resolve?: (host: string) => Promise<{ address: string; family: 4 | 6 }[]>;
  /** The HTTPS request itself; tests replace it at this transport boundary. */
  transport?: (target: PageTarget, signal: AbortSignal) => Promise<PageResponse>;
  maxBytes?: number;
  timeoutMs?: number;
}

/** Bytes of a page the reviewer reads at most; the rest is reported as truncated. */
export const MAX_PAGE_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 10_000;
const TEXT_TYPES = new Set(["text/markdown", "text/x-markdown", "text/plain"]);
const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

/** Addresses that are not the public internet: private, loopback, link-local, shared, reserved. */
const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  // IPv4-compatible addresses (deprecated) embed any IPv4 address, loopback and private included;
  // this covers :: and ::1 too.
  ["::", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  // Teredo and 6to4 tunnel to embedded IPv4 addresses the checks above cannot see.
  ["2001::", 32],
  ["2002::", 16],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv6");
}

function isPublic(address: string): boolean {
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (mapped) return isPublic(mapped);
  const family = isIP(address);
  if (family === 0) return false;
  return !NOT_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}

const systemResolve = async (host: string) =>
  (await lookup(host, { all: true, verbatim: true })).map(({ address, family }) => ({
    address,
    family: family === 6 ? (6 as const) : (4 as const),
  }));

/** HTTPS to the validated address only, with the host's name for TLS and no credentials or cookies. */
const httpsTransport = (target: PageTarget, signal: AbortSignal): Promise<PageResponse> =>
  new Promise((resolve, reject) => {
    const outgoing = request(
      {
        protocol: "https:",
        hostname: target.url.hostname,
        servername: target.url.hostname,
        port: 443,
        path: `${target.url.pathname}${target.url.search}`,
        method: "GET",
        headers: {
          accept: "text/markdown, text/plain;q=0.9, text/html;q=0.8",
          "user-agent": "access-guild-reviewer",
        },
        lookup: (_host, options, callback) => {
          const all = (options as { all?: boolean }).all;
          if (all) {
            (callback as (e: null, a: { address: string; family: number }[]) => void)(null, [
              { address: target.address, family: target.family },
            ]);
          } else {
            (callback as (e: null, a: string, f: number) => void)(
              null,
              target.address,
              target.family,
            );
          }
        },
        agent: false,
        signal,
      },
      (incoming) =>
        resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: incoming }),
    );
    outgoing.on("error", reject);
    outgoing.end();
  });

const header = (headers: PageResponse["headers"], name: string) => {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
};

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(code.slice(2), 16) || 0xfffd);
    }
    if (code.startsWith("#")) return String.fromCodePoint(Number(code.slice(1)) || 0xfffd);
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** The readable text of an HTML page: no scripts, styles or markup, block elements on their own lines. */
function htmlText(html: string): { text: string; title?: string } {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const text = decodeEntities(
    html
      .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(
        /<\/?(p|div|section|article|li|ul|ol|h[1-6]|br|tr|table|pre|blockquote)\b[^>]*>/gi,
        "\n",
      )
      .replace(/<[^>]+>/g, " "),
  )
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  const decodedTitle = title ? decodeEntities(title).replace(/\s+/g, " ").trim() : undefined;
  return { text, ...(decodedTitle ? { title: decodedTitle } : {}) };
}

/**
 * A narrow fetch for requirement pages a PR links: public HTTPS on the standard port, no
 * credentials, cookies or proxy, every hop's host resolved and refused unless all its addresses are
 * public (the request then goes to the address that was checked, so a second resolution cannot
 * redirect it), at most three redirects, ten seconds and 256 KiB, and only Markdown, plain text or
 * HTML (reduced to its text). Trusted reviewer code calls it before the review; the model never does.
 */
export function publicPageFetcher(options: PublicPageOptions = {}): PublicPageFetch {
  const resolve = options.resolve ?? systemResolve;
  const transport = options.transport ?? httpsTransport;
  const maxBytes = options.maxBytes ?? MAX_PAGE_BYTES;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  async function target(url: URL): Promise<PageTarget> {
    if (url.protocol !== "https:") throw new SourceUnavailable("only HTTPS pages are read");
    if (url.port && url.port !== "443") {
      throw new SourceUnavailable("only the standard HTTPS port is read");
    }
    if (url.username || url.password) {
      throw new SourceUnavailable("links carrying credentials are not read");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host)
      ? [{ address: host, family: isIP(host) === 6 ? (6 as const) : (4 as const) }]
      : await resolve(host).catch(() => []);
    if (addresses.length === 0) throw new SourceUnavailable(`${host} does not resolve`);
    if (!addresses.every(({ address }) => isPublic(address))) {
      throw new SourceUnavailable(`${host} is not a public address`);
    }
    const [first] = addresses;
    return { url, address: first?.address ?? "", family: first?.family ?? 4 };
  }

  return async (link, outer) => {
    const signal = AbortSignal.any([outer, AbortSignal.timeout(timeoutMs)]);
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      throw new SourceUnavailable("not a valid URL");
    }
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const pinned = await target(url);
      let response: PageResponse;
      try {
        response = await transport(pinned, signal);
      } catch (error) {
        throw new SourceUnavailable(
          signal.aborted
            ? "the page did not answer in time"
            : `unreachable (${(error as Error).name})`,
        );
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = header(response.headers, "location");
        if (!location)
          throw new SourceUnavailable(`redirect ${response.status} without a location`);
        try {
          url = new URL(location, url);
        } catch {
          throw new SourceUnavailable("redirect to an invalid location");
        }
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        throw new SourceUnavailable(
          `answered HTTP ${response.status}: it needs access the reviewer does not have`,
        );
      }
      if (response.status !== 200) throw new SourceUnavailable(`answered HTTP ${response.status}`);
      const type = (header(response.headers, "content-type") ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase();
      if (!type || (!TEXT_TYPES.has(type) && !HTML_TYPES.has(type))) {
        throw new SourceUnavailable(
          `content type ${type || "unknown"} is not a text page the reviewer reads`,
        );
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      try {
        for await (const chunk of response.body) {
          const room = maxBytes - bytes;
          if (chunk.length > room) {
            chunks.push(chunk.subarray(0, room));
            bytes += room;
            truncated = true;
            break;
          }
          chunks.push(chunk);
          bytes += chunk.length;
        }
      } catch {
        throw new SourceUnavailable(
          signal.aborted ? "the page did not answer in time" : "the page stopped mid-answer",
        );
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const converted = HTML_TYPES.has(type) ? htmlText(raw) : { text: raw };
      const etag = header(response.headers, "etag");
      const modified = header(response.headers, "last-modified");
      const revision = [etag ? `ETag ${etag}` : "", modified ? `last modified ${modified}` : ""]
        .filter(Boolean)
        .join(", ");
      return {
        url: url.href,
        text: converted.text,
        bytes,
        truncated,
        ...(converted.title ? { title: converted.title.slice(0, 300) } : {}),
        ...(revision ? { revision: revision.slice(0, 300) } : {}),
      };
    }
    throw new SourceUnavailable(`more than ${MAX_REDIRECTS} redirects`);
  };
}
