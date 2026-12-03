import { BoardError, type MessageView } from "@vercel/board";

/**
 * The reviewer's side of the bridge's Board gateway, for acceptance runs that act as the reviewer:
 * Board's HTTP API at `<bridge>/api/board-gateway`, authenticated with the reviewer's bearer (a
 * paired machine's session token, or the legacy reviewer access key), as the reviewer container
 * reaches it. The gateway writes as `<bridge principal>+reviewer`.
 *
 * It speaks HTTP itself because `@vercel/board` takes a board URL and credential only from
 * `BOARD_URL` and `BOARD_TOKEN`, which are process-wide and would redirect the operator's own
 * Vercel login in the same process. The key is sent only to the gateway, never printed.
 */
export interface ReviewerGateway {
  /** The gateway's Board API URL. */
  url: string;
  me(): Promise<{ actor: string; principal: string }>;
  thread(id: string): Promise<{ message: MessageView; replies: MessageView[] }>;
  /** Claims task `id` by its ID, as a reviewer process taking it over does. */
  claim(id: string, options?: { lease?: number }): Promise<GatewayClaim>;
  reply(
    id: string,
    input: { text: string; attachments?: { id: string }[]; noSync?: boolean },
  ): Promise<MessageView>;
  upload(input: { data: Uint8Array; name: string; type: string }): Promise<{ id: string }>;
  /** A one-shot read of a channel's feed. */
  poll(query: { channel: string; last?: number }): Promise<{ cursor: string }>;
  /** Any request through the gateway with the reviewer's key, answered as it came back. */
  request(method: string, path: string, body?: unknown): Promise<Response>;
}

/** A claim held through the gateway, with what the claim does. */
export interface GatewayClaim {
  task: MessageView;
  epoch: number;
  until: string;
  renew(lease?: number): Promise<{ until: string }>;
  complete(result?: string): Promise<MessageView>;
  fail(reason: string): Promise<MessageView>;
  release(): Promise<MessageView>;
}

/**
 * The reviewer's bearer: the legacy reviewer access key, or a source of session tokens for this
 * machine's paired agent key, asked at each request so a long run renews them.
 */
export type ReviewerBearer = string | (() => Promise<string>);

export function bearerOf(bearer: ReviewerBearer): Promise<string> {
  return typeof bearer === "string" ? Promise.resolve(bearer) : bearer();
}

export function reviewerGateway(
  url: string,
  key: ReviewerBearer,
  doFetch: typeof fetch = fetch,
): ReviewerGateway {
  const base = url.replace(/\/+$/, "");
  const request = async (method: string, path: string, body?: unknown) =>
    doFetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await bearerOf(key)}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> =>
    (await answered(await request(method, path, body))).json() as Promise<T>;
  const id = (value: string) => encodeURIComponent(value);

  return {
    url: base,
    request,
    me: () => call("GET", "/me"),
    thread: (task) => call("GET", `/messages/${id(task)}`),
    async claim(task, options = {}) {
      const { task: view, claim } = await call<{
        task: MessageView;
        claim: { epoch: number; token: string; until: string };
      }>("POST", `/tasks/${id(task)}/claim`, options.lease ? { lease: options.lease } : {});
      const proof = { epoch: claim.epoch, token: claim.token };
      const write = async (verb: string, extra: object = {}) =>
        (
          await call<{ task: MessageView }>("POST", `/tasks/${id(task)}/${verb}`, {
            ...proof,
            ...extra,
          })
        ).task;
      return {
        task: view,
        epoch: claim.epoch,
        until: claim.until,
        async renew(lease) {
          const { until } = await call<{ until: string }>("POST", `/tasks/${id(task)}/renew`, {
            ...proof,
            ...(lease === undefined ? {} : { lease }),
          });
          return { until };
        },
        complete: (result) => write("complete", result === undefined ? {} : { result }),
        fail: (reason) => write("fail", { reason }),
        release: () => write("release"),
      };
    },
    async reply(task, { attachments, ...input }) {
      const { message } = await call<{ message: MessageView }>("POST", "/messages", {
        re: task,
        ...input,
        ...(attachments?.length ? { attachments: attachments.map((file) => file.id) } : {}),
      });
      return message;
    },
    async upload({ data, name, type }) {
      const response = await doFetch(`${base}/attachments`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await bearerOf(key)}`,
          "content-type": type,
          "x-board-filename": encodeURIComponent(name),
        },
        body: data,
      });
      return ((await (await answered(response)).json()) as { attachment: { id: string } })
        .attachment;
    },
    poll: ({ channel, last }) =>
      call(
        "GET",
        `/events?${new URLSearchParams({ channel, ...(last ? { last: String(last) } : {}) })}`,
      ),
  };
}

/** The response when it succeeded; otherwise the Board error it carries, as `@vercel/board` throws it. */
async function answered(response: Response): Promise<Response> {
  if (response.ok) return response;
  let error: { code?: string; message?: string } | undefined;
  try {
    error = ((await response.json()) as { error?: { code?: string; message?: string } }).error;
  } catch {}
  throw new BoardError(
    error?.code ?? "http_error",
    error?.message ?? `The Board gateway answered ${response.status}.`,
    response.status,
  );
}
