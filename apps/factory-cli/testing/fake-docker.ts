import type { AgentStatus } from "@access-guild/contracts/agent-control";
import type { DockerClient } from "../src/docker/client.ts";
import type { ExecResult } from "../src/docker/compose.ts";

const LONG_AGO = "2026-01-01T00:00:00.000Z";

export type FakeService =
  | { kind: "stopped" }
  | { kind: "restarting" }
  | { kind: "no-state-file"; startedAt?: string }
  | { kind: "reporting"; status: () => AgentStatus; model?: string };

export type FakeServices = Record<string, FakeService | ((reads: number) => FakeService)>;

export function agentStatusOf(
  state: AgentStatus["state"],
  intentAt = "",
  problems: string[] = [],
): AgentStatus {
  return { state, since: "2026-12-04T00:00:00.000Z", intentAt, problems };
}

const NO_SCRIPTS = (): string => {
  throw new Error("The fake runs no scripts in agents.");
};

export function fakeDocker(
  services: FakeServices,
  script: (service: string) => string = NO_SCRIPTS,
) {
  const events: string[] = [];
  const reads = new Map<string, number>();
  const service = (name: string): FakeService => {
    const entry = services[name] ?? { kind: "stopped" };
    return typeof entry === "function" ? entry(reads.get(name) ?? 0) : entry;
  };
  const stateFile = (name: string): ExecResult => {
    reads.set(name, (reads.get(name) ?? 0) + 1);
    const current = service(name);
    switch (current.kind) {
      case "stopped":
        return { ok: false, stdout: "", stderr: `service "${name}" is not running\n` };
      case "restarting":
        return {
          ok: false,
          stdout: "",
          stderr: `Error response from daemon: Container ${name}-id is restarting, wait until the container is running\n`,
        };
      case "no-state-file":
        return {
          ok: false,
          stdout: "",
          stderr: "cat: /tmp/agent-state.json: No such file or directory\n",
        };
      case "reporting":
        return { ok: true, stdout: `${JSON.stringify(current.status())}\n`, stderr: "" };
    }
  };
  const docker: DockerClient = {
    compose: {
      up: async (options) => {
        events.push(["up", ...(options?.services ?? [])].join(" "));
      },
      down: async () => {},
      containerId: (name) => (service(name).kind === "stopped" ? undefined : `${name}-id`),
      exec: (name) => script(name),
      tryExec(name, command) {
        events.push(`exec ${name} ${command.join(" ")}`);
        return stateFile(name);
      },
      statusTable: () => "",
    },
    containers: {
      inspect(id) {
        const current = service(id.replace(/-id$/, ""));
        return {
          Id: id,
          State: {
            StartedAt:
              current.kind === "no-state-file" ? (current.startedAt ?? LONG_AGO) : LONG_AGO,
          },
          Config: {
            Labels:
              current.kind === "reporting" && current.model
                ? { "io.access-guild.model": current.model }
                : null,
          },
        };
      },
      isServiceRunning: (_project, name) => service(name).kind !== "stopped",
    },
    versions: () => ({ installed: true }),
  };
  return { docker, events };
}
