# Access Guild factory

A self-hosted AI development factory. Its agents are built on Eve and run in Docker on your own machine.

- **Clean runtime.** Each agent runs in its own container. Its work stays inside that container and never touches the rest of your machine. Every task starts in fresh Eve sessions, so no task leaves state behind for the next one.
- **Least privilege.** Each agent gets only the tools, secrets and access its role needs, and nothing more. The model can use only the tools the agent defines, with no shell or general file access unless the role needs it. Access to a repository is granted per task, for that task's repository only, and expires.
- **One-way flow.** Connections only go out. Agents pull tasks from Board and send their results back. Nothing connects in, so a laptop behind a home router can take task requests from outside without an open port or a tunnel.
- **Many sources.** Agents see only tasks on Board, not where they came from. GitHub pull requests are the first source. Others can follow without a change to the agents' runtime.

## Agents

| Agent                                   | Does                                                                                                       |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [Reviewer](agents/reviewer/README.md)   | Reviews pull requests against the repository's own rules and linked requirements. Read-only.               |
| [Explainer](agents/explainer/README.md) | Writes a walkthrough of each pull request for people: what changed, how it works and the risks. Read-only. |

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

1. **Intake.** It checks that each event is genuine, for example its signature, and turns it into tasks on Board. Each new PR head gets two tasks: a review task for the reviewer and an explain task for the explainer.
2. **Access.** Agents reach Board only through the bridge's Board gateway. Each machine pairs its own key with the bridge once and then uses short-lived session tokens. When an agent works on a task, the bridge gives it access to that task's source and nothing else, such as a read-only token for one repository that expires.
3. **Publication.** When an agent completes a task, the bridge posts the result back to the source, such as a review on the pull request or the walkthrough comment.

The bridge holds every source credential (the GitHub App key, for example) and the Board access. Today it serves GitHub (`apps/bridge`).

**Board** holds the tasks, the claims, the results and the publication records. It is the one place where work waits and where its state is kept.

**Agents** run in Docker on your machine. They connect out to the bridge to claim tasks and send results, out to a task's source with the access the bridge gave, and out to the model API for the model. Each agent holds only its machine's own key for the bridge and the model API's client key.

## Pairing a machine

Every machine that runs agents pairs with the bridge once. After that, it proves who it is with its own key. No shared secret goes from machine to machine, and adding a machine needs no change to the Vercel project.

```mermaid
sequenceDiagram
    autonumber
    participant T as Trusted machine
    participant N as New machine
    participant B as Bridge
    participant BD as Board (agents channel)

    T->>B: pair create (admin secret)
    B-->>T: One-use pairing code, valid 10 minutes
    Note over T,N: You type the code on the new machine
    N->>N: Make a key pair, keep the private key
    N->>B: Pair (code, public key)
    B->>BD: Write the machine's record (name, roles, public key)
    B-->>N: Paired
    loop Every 15 minutes
        N->>B: Signed request for a session
        B->>BD: Check the record is active
        B-->>N: Session token (name, role, 15 minutes)
    end
    N->>B: Claim tasks, ask for access (session token)
```

1. **The admin secret** lives in two places only: the bridge's Vercel project and your trusted machine. You set it once.
2. **A pairing code** comes from the trusted machine with `pnpm factory pair create --name <machine> --agents reviewer,explainer`. It works once, for 10 minutes, for that name and those agents.
3. **The new machine** enters the code in `pnpm factory setup`. It makes its own key pair. The private key never leaves the machine. The bridge keeps only the public key.
4. **The agent registry** is a private Board channel. The bridge writes one record for each machine and trusts only records it wrote itself.
5. **Session tokens** last 15 minutes. The machine signs a request with its key to get one. The token's role decides what the agent may do on Board.

To manage machines:

| Command                             | Does                                                                                                            |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `pnpm factory agents`               | Lists the paired machines, their agents, keys and when they were seen                                           |
| `pnpm factory agents revoke <name>` | Revokes a machine, from the trusted machine. It gets no new session, and its current one ends within 15 minutes |
| `pnpm factory pair rotate`          | Replaces the machine's key. The old key signs the new one                                                       |

## Get started

Setup has two parts. You set up the bridge and the event sources once. Then you run the wizard on each machine that runs agents. Every machine uses the same bridge.

### Prerequisites

On each machine that runs agents:

| You need                                        | Why                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------- |
| Docker with Compose v2                          | Agents run in containers                                            |
| Node 24 (not 24.5) and pnpm 10                  | The `pnpm factory` command and the wizard run on Node               |
| An OpenAI-compatible model API and a client key | Agents call the model through it. They get only its URL and the key |

Once, for the bridge and the sources:

| You need                                                                            | Why                                                                           |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A Vercel team with Board (Pro or Enterprise for an organization)                    | It hosts the bridge and Board. Hobby is for personal, non-commercial use only |
| Owner or admin rights on the GitHub user or organization that owns the repositories | You create the GitHub App there and install it on the repositories to review  |

### Set up the bridge and sources (once)

1. [Make the GitHub App](docs/setup.md#step-3-make-the-github-app): the event source. It sends signed pull request events and lets the bridge post results.
2. [Make the bridge's Vercel project](docs/setup.md#step-4-make-the-bridges-vercel-project): set its variables (with the agent admin secret), narrow Board access (with the private agent registry channel) and register the publication watcher.

### Run the wizard (on each machine)

```sh
pnpm install
pnpm factory setup
```

The wizard checks your tools, makes the local credentials, connects the model API, connects the bridge, pairs the machine with a one-use pairing code (`pnpm factory pair create` on a trusted machine), starts the agents and proves they work. It asks only for what it cannot find, so you can run it again at any time. The [setup guide](docs/setup.md#step-5-run-the-setup-wizard) shows each step.

`pnpm factory --help` lists every command and its options.

## Repository layout

| Path                | Holds                                                                                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agents/reviewer/`  | The reviewer: its own package, Dockerfile and runtime. `agent/` is its Eve configuration, `src/` its agent worker definition and report checks.                                                                                                                                                                                |
| `agents/explainer/` | The explainer: its own package, Dockerfile and runtime. `agent/` is its Eve configuration, `src/` its agent worker definition and walkthrough checks.                                                                                                                                                                          |
| `apps/bridge/`      | The bridge, its own Vercel project: webhook intake, the Board gateway, agent pairing, repository access and publication.                                                                                                                                                                                                       |
| `apps/factory-cli/` | The operator CLI (`pnpm factory …`): setup, credentials, model API setup, start, pause and resume of the agents, and the local `verify`.                                                                                                                                                                                       |
| `packages/`         | Code that more than one package uses. Each package imports only the packages before it: `contracts/` (exchange schemas), `agent-runtime/` (one agent process), `agent-worker/` (the agent worker pipeline and Board task lifecycle) and `repository/` (snapshots, requirement sources, snapshot tools and pull request parts). |
| `compose.yaml`      | The self-hosted runtime: the agents' containers. The model API runs outside it.                                                                                                                                                                                                                                                |
| `docs/`             | The [setup guide](docs/setup.md) and decision records (`adr/`).                                                                                                                                                                                                                                                                |

## Learn more

- [Setup guide](docs/setup.md): the GitHub App, the Vercel bridge and the first checks.
- [Glossary](GLOSSARY.md): the terms the code and docs use.

## Contributing

Read the [contribution guide](CONTRIBUTING.md). It covers issues, approval, tests, acceptance runs and pull requests.
