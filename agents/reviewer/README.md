# Reviewer

The reviewer reviews pull requests. When someone opens a PR in an enabled repository, the reviewer reads the change against the repository's own rules and against the spec in the PR description. Then the hub posts one review on GitHub.

The reviewer only reads. It never runs, builds or installs the code it reviews.

## One review, start to finish

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub
    participant H as Hub (Board)
    participant R as Reviewer
    participant M as Model API

    GH->>H: PR opened (signed webhook)
    H->>H: Create the review task for the PR head
    H-->>R: A review task is ready (subscription)
    R->>H: Claim it, start an attempt (machine key)
    H->>GH: 👀 on the PR
    R->>H: Ask for repository access
    H-->>R: Read-only token for this repository
    R->>GH: Fetch the PR head and target branch
    R->>M: One review session (agent and subagents)
    R->>H: Upload the report file, complete the task
    H->>GH: One review, then the verdict reaction
    H->>H: Record the publication on the task
```

For the same PR head, the hub also creates an explain task. The [explainer](../explainer/README.md) does that task and writes the walkthrough. The reviewer does not write it.

The hub starts a review task by itself only for a PR whose author has write access. For such a PR, the hub reviews each PR head once. A new commit gets a new review and supersedes the old task. To retry a failed review, close and reopen the PR.

A PR from an author without write access gets no review task by itself. A person with write access comments `/review` on the PR to start one manual review of its current head. A new commit supersedes the old task but starts no new review. Each new head needs a new `/review`. Close and reopen does not retry a review of such a PR: comment `/review` again.

On any PR, a person with write access can comment `/review` to get one more review of the current head. The hub publishes it as another GitHub review.

The hub does not look for missed work:

- If GitHub did not deliver the webhook, redeliver it from the GitHub App's advanced settings, or push a new commit.
- If GitHub is not available when the hub publishes, the hub tries again after 30 seconds, 2, 10 and 30 minutes. A publication gets at most five delivery attempts in all, then it is `failed`.

## What the review does

```mermaid
flowchart TD
    W[Board worker code<br/>claim, snapshot, spec] --> R[Reviewer agent<br/>one Eve session]
    R --> D{Depth}
    D -- trivial --> RR[Reviewer reads every diff itself]
    D -- full --> EXP[explorer<br/>maps the change]
    EXP --> ST[standards<br/>rules and correctness]
    EXP --> SP[spec<br/>the spec section]
    ST --> REP[Report<br/>written by the agent]
    SP --> REP
    RR --> REP
    REP --> C{Code checks}
    C -- issues --> R
    C -- accepted --> V[Verdict]
    V --> PASS["PASS → approval 👍"]
    V --> FAIL["FAIL → comment 👎"]
    V --> INC["INCOMPLETE → comment 😕"]
```

The Board worker code claims the task. It pins one snapshot for the attempt: the PR head, the target branch and the diff between them. It writes the spec and the PR description from the task's subject to the attempt. The hub kept both when it admitted the task: the spec is the text under the `## Spec` heading of the PR description. The worker makes no GitHub or web call for them, and the model never fetches. The agents read the spec as `SPEC` and the title and description as `PR`. The spec is the only requirement; the description is context. Then the code opens one Eve session with the `reviewer` agent and waits for its report.

Before it opens the session, the code checks the size of the PR. In a full review, one `standards` session must hold every material changed file. So the code adds up the bytes of these files, at the head (at the base for a deleted file). If the total is more than 2 bytes for each token of `REVIEWER_CONTEXT_WINDOW_TOKENS` (400 KB with the default), the review ends at once as INCOMPLETE and asks the author to split the PR. No model call is made.

The agent decides how to review:

1. **Depth.** `trivial` is only for a small documentation change: 20 changed lines or fewer, no governing rule changed and no spec. The agent then reads every diff itself. Every other PR gets a `full` review.
2. **explorer.** It maps the change first: what each changed module does, who calls it and where a defect is most likely. It judges nothing.
3. **standards.** It reads every changed file's diff in full and the target branch's agent guides, coding standards and glossary in full. The target branch's rules are the baseline. If the PR edits a rule, the subagent assesses that edit (clarifies, strengthens, weakens or unclear) and still reviews against the old rule. So a PR cannot weaken a rule to excuse itself. A finding is blocking only when it breaks a project rule, an accepted ADR, a glossary meaning or correctness. A note names a concrete risk and says what could go wrong. The subagents and the agent drop a note when tests pin the behavior on purpose, the spec, the PR description or the target branch's glossary asks for it, the cited rule is met, or no rule applies and nothing can go wrong. When the agent resolves a contradiction about a note as intended or compliant, it removes the note and keeps the contradiction as resolved. These reasons never drop a blocking finding.
4. **spec.** It runs only when the PR has a spec. It decides the scope from what the PR claims to finish. Work outside the scope is not a miss. Each finding quotes the spec's exact words and cites `SPEC`. Without a spec, the review is a general review. A manual review without a spec states that a person with write access confirmed it with `/review`.

The agent reads the subagents' answers critically, merges findings that are the same problem and writes the whole report, verdict included.

### Follow-ups on the previous review

In each attempt, the code asks the hub for the task's previous review (`previousReview`). The hub fixes it at the task's first claim, so every attempt of one task gets the same previous review. When there is one, the brief lists its earlier findings as `E1` to `En`, in their order in the previous report, with severity, axis, title, detail and location. The brief also names the previous head SHA, as information only. The agent judges each earlier finding against the current snapshot, so the follow-ups stay correct after a force push. Without a previous review, the brief is the same as for a first review.

