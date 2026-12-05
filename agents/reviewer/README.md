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
    participant M as Model API

    GH->>B: PR opened (signed webhook)
    B->>BD: Create review task for the PR head
    R->>B: Claim the next task (Board gateway)
    B->>BD: Claim as the reviewer
    R->>B: Ask for repository access
    B-->>R: Read-only token for this repository
    R->>GH: Fetch the PR head and target branch
    R->>M: One review session (agent and subagents)
    R->>B: Store report, complete task
    B->>BD: Complete task
    BD-->>B: Watcher wake-up
    B->>GH: Walkthrough comment, then one review
    B->>BD: Record the publication on the task
```

The bridge reviews each PR head once. A new commit gets a new review and supersedes the old task. To retry a failed review, close and reopen the PR.

The bridge acts only on events. There is no scheduled job that looks for missed work:

- If GitHub did not deliver the webhook, redeliver it from the GitHub App's advanced settings, or push a new commit.
- If GitHub is not available when the bridge publishes, Board runs the publication watcher again. A publication gets at most five delivery attempts in all, then it is `failed`.

## What the review does

```mermaid
flowchart TD
    W[Board worker code<br/>claim, snapshot, requirements] --> R[Reviewer agent<br/>one Eve session]
    R --> D{Depth}
    D -- trivial --> RR[Reviewer reads every diff itself]
    D -- full --> EXP[explorer<br/>maps the change]
    EXP --> ST[standards<br/>rules and correctness]
    EXP --> SP[spec<br/>linked requirements]
    EXP --> EX[explainer<br/>walkthrough]
    ST --> REP[Report<br/>written by the agent]
    SP --> REP
    EX --> REP
    RR --> REP
    REP --> C{Code checks}
    C -- issues --> R
    C -- accepted --> V[Verdict]
    V --> PASS["PASS → approval 👍"]
    V --> FAIL["FAIL → comment 👎"]
    V --> INC["INCOMPLETE → comment 😕"]
```

The Board worker code claims the task. It pins one snapshot for the attempt: the PR head, the target branch and the diff between them. It fetches the requirement sources the PR links, such as a closing issue or a repository file. The model never fetches. Then the code opens one Eve session with the `reviewer` agent and waits for its report.

The agent decides how to review:

1. **Depth.** `trivial` is only for a small documentation change: 20 changed lines or fewer, no governing rule changed and no requirement source retrieved. The agent then reads every diff itself. Every other PR gets a `full` review.
2. **explorer.** It maps the change first: what each changed module does, who calls it and where a defect is most likely. It judges nothing.
3. **standards.** It reads every changed file's diff in full and the target branch's agent guides, coding standards and glossary in full. The target branch's rules are the baseline. If the PR edits a rule, the subagent assesses that edit (clarifies, strengthens, weakens or unclear) and still reviews against the old rule. So a PR cannot weaken a rule to excuse itself. A finding is blocking only when it breaks a project rule, an accepted ADR, a glossary meaning or correctness.
4. **spec.** It runs only when a requirement source was retrieved. It decides the scope from what the PR claims: `Closes #7` claims the issue, and "part of #7" claims less. Work outside the scope is not a miss. Each finding quotes the requirement's exact words.
5. **explainer.** It writes the walkthrough. See [Why a walkthrough](#why-a-walkthrough).

The agent reads the subagents' answers critically, merges findings that are the same problem and writes the whole report, verdict included.

The code then checks the report. It never rewrites it. When the code finds an issue, it sends the issue back to the same session, and the agent fixes its own report. After two corrections that fail, the attempt fails and a fresh attempt follows. The code checks that:

- The report matches the schema, and the verdict agrees with the findings: FAIL needs a blocking finding, and PASS cannot keep one.
- The depth is allowed. A `trivial` depth for a code change is refused.
- PASS has full coverage. In a full review, `standards` read every material changed file and every required rule in full. In a trivial review, the agent itself read them. Each applied requirement source was read in full by `spec` and was not truncated at retrieval. The code checks this from the tools' own read records, not from what the model says it read.
- Each finding points at a file an agent read and a line that exists. Each spec finding quotes words that are in its source, and cites a source assessed as applied.
- Every governing rule the PR changes and every retrieved source is assessed.

The code adds what only it knows: the binding to the task and snapshot, the sessions, the files read and the gaps, the CI evidence, each source's version and read status, and the standard limits (static inspection, CI unavailable, sources that could not be read).

The bridge posts the findings as one GitHub review. A finding goes inline when its lines are in the PR's diff. Other findings go in the review body, with the reason they are not inline. The body also lists what the reviewer could not establish, for example files it did not read in full or CI results it could not get. When a new commit gets its review, the bridge dismisses its own earlier approvals, so the PR shows only the latest verdict as an approval.

The agent and its subagents get read-only tools over the pinned snapshot. They cannot run a shell, write files or fetch pages. They never run, build or test the code, so the review is static.

## Why a walkthrough

A verdict and a list of findings tell people what is wrong. They do not tell people what the change does. A reviewer who does not understand the change cannot judge the findings, and cannot find the problems the model missed. The walkthrough fills that gap.

The `explainer` subagent is not a reviewer. It reads the PR description and the diff, and it writes three parts:

- **What changed and why:** the old behavior, the new behavior and the problem it solves.
- **How it works:** the important path, step by step, with a small diagram where one helps.
- **Risks:** compatibility, rollback or remaining work, only when there are concrete ones.

The explainer gets the explorer's map but never the findings, and it judges nothing. So the walkthrough cannot argue for the findings or soften them. When the walkthrough and the findings disagree, that is a signal for the human reviewer to look closer.

The bridge posts the walkthrough as one PR comment before the review, and updates the same comment for each new head. If GitHub refuses the comment, the review still goes out.

## Access

The reviewer holds one secret for the bridge: its machine's agent key, made when the machine paired (see [pairing](../../README.md#pairing-a-machine)). With it, the reviewer gets short-lived session tokens. With those, the reviewer reaches Board through the bridge's Board gateway and gets a short-lived read-only token for the repository of the task it holds. It has no Board, Vercel or GitHub App credential.

## Where the code is

| Path                        | Holds                                                              |
| --------------------------- | ------------------------------------------------------------------ |
| `agent/`                    | Eve config: the agent, its subagents, instructions, tools, channel |
| `src/reviewer-lifecycle.ts` | Entry point: starts and stops the Board runtime                    |
| `src/board/`                | Board worker: claims, bounds and completes review tasks            |
| `src/analysis/`             | Review analysis: the review session, report checks and corrections |
| `src/tools/`                | The read-only review tools the agent and its subagents use         |
| `src/workspace/`            | Snapshots, retrieved requirements and the read log of each attempt |
| `src/model/`                | Model API settings and the settings every agent shares             |
| `src/credentials.ts`        | Paths of the mounted secret files                                  |
| `testing/`                  | Test doubles: scripted Eve, local Board, fixture repository        |
| `Dockerfile`                | The reviewer image                                                 |
