import { type ComposeProject, composeProject } from "./compose.ts";
import { type Containers, containers } from "./containers.ts";
import { dockerProcess } from "./process.ts";

export interface Versions {
  installed: boolean;
  compose?: string;
  server?: string;
}

export interface DockerClient {
  compose: ComposeProject;
  containers: Containers;
  versions(): Versions;
}

export function dockerClient(root: string): DockerClient {
  const process = dockerProcess(root);
  return {
    compose: composeProject(process, root),
    containers: containers(process),
    versions() {
      const compose = process.tryRun(["compose", "version", "--short"]);
      if (compose.missing) return { installed: false };
      const server = process.tryRun(["version", "--format", "{{.Server.Version}}"]);
      return {
        installed: true,
        ...(compose.ok ? { compose: compose.stdout.trim() } : {}),
        ...(server.ok && server.stdout.trim() ? { server: server.stdout.trim() } : {}),
      };
    },
  };
}
