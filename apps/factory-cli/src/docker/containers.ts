import { z } from "zod";
import type { DockerProcess } from "./process.ts";
import { type InspectedContainer, inspectedContainer } from "./types.ts";

export interface Containers {
  inspect(id: string): InspectedContainer;
  isServiceRunning(project: string, service: string): boolean;
}

export function containers(process: DockerProcess): Containers {
  return {
    inspect(id) {
      const [container] = z
        .array(inspectedContainer)
        .parse(JSON.parse(process.run(["inspect", id])));
      if (!container) throw new Error(`No container ${id}.`);
      return container;
    },
    isServiceRunning(project, service) {
      const result = process.tryRun([
        "ps",
        "-q",
        "--filter",
        `label=com.docker.compose.project=${project}`,
        "--filter",
        `label=com.docker.compose.service=${service}`,
        "--filter",
        "status=running",
      ]);
      return result.ok && result.stdout.trim() !== "";
    },
  };
}
