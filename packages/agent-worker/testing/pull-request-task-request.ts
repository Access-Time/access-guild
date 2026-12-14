import {
  GITHUB_PULL_REQUEST,
  type RequirementReference,
} from "@access-guild/contracts/subjects/github-pull-request";
import {
  TASK_REQUEST_SCHEMA,
  type TaskRequestOf,
  type TaskTrigger,
} from "@access-guild/contracts/task-request";

let sequence = 0;

export function pullRequestTaskRequest(
  overrides: {
    head?: string;
    baseSha?: string;
    number?: number;
    kind?: string;
    requirements?: RequirementReference[];
    trigger?: TaskTrigger;
    description?: { title: string; body: string };
    spec?: string;
  } = {},
): TaskRequestOf<typeof GITHUB_PULL_REQUEST> {
  sequence += 1;
  const head = overrides.head ?? sequence.toString(16).padStart(40, "a");
  const number = overrides.number ?? sequence;
  const trigger = overrides.trigger ?? { kind: "automatic" };
  const suffix = overrides.kind && overrides.kind !== "review" ? `:${overrides.kind}` : "";
  return {
    schema: TASK_REQUEST_SCHEMA,
    requestId: `github:1:pr:${number}@${head}:${trigger.kind}${suffix}`,
    trigger,
    subject: {
      source: GITHUB_PULL_REQUEST,
      webhook: {
        event: "pull_request",
        action: "opened",
        deliveryId: `delivery-${sequence}`,
        installationId: 3,
        receivedAt: "2026-11-23T10:00:00.000Z",
      },
      repository: { id: 1, fullName: "acme/web", url: "https://github.com/acme/web" },
      pullRequest: {
        number,
        url: `https://github.com/acme/web/pull/${number}`,
        head: { sha: head, ref: "feature", repositoryFullName: "acme/web" },
        base: { sha: overrides.baseSha ?? "b".repeat(40), ref: "main" },
        fromFork: false,
        checkoutRef: `refs/pull/${number}/head`,
      },
      requirements: overrides.requirements ?? [],
      description: overrides.description ?? { title: `Change ${number}`, body: "" },
      ...(overrides.spec === undefined ? {} : { spec: overrides.spec }),
    },
  };
}
