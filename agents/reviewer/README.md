# Reviewer

The reviewer reviews pull requests. When someone opens a PR in an enabled repository, the reviewer reads the change against the repository's own rules and against the requirements the PR links. Then the bridge posts one review on GitHub.

The reviewer only reads. It never runs, builds or installs the code it reviews.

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

## Access

The reviewer holds one secret for the bridge, its reviewer access key. With it, the reviewer reaches Board through the bridge's Board gateway and gets a short-lived read-only token for the repository of the task it holds. It has no Board, Vercel or GitHub App credential.

## Where the code is

| Path         | Holds                                                   |
| ------------ | ------------------------------------------------------- |
| `agent/`     | Eve config: the agent, its instructions, tools, channel |
| `src/`       | Review analysis, tools, Board runtime                   |
| `Dockerfile` | The reviewer image                                      |

See [architecture](../../docs/architecture.md#review-analysis) for the details.
