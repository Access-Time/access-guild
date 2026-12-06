import type { ReportBinding } from "@access-guild/contracts/report-binding";
import { type ReviewReport, reviewReport } from "@access-guild/contracts/review-report";
import {
  type WalkthroughReport,
  walkthroughReport,
} from "@access-guild/contracts/walkthrough-report";
import type { z } from "zod";
import { sha256Hex } from "../board/report-check.ts";
import {
  GitHubAccessDenied,
  type GitHubApp,
  GitHubAppRejected,
  GitHubUnavailable,
} from "../github/github-app.ts";
import { type GitHubConfig, HubConfigError } from "../github/github-config.ts";
import { isRepositoryEnabled } from "../github/repository-policy.ts";
import {
  type Delivered,
  failed,
  NotPublished,
  type PublicationCause,
  type PublicationLog,
  type PublicationTarget,
  type PublicationTask,
  withheld,
} from "./publication-target.ts";
import { walkthroughMarker } from "./review-body.ts";
import { publicationMarker, publishReview } from "./review-publication.ts";
import { publishWalkthrough } from "./walkthrough-publication.ts";

export const PUBLICATION_DEADLINE_MS = 30_000;

const PUBLICATION_PERMISSIONS = { pull_requests: "write" } as const;

export type DeliveryOutcome =
  | { status: "published"; delivered: Delivered }
  | { status: "withheld" | "failed"; cause: PublicationCause; reason: string }
  | { status: "unavailable"; reason: string };

export type PublisherDependencies = {
  file: Blob | null;
  config: () => GitHubConfig;
  github: (config: GitHubConfig) => GitHubApp;
  log: PublicationLog;
};

type KindSpec<Report extends { binding: ReportBinding }> = {
  name: string;
  schema: z.ZodType<Report>;
  marker: (task: PublicationTask) => string;
  publish: (report: Report, target: PublicationTarget) => Promise<Delivered>;
  publishes: string;
  covers: string;
  targetRepository: string;
};

const KINDS: { review: KindSpec<ReviewReport>; explain: KindSpec<WalkthroughReport> } = {
  review: {
    name: "review report",
    schema: reviewReport,
    marker: ({ taskId, result }) => publicationMarker(taskId, result.attempt, result.sha256),
    publish: publishReview,
    publishes: "reviews",
    covers: "the review",
    targetRepository: "the reviewed repository",
  },
  explain: {
    name: "walkthrough report",
    schema: walkthroughReport,
    marker: ({ request }) =>
      walkthroughMarker(request.repository.fullName, request.pullRequest.number),
    publish: publishWalkthrough,
    publishes: "the walkthrough",
    covers: "the walkthrough",
    targetRepository: "the explained repository",
  },
};

export async function deliverPublication(
  task: PublicationTask,
  dependencies: PublisherDependencies,
): Promise<DeliveryOutcome> {
  try {
    return { status: "published", delivered: await publish(task, dependencies) };
  } catch (error) {
    if (error instanceof GitHubUnavailable) return { status: "unavailable", reason: error.message };
    if (error instanceof NotPublished) {
      return { status: error.status, cause: error.publicationCause, reason: error.message };
    }
    throw error;
  }
}

function publish(task: PublicationTask, dependencies: PublisherDependencies): Promise<Delivered> {
  return task.kind === "review"
    ? publishKind(KINDS.review, task, dependencies)
    : publishKind(KINDS.explain, task, dependencies);
}

async function publishKind<Report extends { binding: ReportBinding }>(
  kind: KindSpec<Report>,
  task: PublicationTask,
  dependencies: PublisherDependencies,
): Promise<Delivered> {
  const config = configOf(dependencies);
  const { request } = task;
  const repository = request.repository.fullName;
  if (!isRepositoryEnabled(config.allowedRepositories, repository)) {
    throw withheld("authority", `${repository} is not an enabled repository`);
  }
  const report = await acceptedReport(kind, task, dependencies.file);
  const head = report.binding.pullRequest.headSha;
  const github = dependencies.github(config);
  const target: PublicationTarget = {
    task,
    marker: kind.marker(task),
    log: dependencies.log,
    connect: async () => {
      const installation = await github.repositoryInstallationGrant(repository);
      if (installation.permissions.pull_requests !== "write") {
        throw failed(
          "permission",
          `the App installation lacks Pull requests: Read and write, needed to publish ${kind.publishes}`,
        );
      }
      const token = await github.installationToken(
        installation.id,
        request.repository.id,
        PUBLICATION_PERMISSIONS,
      );
      return { github, token };
    },
    checkPullRequest: async (session) => {
      const pr = await session.github.pullRequest(
        session.token,
        repository,
        request.pullRequest.number,
      );
      if (pr.base.repositoryId !== request.repository.id) {
        throw withheld("authority", `the pull request no longer targets ${kind.targetRepository}`);
      }
      if (pr.state !== "open") throw withheld("stale", "the pull request is no longer open");
      if (pr.head.sha !== head) {
        throw withheld(
          "stale",
          `the PR head moved to ${pr.head.sha}; ${kind.covers} covers ${head}`,
        );
      }
    },
    checkNotSuperseded: () => {
      if (task.supersededBy !== undefined) {
        throw withheld("stale", `the task was superseded by head ${task.supersededBy.head}`);
      }
    },
  };
  try {
    return await kind.publish(report, target);
  } catch (error) {
    if (error instanceof GitHubAccessDenied) {
      throw failed(
        "permission",
        "the App installation cannot reach the pull request (not installed, not selected or too few permissions)",
      );
    }
    if (error instanceof GitHubAppRejected) {
      throw failed("config", `hub misconfigured: ${error.message}`);
    }
    throw error;
  }
}

function configOf(dependencies: PublisherDependencies): GitHubConfig {
  try {
    return dependencies.config();
  } catch (error) {
    if (error instanceof HubConfigError) {
      throw failed("config", `hub misconfigured: ${error.message}`);
    }
    throw error;
  }
}

async function acceptedReport<Report extends { binding: ReportBinding }>(
  kind: KindSpec<Report>,
  task: PublicationTask,
  file: Blob | null,
): Promise<Report> {
  if (file === null) throw withheld("report", "the report file could not be read");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if ((await sha256Hex(bytes)) !== task.result.sha256) {
    throw withheld("report", "the report file does not match its recorded sha256");
  }
  let report: Report;
  try {
    report = kind.schema.parse(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    throw withheld("report", `the report file does not satisfy the ${kind.name} contract`);
  }
  if (!boundTo(report.binding, task)) {
    throw withheld("authority", "the report is bound to another task, attempt or PR snapshot");
  }
  return report;
}

function boundTo(binding: ReportBinding, { taskId, request, result }: PublicationTask): boolean {
  return (
    binding.taskId === taskId &&
    binding.attemptId === result.attempt &&
    binding.requestId === request.requestId &&
    binding.repository.id === request.repository.id &&
    binding.repository.fullName === request.repository.fullName &&
    binding.pullRequest.number === request.pullRequest.number &&
    binding.pullRequest.headSha === request.pullRequest.head.sha &&
    binding.pullRequest.baseSha === request.pullRequest.base.sha
  );
}
