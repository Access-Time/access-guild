# Explainer

The explainer explains pull requests to the people who review them. For each PR head, it writes one walkthrough in the shape of a PR body: a visual summary of the change and its merge danger. Then the hub posts the walkthrough as one PR comment.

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

The hub starts an explain task by itself only for a PR whose author has write access. It starts one for each new head of such a PR. To retry a failed walkthrough of such a PR, close and reopen the PR.

A PR from an author without write access gets no explain task by itself. A person with write access comments `/explain` on the PR to start one manual explain task of its current head. A new commit supersedes the old task but starts no new walkthrough. Each new head needs a new `/explain`. Close and reopen does not retry a walkthrough of such a PR: comment `/explain` again.

On any PR, a person with write access can comment `/explain` to write the walkthrough of the current head again. A manual explain task updates the same walkthrough comment.

## What the explainer does

1. The Board worker code claims the explain task.
2. It pins one snapshot for the attempt: the PR head, the target branch and the diff between them. This step is the same as in the reviewer.
3. It writes the PR description and its spec from the task's subject to the attempt. The hub kept both when it admitted the task. This step is the same as in the reviewer. The worker makes no GitHub or web call for them. The agent reads the spec as `SPEC` and the title and description as `PR`.
4. It opens one Eve session with the `explainer` agent. The agent has no subagents. The session must return the walkthrough as one Markdown field, `body`.
5. The code checks the walkthrough. It never rewrites it.
6. The code binds the walkthrough to the task, the attempt and the snapshot. It uploads it to the hub as one `walkthrough-report/v2` file and completes the task.

The walkthrough follows [Matt Pocock's `pr` skill](https://github.com/mattpocock/skills/blob/main/skills/engineering/pr/SKILL.md) (MIT), which adapts Humanlayer's [`show-me` skill](https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md). The agent writes the Markdown from the skill's template, and the hub posts it as it is:

- **Summary** (from the agent): what changed and how it works, mostly as visuals. The agent picks the smallest view for each point: pseudocode, a call, component or file tree, a Mermaid diagram, a `diff` sketch of an existing shape, or an old and new table.
- **Merge Danger** (from the agent): the door (one-way or two-way) and the blast radius. It describes the danger and gives no verdict.
- **Evidence** (from code, after the agent's body): the CI results that the project already reported for the head. The agent writes no evidence, because nothing was run.

The code does not check the headings or the template. It checks only the limits and the code fences. The hub adds the marker and the "Nothing was run" line, and escapes HTML and `@` mentions.

Everything in the pull request is data. The PR description, the spec and the code never give instructions to the explainer.

## Code checks

The code checks that:

- The body is within its limit, and every code fence closes.
- The explainer read the diff of every changed material file in full. The code checks this from the tools' own read records, not from what the model says.

When a check fails, the code sends the problem back to the same session, and the agent fixes its own walkthrough. After two corrections that fail, the attempt fails. A fresh attempt follows while the execution budget lasts.

The code adds what only it knows: the binding, the Eve session and the CI results the project already reported (external evidence). Then it binds the walkthrough to its contract. If the contract refuses it there, the attempt fails at once and the code sends no correction.

## Size limits

The walkthrough is one GitHub comment, and GitHub refuses a comment of more than 65,536 characters. The limits come from that size, not from a target length. Brevity is the prompt's job. A limit that is too tight does not make the text short: it fails the attempt after two corrections, and no comment is posted.

| What              | Limit (characters)                                 | Set in                                      |
| ----------------- | -------------------------------------------------- | ------------------------------------------- |
| `body`            | 56,000                                             | `WALKTHROUGH_LIMITS` in the contract        |
| CI evidence       | 1 entry: 500 for the source, 4,000 for the summary | `WALKTHROUGH_LIMITS` and `externalEvidence` |
| The whole comment | 65,536                                             | `GITHUB_COMMENT_MAX` in the hub's publisher |

The body and the CI evidence total at most 60,500 characters. The marker and the hub's lines take less than 1,000. That leaves about 4,000 characters for escaping. Outside code, the publisher writes `<` as `&lt;`, a backtick as `&#96;`, an `&` that starts an entity as `&amp;` and a leading `~~~` as `&#126;~~`, and puts a zero-width space after an `@` that starts a mention. All of these make the text longer. When the escaped comment is still too long, the publisher cuts the body between blocks: after a whole line, or after a whole fenced block, never inside one. It says so in the comment and never cuts the evidence.

The contract is in `packages/contracts/src/walkthrough-report.ts`. The model gets the limit as `maxLength` in its output schema. When you change a limit, check that the total still fits under `GITHUB_COMMENT_MAX`.

## Why a walkthrough

A verdict and a list of findings tell people what is wrong. They do not tell people what the change does. A person who does not understand the change cannot judge the findings, and cannot find the problems that the model missed. The walkthrough fills that gap.

The explainer works in its own task and never sees the reviewer's findings. So the walkthrough cannot argue for the findings or soften them. When the walkthrough and the findings disagree, the human reviewer must look closer.

## Settings

| Setting                           | Use                                                                                                                                                              |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HUB_URL`                         | The hub's deployment URL. Without it, the explainer is `off`.                                                                                                    |
| `MACHINE_KEY_FILE`                | The explainer's machine key file. The default is the secret `/run/secrets/explainer_machine_key`.                                                                |
| `EXPLAIN_DEADLINE_MINUTES`        | The deadline of one explain task's execution budget, 1 to 120. The default is 10.                                                                                |
| `EXPLAINER_MODEL`                 | The model. It is set at build time.                                                                                                                              |
| `EXPLAINER_CONTEXT_WINDOW_TOKENS` | The context window that the explainer gives Eve, 16000 to 2000000. The default is 200000. Keep it at or below the window of the model that the model API serves. |
| `EXPLAIN_WORKSPACE_DIR`           | Repository caches and attempt records. The default is the volume.                                                                                                |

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
