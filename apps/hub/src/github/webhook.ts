import { z } from "zod";
import {
  type Admission,
  type AdmissionIntake,
  DeadlineExceeded,
  type Outcome,
  withinDeadline,
} from "./admission.ts";
import { type GitHubConfig, HubConfigError } from "./github-config.ts";
import { verifyWebhookSignature } from "./signature.ts";

export interface WebhookOptions {
  config: () => GitHubConfig;
  admit: (intake: AdmissionIntake, deadlineAt: number) => Promise<Admission>;
  deadlineMs?: number;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const DEFAULT_DEADLINE_MS = 8_000;
const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;
const ADMITTING_ACTIONS = new Set(["opened", "reopened", "ready_for_review", "synchronize"]);

const pullRequestDelivery = z.object({
  action: z.string(),
  number: z.number().int().positive(),
  repository: z.object({
    id: z.number().int().positive(),
    full_name: z.string(),
    html_url: z.string(),
  }),
  installation: z.object({ id: z.number().int().positive() }),
});

interface Decision {
  status: number;
  outcome: Outcome;
  reason: string;
}

function parsePullRequestDelivery(
  body: Uint8Array,
): z.infer<typeof pullRequestDelivery> | Decision {
  const malformed: Decision = {
    status: 400,
    outcome: "rejected",
    reason: "malformed pull_request payload",
  };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return malformed;
  }
  const parsed = pullRequestDelivery.safeParse(json);
  if (!parsed.success) return malformed;
  if (!ADMITTING_ACTIONS.has(parsed.data.action)) {
    return { status: 200, outcome: "ignored", reason: `action ${parsed.data.action} not handled` };
  }
  return parsed.data;
}

export function createWebhookHandler(
  options: WebhookOptions,
): (request: Request) => Promise<Response> {
  const log = options.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const now = options.now ?? Date.now;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  return async (request) => {
    const receivedAt = now();
    const deadline = AbortSignal.timeout(deadlineMs);
    const deliveryId = request.headers.get("x-github-delivery") ?? "";
    const event = request.headers.get("x-github-event") ?? "";
    const finish = (status: number, outcome: Outcome, details: Record<string, unknown>) => {
      log({ deliveryId, event, status, outcome, ...details });
      return Response.json({ outcome, ...details }, { status });
    };

    let config: GitHubConfig;
    try {
      config = options.config();
    } catch (error) {
      if (error instanceof HubConfigError) {
        return finish(500, "failed", { reason: `hub misconfigured: ${error.message}` });
      }
      throw error;
    }

    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > MAX_BODY_BYTES) return finish(413, "rejected", { reason: "payload too large" });
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength > MAX_BODY_BYTES) {
      return finish(413, "rejected", { reason: "payload too large" });
    }
    if (!DELIVERY_ID.test(deliveryId)) {
      return finish(401, "rejected", { reason: "missing delivery id" });
    }
    const signature = request.headers.get("x-hub-signature-256");
    if (
      signature !== null &&
      !(await verifyWebhookSignature(body, signature, config.webhookSecret))
    ) {
      return finish(401, "rejected", { reason: "invalid signature" });
    }

    if (event === "ping") return finish(200, "ignored", { reason: "ping" });
    if (event !== "pull_request") return finish(200, "ignored", { reason: "event not handled" });

    const delivery = parsePullRequestDelivery(body);
    if ("status" in delivery) {
      return finish(delivery.status, delivery.outcome, { reason: delivery.reason });
    }
    const intake: AdmissionIntake = {
      number: delivery.number,
      repository: {
        id: delivery.repository.id,
        fullName: delivery.repository.full_name,
        url: delivery.repository.html_url,
      },
      installationId: delivery.installation.id,
      webhook: {
        event: "pull_request",
        action: delivery.action,
        deliveryId,
        installationId: delivery.installation.id,
        receivedAt: new Date(receivedAt).toISOString(),
      },
    };
    try {
      const admission = await withinDeadline(
        options.admit(intake, receivedAt + deadlineMs),
        deadline,
      );
      return finish(admission.status, admission.outcome, admission.details);
    } catch (error) {
      if (error instanceof DeadlineExceeded) {
        return finish(503, "failed", {
          reason: "admission did not finish in time; retry the delivery",
        });
      }
      throw error;
    }
  };
}
