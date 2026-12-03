# Access Guild factory

A self-hosted AI development factory. Its first agent is a pull request reviewer.

When someone opens a PR in an enabled repository, the reviewer reads the change against the repository's own rules and against the requirements the PR links. Then it posts one review on GitHub. The reviewer only reads. It never runs, builds or installs the code it reviews.

## How it fits together

```mermaid
flowchart LR
    GH[GitHub<br/>pull requests]
    subgraph Vercel
        B[GitHub bridge]
        BD[(Board<br/>review tasks)]
    end
    subgraph Host["Your machine (Docker)"]
        R[Reviewer<br/>Eve agent]
    end
    ME[Model endpoint<br/>outside this project]

    GH -- signed webhook --> B
    B -- review task --> BD
    R -- claim, report --> B
    B -- Board gateway --> BD
    R -- read-only token --> GH
    R -- prompts --> ME
    B -- walkthrough, review --> GH
```

| Part           | Runs on                        | Does                                                                     |
| -------------- | ------------------------------ | ------------------------------------------------------------------------ |
| GitHub bridge  | Vercel project (`apps/github`) | Admits PRs as review tasks, gives the reviewer access, publishes reviews |
| Board          | Vercel team                    | Holds review tasks, claims, reports and publication records              |
| Reviewer       | Docker on your machine         | Claims a task, reviews a pinned snapshot, stores a report                |
| Model endpoint | Outside this project           | Serves the model. The reviewer gets only its URL and a client key        |

The bridge holds the GitHub App key and the Board access. The reviewer holds one secret for the bridge, its reviewer access key. It has no Board, Vercel or GitHub App credential.

## One review, start to finish

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub
    participant B as Bridge
    participant BD as Board
    participant R as Reviewer
    participant M as Model endpoint

    GH->>B: PR opened (signed webhook)
    B->>BD: Create review task for the PR head
    R->>B: Claim the next task (Board gateway)
    B->>BD: Claim as the reviewer
    R->>B: Ask for repository access
    B-->>R: Read-only token for this repository
    R->>GH: Fetch the PR head and target branch
    R->>M: Review passes in fresh sessions
    R->>B: Store report, complete task
    B->>BD: Complete task
    BD-->>B: Watcher wake-up
    B->>GH: Walkthrough comment, then one review
    B->>BD: Record the publication on the task
```

The bridge reviews each PR head once. A new commit gets a new review and supersedes the old task. To retry a failed review, close and reopen the PR. Every five minutes, the bridge also finds PRs and publications that a missed webhook or an outage left behind.

## What the review does

```mermaid
flowchart TD
    S[Pinned snapshot<br/>PR head and target branch] --> ST[Standards pass<br/>the repository's own rules]
    S --> REQ{Readable linked<br/>requirements?}
    REQ -- yes --> SP[Spec pass<br/>the linked requirements]
    SP --> SY[Synthesis]
    ST --> SY
    REQ -- no --> SY
    S --> EX[Explainer pass<br/>walkthrough for people]
    SY --> V{Verdict}
    V --> PASS["PASS → approval 👍"]
    V --> FAIL["FAIL → comment 👎"]
    V --> INC["INCOMPLETE → comment 😕"]
```

- **Standards pass:** checks the change against the target branch's agent guides, coding standards, glossary and accepted ADRs. A PR cannot weaken a rule to excuse itself.
- **Spec pass:** runs when the PR links requirements the reviewer can read, such as a closing issue or a repository file.
- **Explainer pass:** writes the walkthrough comment. It sees the diff but not the findings.
- **Verdict:** code decides it from the findings, not the model. Anything the reviewer could not read makes the review INCOMPLETE, never PASS.

Each attempt uses new Eve sessions and starts from nothing. The model gets eight read-only tools over the pinned snapshot. It cannot run a shell, write files or fetch pages.

## Get started

You need Docker with Compose v2, Node 24, pnpm 10, a Vercel Pro or Enterprise team with Board, a GitHub owner account and a running OpenAI-compatible model endpoint.

1. Install: `pnpm install`.
2. Follow the [setup guide](docs/setup.md). It makes the GitHub App and the bridge's Vercel project.
3. Run the setup wizard: `pnpm factory setup`. It sets up the reviewer, starts it and proves it works.

`pnpm factory --help` lists every command and its options.

## Learn more

- [Setup guide](docs/setup.md): the GitHub App, the Vercel bridge and the acceptance runs.
- [Architecture](docs/architecture.md): how each part works and what is proven.
- [Glossary](GLOSSARY.md): the terms the code and docs use.

## Contributing

Read [AGENTS.md](AGENTS.md) and the [coding standards](CODING_STANDARDS.md). Run `pnpm validate` before you commit. CI runs the same checks on every pull request to `master`.
