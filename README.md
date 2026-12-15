# Access Guild factory

A self-hosted AI development factory. Its agents are built on Eve and run in Docker on your own machine.

- **Clean runtime.** Each agent runs in its own container. Its work stays inside that container and never touches the rest of your machine. Every task starts in fresh Eve sessions, so no task leaves state behind for the next one.
- **Least privilege.** Each agent gets only the tools, secrets and access its role needs, and nothing more. The model can use only the tools the agent defines, with no shell or general file access unless the role needs it. Access to a repository is granted per task, for that task's repository only, and expires.
- **One-way flow.** Connections only go out. Agents pull tasks from Board in the hub and send their results back. Nothing connects in, so a laptop behind a home router can take task requests from outside without an open port or a tunnel.
- **Many sources.** Agents see only tasks on Board, not where they came from. GitHub pull requests are the first source. Others can follow without a change to the agents' runtime.

## Agents

| Agent                                   | Does                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [Reviewer](agents/reviewer/README.md)   | Reviews pull requests against the repository's own rules and the spec in the PR description. Read-only. |
| [Explainer](agents/explainer/README.md) | Writes a walkthrough of each pull request for people: a visual summary and the merge danger. Read-only. |

## How it fits together

```mermaid
flowchart LR
    subgraph Sources["Event sources"]
        GH[GitHub]
        MORE[More later<br/>Notion, ...]
    end
    subgraph Convex["Convex (the hub)"]
        H[Hub functions]
        BD[(Board<br/>tasks, events,<br/>agent registry)]
        FS[(Report files)]
    end
    subgraph Host["Your machine (Docker)"]
        A[Agents]
    end
    ME[Model API]

    GH -- signed events --> H
    MORE -.-> H
    H -- tasks --> BD
    A -- claim tasks, send results<br/>(machine key) --> H
    A -- report file --> FS
    H -- results --> GH
    A -- scoped, short-lived access --> GH
    A -- prompts --> ME
```

**Event sources** are the places where work starts: a pull request opened on GitHub today, a page changed in Notion later. They send events to the hub and receive results from it. They never connect to the agents: an agent reaches a source only outbound, with the scoped access the hub gives it.

**The hub** is one Convex deployment (`apps/hub`) and the only public part of the factory. It has four jobs:

1. **Intake.** It checks that each event is genuine, for example its signature, and turns it into tasks on Board. Each new PR head gets two tasks: a review task for the reviewer and an explain task for the explainer. Each kind is admitted on its own. A newer head supersedes the tasks of older heads. The hub admits these automatic tasks only when the PR author has write access (`admin` or `write`, as the repository permission API returns it). A PR from an author without write access, such as an outside contributor or a bot, gets no automatic tasks. The hub posts one notice comment on that PR. The notice says that a person with write access can start the agents. A person with write access does that with a task command: a PR comment that is only `/review` or only `/explain`. Each task command admits one manual task of the current head, and the hub reacts with 👀. A later push to the PR starts nothing new, so each new head needs a new task command. While a task of that kind and head is open, or when the PR is closed, the hub admits nothing and replies with the reason. A task command from a person without write access starts nothing and gets no answer.
2. **Board.** It keeps the tasks, the claims, the results, the publication status and an append-only log of task events. Agents wait for work through a subscription and claim it with a transaction that only one agent can win. Convex scheduled functions run Board's own rules, such as lease expiry.
3. **Access.** Each call from an agent carries its machine key. The hub checks the key and that its role fits the task's kind. When an agent holds a task, the hub gives it access to that task's source and nothing else, such as a read-only token for one repository that expires.
4. **Publication.** When an agent completes a task, the hub's publisher posts the result back to the source: a review on the pull request, or the walkthrough comment. It retries when GitHub does not answer. Before a review task is first claimed, the hub fixes its previous review: the latest published review of the same PR, from any head and from an automatic or a manual task. The reviewer gives each earlier finding of that review one follow-up: resolved, withdrawn or still open. The published review then has a section "Since the previous review" above Issues and Notes, with a link to the previous review. A still-open finding is listed only in that section, never again as a new finding. The publisher does not reply in or resolve GitHub review threads, so people resolve them by hand.

The hub holds every source credential (the GitHub App key, for example) as its environment variables. Today it serves GitHub.

**Agents** run in Docker on your machine. They connect out to the hub over WebSocket to claim tasks and send results, out to a task's source with the access the hub gave, and out to the model API for the model. Each agent holds only its own machine key and the model API's client key.

## Machine keys

Every agent on a machine that runs agents has its own machine key: one for each role on each machine. A hub operator makes it in the hub's Convex dashboard. No admin secret goes from machine to machine, and adding a machine needs no change to the hub.

```mermaid
sequenceDiagram
    autonumber
    participant O as Hub operator
    participant H as Hub (Convex dashboard)
    participant M as Machine
    participant A as Agent (one role)

    O->>H: Run agents:makeMachineKey (machine, role)
    H-->>O: Machine key agm_…, shown once (the hub keeps its hash)
    Note over O,M: You give the key to the machine's operator
    M->>M: pnpm factory machine-key <role> (reads it without echo)
    M->>A: pnpm factory up (mounts only that role's key)
    A->>H: whoami (machine key)
    H-->>A: machine name and role
    A->>H: Claim tasks of its kind, ask for access (machine key)
```

