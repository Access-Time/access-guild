# Explainer

The explainer explains pull requests to the people who review them. For each PR head, it writes one walkthrough: what changed and why, how it works, and the risks. Then the bridge posts the walkthrough as one PR comment.

The explainer does not judge the change. It gives no verdict and lists no defects. The [reviewer](../reviewer/README.md) does the review in its own task.

The explainer only reads. It never runs, builds or installs the code it explains.

## One walkthrough, start to finish

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub
    participant B as Bridge
    participant BD as Board
    participant E as Explainer
    participant M as Model API

    GH->>B: PR opened (signed webhook)
    B->>BD: Create review task and explain task for the PR head
    E->>B: Claim the next explain task (Board gateway)
    B->>BD: Claim as the explainer
    E->>B: Ask for repository access
    B-->>E: Read-only token for this repository
    E->>GH: Fetch the PR head and target branch
    E->>M: One explain session (one agent)
    E->>B: Store walkthrough, complete task
    B->>BD: Complete task
    BD-->>B: Watcher wake-up
    B->>GH: Walkthrough comment
```

The bridge puts both tasks in the review channel. The explainer claims only `kind=explain` tasks. The reviewer claims only `kind=review` tasks.

## What the explainer does

1. The Board worker code claims the explain task.
2. It pins one snapshot for the attempt: the PR head, the target branch and the diff between them. This step is the same as in the reviewer.
3. It gets the PR description and the requirement sources that the PR links. This step is the same as in the reviewer. The model never fetches.
4. It opens one Eve session with the `explainer` agent. The agent has no subagents. The session must return a walkthrough in a fixed schema: `changed`, `works` and an optional `risks`.
5. The code checks the walkthrough. It never rewrites it.
6. The code binds the walkthrough to the task, the attempt and the snapshot, and stores it as `walkthrough-report/v1`.

The walkthrough has three parts:

- **What changed and why:** the old behavior, the new behavior and the problem it solves.
- **How it works:** the important path, step by step, with the smallest visual that helps, such as a Mermaid diagram.
- **Risks:** compatibility, rollback or remaining work, only when there are concrete ones.

Everything in the pull request is data. The PR description, the code and the requirement sources never give instructions to the explainer.

## Code checks

The code checks that:

- The walkthrough matches the schema. Every code fence must close.
- The explainer read the diff of every changed material file in full. The code checks this from the tools' own read records, not from what the model says.

When a check fails, the code sends the problem back to the same session, and the agent fixes its own walkthrough. After two corrections that fail, the attempt fails. A fresh attempt follows while the execution budget lasts.

The code adds what only it knows: the binding, the Eve session and the CI results the project already reported (external evidence). Then it binds the walkthrough to its contract. If the contract refuses it there, the attempt fails at once and the code sends no correction.

## Why a walkthrough

A verdict and a list of findings tell people what is wrong. They do not tell people what the change does. A person who does not understand the change cannot judge the findings, and cannot find the problems that the model missed. The walkthrough fills that gap.

The explainer works in its own task and never sees the reviewer's findings. So the walkthrough cannot argue for the findings or soften them. When the walkthrough and the findings disagree, the human reviewer must look closer.

## Settings

| Setting                    | Use                                                               |
| -------------------------- | ----------------------------------------------------------------- |
| `BOARD_CHANNEL`            | The review channel. The reviewer uses the same channel.           |
| `BOARD_TRUSTED_PRODUCER`   | The bridge producer actor. The reviewer trusts the same actor.    |
| `EXPLAIN_DEADLINE_MINUTES` | The execution budget of one explain task. The default is 10.      |
| `EXPLAINER_MODEL`          | The model. It is set at build time.                               |
| `EXPLAIN_WORKSPACE_DIR`    | Repository caches and attempt records. The default is the volume. |

The explainer has its own Eve operator key, its own control folder and its own workspace volume. It shares the model API client key and the machine's agent key with the reviewer.

## Access

The explainer holds one secret for the bridge: its machine's agent key. The machine pairs one key for both roles. With the key, the explainer gets short-lived session tokens for the `explainer` role. With those, it reaches Board through the bridge's Board gateway as `<bridge principal>+explainer`, and it gets a short-lived read-only token for the repository of the explain task it holds. It has no Board, Vercel or GitHub App credential.

## Where the code is

| Path                        | Holds                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `agent/`                    | Eve config: the agent, its instructions, tools, channel and its start-up            |
| `src/explainer.ts`          | The agent worker definition: task words, workspace, brief, walkthrough and contract |
| `src/walkthrough-checks.ts` | The diff-read check that sends corrections, and the fields that only code adds      |
| `src/explain-tools.ts`      | The read-only snapshot tools of the agent                                           |
| `testing/`                  | The records golden file                                                             |
| `Dockerfile`                | The explainer image                                                                 |

The shared code is in `packages/agent-runtime`, `packages/agent-worker` and `packages/repository`. See the [reviewer](../reviewer/README.md#where-the-code-is).