The agent decides each follow-up:

- `open`: the finding is still there, fully or partly. The agent carries it as a finding with `earlier: "En"`. Its title, detail, severity and location can change, for example when a partial fix lowers the severity or the lines move.
- `resolved`: the change fixed it. The agent gives a one-line reason.
- `withdrawn`: the agent now finds it wrong or no longer relevant. The agent gives a one-line reason.

In a full review, the agent gives the earlier findings to `standards` and `spec`, so that they do not report them again as new findings. They tell the agent what they found for each earlier finding on their axis. In a trivial review, the agent decides alone. The earlier findings do not change which depth is allowed.

The code then checks the report. It never rewrites it. When the code finds an issue, it sends the issue back to the same session, and the agent fixes its own report. After two corrections that fail, the attempt fails and a fresh attempt follows. The code checks that:

- The report matches the schema, and the verdict agrees with the findings: FAIL needs a blocking finding, and PASS cannot keep one.
- The depth is allowed. A `trivial` depth for a code change is refused.
- PASS has full coverage. In a full review, `standards` read every material changed file and every required rule in full. In a trivial review, the agent itself read them. When the PR has a spec, `spec` read it in full. The code checks this from the tools' own read records, not from what the model says it read.
- Each finding points at a file an agent read and a line that exists. Each spec finding quotes words that are in `SPEC`. A PR without a spec has no spec findings.
- Every governing rule the PR changes is assessed, and a spec review states its scope.
- Each axis result agrees with the findings: a FAIL result needs a blocking finding on its axis, and PASS needs every axis to pass. A spec result needs a spec.
- Each earlier finding of the previous review gets exactly one follow-up. The follow-up is a carried finding (`earlier: "En"`, follow-up `open`), or an entry in `resolved` or `withdrawn` with a one-line reason. A follow-up names only an earlier finding that exists. A review without a previous review has no `earlier`, `resolved` or `withdrawn` entries. A carried finding counts for the verdict and the axis results like any other finding.

The code adds what only it knows: the binding to the task and snapshot, the sessions, the files read and the gaps, the CI evidence, the spec entry (present with its hash, size and read status, or absent with the person who confirmed the review) and the standard limits (static inspection, CI unavailable, no spec). Then it binds the report to its contract. If the contract refuses it there, the attempt fails at once and the code sends no correction. The agent cannot fix what code made.

The hub posts the findings as one GitHub review. A finding goes inline when its lines are in the PR's diff. Other findings go in the review body, with the reason they are not inline. The body also lists what the reviewer could not establish, for example files it did not read in full or CI results it could not get. When a new commit gets its review, the hub dismisses its own earlier approvals, so the PR shows only the latest verdict as an approval.

The agent and its subagents get read-only tools over the pinned snapshot. They cannot run a shell, write files or fetch pages. They never run, build or test the code, so the review is static.

## Settings

| Setting                          | Use                                                                                                                                                                                                                                |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HUB_URL`                        | The hub's deployment URL. Without it, the reviewer is `off`.                                                                                                                                                                       |
| `MACHINE_KEY_FILE`               | The reviewer's machine key file. The default is the secret `/run/secrets/reviewer_machine_key`.                                                                                                                                    |
| `REVIEW_DEADLINE_MINUTES`        | The deadline of one review task's execution budget, 1 to 120. The default is 20.                                                                                                                                                   |
| `REVIEWER_MODEL`                 | The model. It is set at build time.                                                                                                                                                                                                |
| `REVIEWER_CONTEXT_WINDOW_TOKENS` | The context window that the reviewer and its subagents give Eve, 16000 to 2000000. The default is 200000. Keep it at or below the window of the model that the model API serves. It also sets the largest PR the reviewer reviews. |

## Access

The reviewer holds one secret for the hub: the reviewer machine key of its machine (see [machine keys](../../README.md#machine-keys)). It sends the key with each call to the hub. With it, the reviewer claims and works only `review` tasks, and gets a short-lived read-only token for the repository of the task it holds. At start, it asks the hub `whoami` and halts when the hub refuses the key or the key is for another role. It has no Convex deploy key and no GitHub App credential.

## Where the code is

| Path                   | Holds                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `agent/`               | Eve config: the agent, its subagents, instructions, tools, channel and its start-up     |
| `src/reviewer.ts`      | The agent worker definition: task words, workspace, brief, report schema and contract   |
| `src/report-checks.ts` | The report checks that send corrections, and the fields that only code adds to a report |
| `src/review-tools.ts`  | The read-only snapshot tools of the agent and its subagents                             |
| `testing/`             | The worker harness of the reviewer's tests on the `BoardClient` fake                    |
| `Dockerfile`           | The reviewer image                                                                      |

The reviewer and the explainer share code in `packages/`:

- `packages/agent-runtime`: the model settings, the Eve channel, Eve sessions, the agent lifecycle, and the attempt records with the read log of each attempt.
- `packages/agent-worker`: the agent worker pipeline (`defineAgentWorker`), the `BoardClient` interface and its Convex client for the hub, the start-up runtime, the Board task lifecycle and the checked Eve session with its corrections. It knows nothing about pull requests or repositories.
- `packages/repository`: snapshots, the attempt's spec and description, the read-only snapshot tools with their Eve definitions, and the pull request parts: the task subject, the workspace (snapshot, spec and description, and the sweep that removes them after 7 days), the brief lines and repository access through the hub.
