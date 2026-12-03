# Access Guild factory

A self-hosted AI development factory. Its agents are built on Eve and run in Docker on your own machine.

- **Clean runtime.** Each agent runs in its own container. Its work stays inside that container and never touches the rest of your machine. Every task starts in fresh Eve sessions, so no task leaves state behind for the next one.
- **Least privilege.** Each agent gets only the tools, secrets and access its role needs, and nothing more. The model can use only the tools the agent defines, with no shell or general file access unless the role needs it. Access to a repository is granted per task, for that task's repository only, and expires.
- **One-way flow.** Connections only go out. Agents pull tasks from Board and send their results back. Nothing connects in, so a laptop behind a home router can take task requests from outside without an open port or a tunnel.
- **Many sources.** Agents see only tasks on Board, not where they came from. GitHub pull requests are the first source. Others can follow without a change to the agents' runtime.

## Agents

| Agent                                 | Does                                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Reviewer](agents/reviewer/README.md) | Reviews pull requests against the repository's own rules and linked requirements. Read-only. |

## How it fits together

```mermaid
flowchart LR
    GH[GitHub]
    subgraph Vercel
        B[GitHub bridge]
        BD[(Board<br/>tasks)]
    end
    subgraph Host["Your machine (Docker)"]
        A[Agents]
    end
    ME[Model API]

    GH -- signed webhook --> B
    B -- tasks --> BD
    A -- claim, results --> B
    B -- Board gateway --> BD
    A -- read-only token --> GH
    A -- prompts --> ME
    B -- publishes results --> GH
```

| Part          | Runs on                        | Does                                                                   |
| ------------- | ------------------------------ | ---------------------------------------------------------------------- |
| GitHub bridge | Vercel project (`apps/github`) | Turns GitHub events into tasks, gives agents access, publishes results |
| Board         | Vercel team                    | Holds tasks, claims, results and publication records                   |
| Agents        | Docker on your machine         | Claim tasks and do the work                                            |
| Model API     | Anywhere                       | Serves the model. Agents get only its URL and a client key             |

The bridge holds the GitHub App key and the Board access. An agent holds only its access key for the bridge.

## Get started

You need Docker with Compose v2, Node 24, pnpm 10, a Vercel Pro or Enterprise team with Board, a GitHub owner account and an OpenAI-compatible model API.

1. Install: `pnpm install`.
2. Follow the [setup guide](docs/setup.md). It makes the GitHub App and the bridge's Vercel project.
3. Run the setup wizard: `pnpm factory setup`. It sets up the agents, starts them and proves they work.

`pnpm factory --help` lists every command and its options.

## Learn more

- [Setup guide](docs/setup.md): the GitHub App, the Vercel bridge and the acceptance runs.
- [Architecture](docs/architecture.md): how each part works and what is proven.
- [Glossary](GLOSSARY.md): the terms the code and docs use.

## Contributing

Read [AGENTS.md](AGENTS.md) and the [coding standards](CODING_STANDARDS.md). Run `pnpm validate` before you commit. CI runs the same checks on every pull request to `master`.
