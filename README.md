# Access Guild factory

A self-hosted AI development factory. AI agents run on your own machine and work on your GitHub repositories. An event on GitHub becomes a task, an agent picks it up, and the result goes back to GitHub.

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
