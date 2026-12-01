import { describe, expect, it } from "vitest";
import {
  type PageResponse,
  type PageTarget,
  publicPageFetcher,
  SourceUnavailable,
} from "./public-page.ts";

const PUBLIC = "93.184.215.14";

/** A transport that answers by URL, recording which address each request was pinned to. */
function scripted(answers: Record<string, Partial<PageResponse> & { text?: string }>) {
  const seen: PageTarget[] = [];
  const transport = async (target: PageTarget): Promise<PageResponse> => {
    seen.push(target);
    const answer = answers[target.url.href];
    if (!answer) throw new Error(`unexpected request ${target.url.href}`);
    const body = Buffer.from(answer.text ?? "");
    return {
      status: answer.status ?? 200,
      headers: answer.headers ?? { "content-type": "text/markdown; charset=utf-8" },
      body:
        answer.body ??
        (async function* () {
          yield body;
        })(),
    };
  };
  return { seen, transport };
}

const resolveTo =
  (table: Record<string, string[]>) =>
  async (host: string): Promise<{ address: string; family: 4 | 6 }[]> =>
    (table[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

const signal = () => AbortSignal.timeout(5_000);

describe("bounded public page fetch for linked requirements", () => {
  it("reads a public Markdown page over HTTPS from the address it validated, recording its version", async () => {
    const { seen, transport } = scripted({
      "https://docs.example.org/spec.md": {
        text: "# Refunds\n\n- Refunds over 30 days are refused.\n",
        headers: {
          "content-type": "text/markdown",
          etag: '"v7"',
          "last-modified": "Tue, 10 Nov 2026 10:00:00 GMT",
        },
      },
    });
    const fetchPage = publicPageFetcher({
      resolve: resolveTo({ "docs.example.org": [PUBLIC] }),
      transport,
    });
    const page = await fetchPage("https://docs.example.org/spec.md", signal());

    expect(page.text).toBe("# Refunds\n\n- Refunds over 30 days are refused.\n");
    expect(page).toMatchObject({
      url: "https://docs.example.org/spec.md",
      truncated: false,
      revision: 'ETag "v7", last modified Tue, 10 Nov 2026 10:00:00 GMT',
    });
    expect(seen).toEqual([expect.objectContaining({ address: PUBLIC })]);
    expect(seen[0]?.url.username).toBe("");
  });

  it("refuses private, loopback, link-local and internal addresses, before any request", async () => {
    const { seen, transport } = scripted({});
    const fetchPage = publicPageFetcher({
      resolve: resolveTo({
        models: ["172.18.0.3"],
        "metadata.example.org": ["169.254.169.254"],
        "mixed.example.org": [PUBLIC, "10.0.0.8"],
        "v6.example.org": ["::1"],
        "mapped.example.org": ["::ffff:127.0.0.1"],
        "ula.example.org": ["fd00::1"],
        "compatible.example.org": ["::7f00:1"],
        "sixtofour.example.org": ["2002:a9fe:a9fe::1"],
        "teredo.example.org": ["2001:0:4136:e378:8000:63bf:3fff:fdd2"],
      }),
      transport,
    });
    for (const url of [
      "https://models/v1/models",
      "https://metadata.example.org/latest",
      "https://mixed.example.org/spec.md",
      "https://v6.example.org/",
      "https://mapped.example.org/",
      "https://ula.example.org/",
      "https://compatible.example.org/",
      "https://sixtofour.example.org/",
      "https://teredo.example.org/",
      "https://[::127.0.0.1]/spec.md",
      "https://127.0.0.1/spec.md",
      "https://[::1]/spec.md",
      "https://unknown.example.org/spec.md",
    ]) {
      await expect(fetchPage(url, signal())).rejects.toBeInstanceOf(SourceUnavailable);
    }
    expect(seen).toEqual([]);
  });

  it("refuses plain HTTP, other ports and URLs carrying credentials", async () => {
    const { seen, transport } = scripted({});
    const fetchPage = publicPageFetcher({
      resolve: resolveTo({ "docs.example.org": [PUBLIC] }),
      transport,
    });
    for (const url of [
      "http://docs.example.org/spec.md",
      "https://docs.example.org:8443/spec.md",
      "https://user:secret@docs.example.org/spec.md",
    ]) {
      const failure = await fetchPage(url, signal()).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SourceUnavailable);
      expect(String(failure)).not.toContain("secret");
    }
    expect(seen).toEqual([]);
  });

  it("follows a few redirects, checking every hop, and never into a private address", async () => {
    const { transport } = scripted({
      "https://docs.example.org/spec": {
        status: 301,
        headers: { location: "/v2/spec.md" },
      },
      "https://docs.example.org/v2/spec.md": { text: "# Spec v2\n" },
      "https://docs.example.org/sneaky": {
        status: 302,
        headers: { location: "https://internal.example.org/admin" },
      },
      "https://docs.example.org/loop": { status: 302, headers: { location: "/loop" } },
    });
    const fetchPage = publicPageFetcher({
      resolve: resolveTo({
        "docs.example.org": [PUBLIC],
        "internal.example.org": ["192.168.1.4"],
      }),
      transport,
    });

    const page = await fetchPage("https://docs.example.org/spec", signal());
    expect(page).toMatchObject({ text: "# Spec v2\n", url: "https://docs.example.org/v2/spec.md" });
    await expect(fetchPage("https://docs.example.org/sneaky", signal())).rejects.toThrow(
      /not a public address/,
    );
    await expect(fetchPage("https://docs.example.org/loop", signal())).rejects.toThrow(/redirect/);
  });

  it("reads only text pages, turning HTML into its readable text", async () => {
    const { transport } = scripted({
      "https://docs.example.org/spec.html": {
        headers: { "content-type": "text/html; charset=utf-8" },
        text: "<html><head><title>Refund spec</title><style>p{}</style><script>alert(1)</script></head><body><h1>Refunds</h1><p>Refunds over 30&nbsp;days are <b>refused</b> &amp; logged.</p></body></html>",
      },
      "https://docs.example.org/spec.pdf": { headers: { "content-type": "application/pdf" } },
      "https://docs.example.org/private": { status: 403 },
    });
    const fetchPage = publicPageFetcher({
      resolve: resolveTo({ "docs.example.org": [PUBLIC] }),
      transport,
    });

    const page = await fetchPage("https://docs.example.org/spec.html", signal());
    expect(page.title).toBe("Refund spec");
    expect(page.text).toMatch(/Refunds\s+Refunds over 30 days are refused & logged\./);
    expect(page.text).not.toMatch(/alert|<|p\{\}/);
    await expect(fetchPage("https://docs.example.org/spec.pdf", signal())).rejects.toThrow(
      /application\/pdf/,
    );
    await expect(fetchPage("https://docs.example.org/private", signal())).rejects.toThrow(/403/);
  });

  it("stops reading at its size limit and says the page was truncated", async () => {
    const { transport } = scripted({
      "https://docs.example.org/huge.md": {
        body: (async function* () {
          for (let i = 0; i < 100; i++) yield Buffer.alloc(10_000, "a");
        })(),
      },
    });
    const fetchPage = publicPageFetcher({
      resolve: resolveTo({ "docs.example.org": [PUBLIC] }),
      transport,
      maxBytes: 50_000,
    });
    const page = await fetchPage("https://docs.example.org/huge.md", signal());
    expect(page.truncated).toBe(true);
    expect(page.text.length).toBe(50_000);
  });

  it("refuses loopback through real name resolution, without any test doubles", async () => {
    const fetchPage = publicPageFetcher();
    await expect(fetchPage("https://localhost/spec.md", signal())).rejects.toThrow(
      /not a public address/,
    );
  });
});
