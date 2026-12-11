import { TASK_KINDS, type TaskKind } from "@access-guild/contracts/agent-roles";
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
import { TASK_COMMANDS, type TaskCommandIntake } from "./task-command.ts";

export interface WebhookOptions {
  config: () => GitHubConfig;
  admit: (intake: AdmissionIntake, deadlineAt: number) => Promise<Admission>;
  admitTaskCommand: (intake: TaskCommandIntake, deadlineAt: number) => Promise<Admission>;
  deadlineMs?: number;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const DEFAULT_DEADLINE_MS = 8_000;
const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;
const ADMITTING_ACTIONS = new Set(["opened", "reopened", "ready_for_review", "synchronize"]);

const deliveredRepository = z.object({
  id: z.number().int().positive(),
  full_name: z.string(),
  html_url: z.string(),
});
const deliveredInstallation = z.object({ id: z.number().int().positive() });

const pullRequestDelivery = z.object({
  action: z.string(),
  number: z.number().int().positive(),
  repository: deliveredRepository,
  installation: deliveredInstallation,
});

const issueCommentDelivery = z.object({
  action: z.string(),
  issue: z.object({
    number: z.number().int().positive(),
    pull_request: z.object({}).nullable().optional(),
  }),
  comment: z.object({ id: z.number().int().positive(), body: z.string().nullable() }),
  sender: z.object({ login: z.string().min(1) }),
  repository: deliveredRepository,
  installation: deliveredInstallation,
});

interface Decision {
  status: number;
  outcome: Outcome;
  reason: string;
}

function parseDelivery<T>(body: Uint8Array, schema: z.ZodType<T>, event: string): T | Decision {
  const malformed: Decision = {
    status: 400,
    outcome: "rejected",
    reason: `malformed ${event} payload`,
  };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return malformed;
  }
  const parsed = schema.safeParse(json);
  return parsed.success ? parsed.data : malformed;
}

function ignored(reason: string): Decision {
  return { status: 200, outcome: "ignored", reason };
}

function isDecision(value: object): value is Decision {
  return "outcome" in value && "status" in value;
}

function parsePullRequestDelivery(
  body: Uint8Array,
): z.infer<typeof pullRequestDelivery> | Decision {
  const delivery = parseDelivery(body, pullRequestDelivery, "pull_request");
  if (isDecision(delivery)) return delivery;
  if (!ADMITTING_ACTIONS.has(delivery.action)) {
    return ignored(`action ${delivery.action} not handled`);
  }
  return delivery;
}

function parseTaskCommand(
  body: Uint8Array,
): { delivery: z.infer<typeof issueCommentDelivery>; kind: TaskKind } | Decision {
  const delivery = parseDelivery(body, issueCommentDelivery, "issue_comment");
  if (isDecision(delivery)) return delivery;
  if (delivery.action !== "created") return ignored(`action ${delivery.action} not handled`);
  if (!delivery.issue.pull_request) return ignored("comment not on a pull request");
  const given = (delivery.comment.body ?? "").trim().toLowerCase();
  const kind = TASK_KINDS.find((each) => TASK_COMMANDS[each] === given);
  if (kind === undefined) return ignored("comment is not a task command");
  return { delivery, kind };
}

function intakeOf(
  delivery: z.infer<typeof pullRequestDelivery | typeof issueCommentDelivery>,
  number: number,
  webhook: Pick<AdmissionIntake["webhook"], "event" | "deliveryId" | "receivedAt">,
): AdmissionIntake {
  return {
    number,
    repository: {
      id: delivery.repository.id,
      fullName: delivery.repository.full_name,
      url: delivery.repository.html_url,
    },
    installationId: delivery.installation.id,
    webhook: { ...webhook, action: delivery.action, installationId: delivery.installation.id },
  };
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
    if (!(await verifyWebhookSignature(body, signature, config.webhookSecret))) {
      return finish(401, "rejected", { reason: "invalid signature" });
    }

    if (event === "ping") return finish(200, "ignored", { reason: "ping" });
    const metadata = { deliveryId, receivedAt: new Date(receivedAt).toISOString() };
    const settle = async (admit: Promise<Admission>, context: Record<string, unknown> = {}) => {
      try {
        const admission = await withinDeadline(admit, deadline);
        return finish(admission.status, admission.outcome, { ...context, ...admission.details });
      } catch (error) {
        if (error instanceof DeadlineExceeded) {
          return finish(503, "failed", {
            ...context,
            reason: "admission did not finish in time; retry the delivery",
          });
        }
        throw error;
      }
    };

    if (event === "pull_request") {
      const delivery = parsePullRequestDelivery(body);
      if (isDecision(delivery)) {
        return finish(delivery.status, delivery.outcome, { reason: delivery.reason });
      }
      const intake = intakeOf(delivery, delivery.number, { ...metadata, event });
      return settle(options.admit(intake, receivedAt + deadlineMs));
    }

    if (event === "issue_comment") {
      const parsed = parseTaskCommand(body);
      if (isDecision(parsed)) {
        return finish(parsed.status, parsed.outcome, { reason: parsed.reason });
      }
      const { delivery, kind } = parsed;
      const command = { commentId: delivery.comment.id, sender: delivery.sender.login };
      const intake = {
        ...intakeOf(delivery, delivery.issue.number, { ...metadata, event }),
        kind,
        command,
      };
      return settle(options.admitTaskCommand(intake, receivedAt + deadlineMs), {
        kind,
        ...command,
      });
    }

    return finish(200, "ignored", { reason: "event not handled" });
  };
}