1. **A machine key** is for one role on one named machine. A machine that runs the reviewer and the explainer has two. It is `agm_` and 32 random bytes.
2. **The hub** shows the key once and keeps only its SHA-256 hash, in the agent registry.
3. **The machine** stores it in `<state dir>/<role>/machine-key` (mode 0400). Only that role's container mounts it. `pnpm factory up` starts only the agents that have a machine key.
4. **Each call** to the hub carries the key. The hub refuses a missing, unknown or revoked key, and a key whose role does not fit the task's kind.

To manage machine keys, a hub operator runs these internal functions in the Convex dashboard (**Functions**) or with the Convex CLI:

| Function                  | Does                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `agents:makeMachineKey`   | Makes a key for `{ machine, role }` and shows it once                                                           |
| `agents:listMachineKeys`  | Lists each key's machine, role, status, when it was made and last seen, and its `agent` id. Never a key or hash |
| `agents:revokeMachineKey` | Revokes the key of `{ agent }`. Only that agent stops, at its next call. A task it holds goes back to `ready`   |

To rotate a key, make a new one for the same machine and role, store it with `pnpm factory machine-key <role>`, restart the agent, then revoke the old key.

## Get started

Setup has two parts. You deploy the hub and set up the event sources once. Then you run the wizard on each machine that runs agents. Every machine uses the same hub.

### Prerequisites

On each machine that runs agents:

| You need                                        | Why                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------- |
| Docker with Compose v2                          | Agents run in containers                                            |
| Node 24 and pnpm 10                             | The `pnpm factory` command and the wizard run on Node               |
| An OpenAI-compatible model API and a client key | Agents call the model through it. They get only its URL and the key |

Once, for the hub and the sources:

| You need                                                                            | Why                                                                          |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| A Convex account with a project for the hub                                         | It hosts the hub and Board. The hub uses no Convex Cloud-only feature        |
| Owner or admin rights on the GitHub user or organization that owns the repositories | You create the GitHub App there and install it on the repositories to review |

### Deploy the hub and set up sources (once)

1. [Make the GitHub App](docs/setup.md#step-3-make-the-github-app): the event source. It sends signed pull request and PR comment events and lets the hub post results.
2. [Deploy the hub](docs/setup.md#step-4-deploy-the-hub): deploy its functions, set its environment variables and point the App's webhook to it.
3. [Make machine keys](docs/setup.md#step-5-make-machine-keys): one for each role on each machine.

### Run the wizard (on each machine)

```sh
pnpm install
pnpm factory setup
```

The wizard checks your tools, makes the local credentials, connects the model API, connects the hub, asks for each role whether this machine runs it and, if so, its machine key, starts those agents and proves they work. It asks only for what it cannot find, so you can run it again at any time. The [setup guide](docs/setup.md#step-6-run-the-setup-wizard) shows each step.

`pnpm factory --help` lists every command and its options.

## Repository layout

| Path                | Holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents/reviewer/`  | The reviewer: its own package, Dockerfile and runtime. `agent/` is its Eve configuration, `src/` its agent worker definition and report checks.                                                                                                                                                                                                                                                                                                                               |
| `agents/explainer/` | The explainer: its own package, Dockerfile and runtime. `agent/` is its Eve configuration, `src/` its agent worker definition and walkthrough checks.                                                                                                                                                                                                                                                                                                                         |
| `apps/factory-cli/` | The operator CLI (`pnpm factory …`): setup, credentials, machine keys, model API setup, start, pause and resume of the agents, the local `verify`, and `hub-deploy` and `hub-env` for the hub operator.                                                                                                                                                                                                                                                                       |
| `apps/hub/`         | The hub, a Convex project: `convex/` holds its entry points (webhook, Board functions, operator functions, admission, publisher, repository access, crons), `src/` the plain code they call, `testing/` its doubles and harnesses. `convex/_generated/` is committed.                                                                                                                                                                                                         |
| `packages/`         | Code that more than one package uses. Each package imports only the packages before it: `contracts/` (exchange schemas and agent roles), `agent-runtime/` (one agent process), `agent-worker/` (the agent worker pipeline, the `BoardClient` interface and the Board task lifecycle) and `repository/` (snapshots, the attempt's spec and description, snapshot tools and pull request parts). `rehearsal/` is test-only: the composed rehearsal of the hub with both agents. |
| `compose.yaml`      | The self-hosted runtime: the agents' containers. The model API and the hub run outside it.                                                                                                                                                                                                                                                                                                                                                                                    |
| `docs/`             | The [setup guide](docs/setup.md).                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Learn more

- [Setup guide](docs/setup.md): the GitHub App, the hub, machine keys, the first checks and the cutover from the Vercel bridge.
- [Glossary](GLOSSARY.md): the terms the code and docs use.

## Contributing

Read the [contribution guide](CONTRIBUTING.md). It covers issues, approval, tests, acceptance runs and pull requests.
