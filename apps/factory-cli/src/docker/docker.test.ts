import { describe, expect, it } from "vitest";
import { composeProject } from "./compose.ts";
import { containers } from "./containers.ts";
import type { DockerProcess } from "./process.ts";

function fakeProcess(answers: Record<string, string> = {}) {
  const answer = (args: readonly string[]) => {
    const command = args.join(" ");
    const key = Object.keys(answers).find((prefix) => command.includes(prefix));
    return key === undefined ? "" : (answers[key] ?? "");
  };
  const process: DockerProcess = {
    run: (args) => answer(args),
    tryRun: (args) => ({ ok: true, stdout: answer(args), stderr: "", missing: false }),
    runShowingOutput: async (args) => {
      answer(args);
    },
  };
  return { process };
}

describe("compose project", () => {
  it("answers no container id when the service has none", () => {
    const { process } = fakeProcess({ "ps -q": "\n" });

    expect(composeProject(process, "/repo").containerId("reviewer", { running: true })).toBe(
      undefined,
    );
  });
});

describe("containers", () => {
  it("reads a container's labels from docker inspect", () => {
    const { process } = fakeProcess({
      "inspect abc": JSON.stringify([
        {
          Id: "abc",
          State: { StartedAt: "2026-12-04T00:00:00Z" },
          Config: { Labels: { "io.access-guild.model": "m1" } },
        },
      ]),
    });

    expect(containers(process).inspect("abc").Config.Labels).toEqual({
      "io.access-guild.model": "m1",
    });
  });

  it("takes a service as running only when docker lists a container for it", () => {
    const listed = fakeProcess({ "ps -q --filter": "abc\n" }).process;
    const none = fakeProcess({ "ps -q --filter": "\n" }).process;

    expect(containers(listed).isServiceRunning("factory", "reviewer")).toBe(true);
    expect(containers(none).isServiceRunning("factory", "reviewer")).toBe(false);
  });
});
