# Explainer

The explainer explains pull requests to the people who review them. For each PR head, it writes one walkthrough: what changed and why, how it works, and the risks. Then the hub posts the walkthrough as one PR comment.

The explainer does not judge the change. It gives no verdict and lists no defects. The [reviewer](../reviewer/README.md) does the review in its own task.

The explainer only reads. It never runs, builds or installs the code it explains.

## One walkthrough, start to finish

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub
    participant H as Hub (Board)
    participant E as Explainer
    participant M as Model API

    GH->>H: PR opened (signed webhook)
    H->>H: Create the review task and the explain task for the PR head
    H-->>E: An explain task is ready (subscription)
    E->>H: Claim it, start an attempt (machine key)
    E->>H: Ask for repository access
    H-->>E: Read-only token for this repository
    E->>GH: Fetch the PR head and target branch
    E->>M: One explain session (one agent)
    E->>H: Upload the walkthrough report file, complete the task
    H->>GH: Make or update the walkthrough comment
```

The hub admits each kind on its own. The explainer's machine key works only `explain` tasks. The reviewer's machine key works only `review` tasks.

## What the explainer does

1. The Board worker code claims the explain task.
2. It pins one snapshot for the attempt: the PR head, the target branch and the diff between them. This step is the same as in the reviewer.
3. It gets the PR description and the requirement sources that the PR links. This step is the same as in the reviewer. The model never fetches.
4. It opens one Eve session with the `explainer` agent. The agent has no subagents. The session must return a walkthrough in a fixed schema: `changed`, `works` and an optional `risks`.
5. The code checks the walkthrough. It never rewrites it.
6. The code binds the walkthrough to the task, the attempt and the snapshot. It uploads it to the hub as one `walkthrough-report/v1` file and completes the task.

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

| Setting                    | Use                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `HUB_URL`                  | The hub's deployment URL. Without it, the explainer is `off`.                                     |
| `MACHINE_KEY_FILE`         | The explainer's machine key file. The default is the secret `/run/secrets/explainer_machine_key`. |
| `EXPLAIN_DEADLINE_MINUTES` | The deadline of one explain task's execution budget, 1 to 120. The default is 10.                 |
| `EXPLAINER_MODEL`          | The model. It is set at build time.                                                               |
| `EXPLAIN_WORKSPACE_DIR`    | Repository caches and attempt records. The default is the volume.                                 |

The explainer has its own machine key, its own Eve operator key, its own control folder and its own workspace volume. It shares only the model API client key with the reviewer.

## Access

The explainer holds one secret for the hub: the explainer machine key of its machine (see [machine keys](../../README.md#machine-keys)). A machine that runs both agents has two machine keys, and each container mounts only its own. The explainer sends its key with each call to the hub. With it, the explainer claims and works only `explain` tasks, and gets a short-lived read-only token for the repository of the explain task it holds. Revoking the reviewer's key does not stop the explainer. It has no Convex deploy key and no GitHub App credential.

## Where the code is

| Path                        | Holds                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `agent/`                    | Eve config: the agent, its instructions, tools, channel and its start-up            |
| `src/explainer.ts`          | The agent worker definition: task words, workspace, brief, walkthrough and contract |
| `src/walkthrough-checks.ts` | The diff-read check that sends corrections, and the fields that only code adds      |
| `src/explain-tools.ts`      | The read-only snapshot tools of the agent                                           |
| `Dockerfile`                | The explainer image                                                                 |

The shared code is in `packages/agent-runtime`, `packages/agent-worker` and `packages/repository`. See the [reviewer](../reviewer/README.md#where-the-code-is).
