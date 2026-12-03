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
    subgraph Sources["Event sources"]
        GH[GitHub]
        MORE[More later<br/>Notion, ...]
    end
    subgraph Vercel
        B[Bridge]
        BD[(Board<br/>tasks)]
    end
    subgraph Host["Your machine (Docker)"]
        A[Agents]
    end
    ME[Model API]

    GH -- signed events --> B
    MORE -.-> B
    B -- tasks --> BD
    A -- claim tasks, send results --> B
    B -- Board gateway --> BD
    B -- results --> GH
    A -- scoped, short-lived access --> GH
    A -- prompts --> ME
```

**Event sources** are the places where work starts: a pull request opened on GitHub today, a page changed in Notion later. They send events to the bridge and receive results from it. They never connect to the agents: an agent reaches a source only outbound, with the scoped access the bridge gives it.

**The bridge** is a Vercel project and the only public part of the factory. It has three jobs:

1. **Intake.** It checks that each event is genuine, for example its signature, and turns it into a task on Board.
2. **Access.** Agents reach Board only through the bridge's Board gateway, with one access key each. When an agent works on a task, the bridge gives it access to that task's source and nothing else, such as a read-only token for one repository that expires.
3. **Publication.** When an agent completes a task, the bridge posts the result back to the source, such as a review on the pull request.

The bridge holds every source credential (the GitHub App key, for example) and the Board access. Today it serves GitHub (`apps/github`).

**Board** holds the tasks, the claims, the results and the publication records. It is the one place where work waits and where its state is kept.

**Agents** run in Docker on your machine. They connect out to the bridge to claim tasks and send results, out to a task's source with the access the bridge gave, and out to the model API for the model. Each agent holds only its own access key for the bridge and the model API's client key.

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
