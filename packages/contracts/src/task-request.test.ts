import { describe, expect, it } from "vitest";
import { TASK_REQUEST_SCHEMA, type TaskRequest, taskRequest } from "./task-request.ts";

const HEAD = "1".repeat(40);
const subject = {
  source: "github-pull-request",
  webhook: {
    event: "pull_request",
    action: "opened",
    deliveryId: "72d3162e-cc78-11e3-81ab-4c9367dc0958",
    installationId: 3,
    receivedAt: "2026-11-23T10:00:00.000Z",
  },
  repository: { id: 1, fullName: "acme/web", url: "https://github.com/acme/web" },
  pullRequest: {
    number: 2,
    url: "https://github.com/acme/web/pull/2",
    head: { sha: HEAD, ref: "feature", repositoryFullName: "contributor/web" },
    base: { sha: "2".repeat(40), ref: "main" },
    fromFork: true,
    checkoutRef: "refs/pull/2/head",
  },
} as const;
const request: TaskRequest = {
  schema: TASK_REQUEST_SCHEMA,
  requestId: `github:1:pr:2@${HEAD}:automatic`,
  trigger: { kind: "automatic" },
  subject,
};

describe("the task request a Board task carries", () => {
  it("reads back exactly what the hub stored", () => {
    expect(taskRequest.parse(JSON.parse(JSON.stringify(request)))).toEqual(request);
  });

  it("reads back a manual task's trigger with its command comment and sender", () => {
    const manual: TaskRequest = {
      ...request,
      requestId: `github:1:pr:2@${HEAD}:manual:7001`,
      trigger: { kind: "manual", commentId: 7001, sender: "octocat" },
    };

    expect(taskRequest.parse(JSON.parse(JSON.stringify(manual)))).toEqual(manual);
  });

  it.each([
    ["the description and its spec", { spec: "Retry a failed payment three times." }],
    ["the description without a spec", {}],
  ])("reads back a subject with %s", (_label, spec) => {
    const described: TaskRequest = {
      ...request,
      subject: {
        ...request.subject,
        description: { title: "Retry failed payments", body: "## Spec\n\nRetry." },
        ...spec,
      },
    };

    expect(taskRequest.parse(JSON.parse(JSON.stringify(described)))).toEqual(described);
  });

  it.each([
    ["a description without its title", { description: { body: "Retry." } }],
    ["an empty spec", { description: { title: "Retry", body: "" }, spec: "" }],
  ])("refuses a subject with %s", (_label, fields) => {
    expect(() =>
      taskRequest.parse({ ...request, subject: { ...request.subject, ...fields } }),
    ).toThrow();
  });

  it.each([
    ["an unknown kind", { kind: "scheduled" }],
    ["a manual trigger without its command comment", { kind: "manual", sender: "octocat" }],
    ["a manual trigger without its sender", { kind: "manual", commentId: 7001 }],
    [
      "a manual trigger with an extra field",
      { kind: "manual", commentId: 7001, sender: "octocat", token: "ghs_x" },
    ],
    ["an automatic trigger with a command comment", { kind: "automatic", commentId: 7001 }],
  ])("refuses a trigger with %s", (_label, trigger) => {
    expect(() => taskRequest.parse({ ...request, trigger })).toThrow();
  });

  it.each([
    ["an extra field such as a token", { ...request, token: "ghs_x" }],
    ["an unknown subject source", { ...request, subject: { ...subject, source: "notion-page" } }],
    [
      "a subject field outside its source's shape",
      { ...request, subject: { ...subject, pageId: "p1" } },
    ],
    [
      "an abbreviated head SHA",
      {
        ...request,
        subject: {
          ...subject,
          pullRequest: {
            ...subject.pullRequest,
            head: { ...subject.pullRequest.head, sha: "abc123" },
          },
        },
      },
    ],
    [
      "a requirement reference that is not a link or an issue",
      { ...request, subject: { ...subject, requirements: [{ kind: "page", text: "Ship it." }] } },
    ],
    [
      "more than ten requirement references",
      {
        ...request,
        subject: {
          ...subject,
          requirements: Array.from({ length: 11 }, () => ({
            kind: "link",
            url: "https://docs.acme.dev/spec.md",
          })),
        },
      },
    ],
    ["an unknown schema version", { ...request, schema: "access-guild.review-request/v1" }],
  ])("refuses a request with %s", (_label, invalid) => {
    expect(() => taskRequest.parse(invalid)).toThrow();
  });

  it("still reads a task admitted with requirement references before the spec", () => {
    const admittedEarlier = {
      ...request,
      subject: {
        ...subject,
        requirements: [{ kind: "link", url: "https://docs.acme.dev/spec.md" }],
      },
    };

    expect(taskRequest.parse(admittedEarlier).subject.pullRequest).toEqual(subject.pullRequest);
  });
});
