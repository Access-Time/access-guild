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
    R->>M: Review passes in fresh sessions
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
    S[Pinned snapshot<br/>PR head and target branch] --> ST[Standards pass<br/>the repository's own rules]
    S --> REQ{Readable linked<br/>requirements?}
    REQ -- yes --> SP[Spec pass<br/>the linked requirements]
    REQ -- no --> NS[No Spec result<br/>general review only]
    SP --> SY[Synthesis<br/>when the Spec pass applied a source]
    ST --> SY
    ST --> V{Verdict<br/>decided by code}
    SY --> V
    NS --> V
    S --> EX[Explainer pass<br/>walkthrough for people]
    V --> PASS["PASS → approval 👍"]
    V --> FAIL["FAIL → comment 👎"]
    V --> INC["INCOMPLETE → comment 😕"]
```

The reviewer pins one snapshot for each attempt: the PR head, the target branch and the diff between them. Every pass reads the same snapshot. Each pass runs in its own new Eve session and sees only what its session gets.

1. **Standards pass.** The model reads every changed file's diff in full, and the code around it where correctness depends on it. It reads the target branch's agent guides, coding standards and glossary in full, and the accepted ADRs that apply. The target branch's rules are the baseline. If the PR edits a rule, the model assesses that edit (clarifies, strengthens, weakens or unclear) and still reviews against the old rule. So a PR cannot weaken a rule to excuse itself. A finding is blocking only when it breaks a project rule, an accepted ADR, a glossary meaning or correctness. Other findings are notes.
2. **Spec pass.** Before any session starts, trusted code fetches the requirement sources the PR links, such as a closing issue or a repository file. The model never fetches. The model decides the scope from what the PR claims: `Closes #7` claims the issue, and "part of #7" claims less. Work outside the scope is not a miss. Each finding quotes the requirement's exact words, and code checks that the quote is in the source. A source that cannot be read is disclosed, never guessed. If no source can be read, the Spec pass does not run, and the review claims no spec compliance.
3. **Synthesis.** This runs only when the Spec pass applied a source. It writes one explanation and one confidence for the whole change. It merges findings from the two passes that are the same problem and records findings that disagree. It cannot remove a finding or change its severity.
4. **Verdict.** Code decides it, not the model:
   - FAIL when any finding is blocking.
   - Otherwise INCOMPLETE when a pass says INCOMPLETE, or when the session did not read all the required code, rules or applied requirements. Code checks this from the tools' own records, not from what the model says it read.
   - Otherwise PASS.

The bridge posts the findings as one GitHub review. A finding goes inline when its lines are in the PR's diff. Other findings go in the review body, with the reason they are not inline. The body also lists what the reviewer could not establish, for example files it did not read in full or CI results it could not get. When a new commit gets its review, the bridge dismisses its own earlier approvals, so the PR shows only the latest verdict as an approval.

The model gets eight read-only tools over the pinned snapshot. It cannot run a shell, write files or fetch pages. It never runs, builds or tests the code, so the review is static.

## Why a walkthrough

A verdict and a list of findings tell people what is wrong. They do not tell people what the change does. A reviewer who does not understand the change cannot judge the findings, and cannot find the problems the model missed. The walkthrough fills that gap.

The explainer pass is not a reviewer. It reads the PR description and the diff, and it writes three parts:

- **What changed and why:** the old behavior, the new behavior and the problem it solves.
- **How it works:** the important path, step by step, with a small diagram where one helps.
- **Risks:** compatibility, rollback or remaining work, only when there are concrete ones.

The explainer never sees the findings, and it judges nothing. This keeps the two outputs independent:

- The walkthrough cannot argue for the findings or soften them.
- The findings cannot shape how the change is described.
- When the walkthrough and the findings disagree, that is a signal for the human reviewer to look closer.

The bridge posts the walkthrough as one PR comment before the review, and updates the same comment for each new head. The walkthrough is a courtesy. If the explainer cannot finish, or GitHub refuses the comment, the review still goes out.

## Access

The reviewer holds one secret for the bridge: its machine's agent key, made when the machine paired (see [pairing](../../README.md#pairing-a-machine)). With it, the reviewer gets short-lived session tokens. With those, the reviewer reaches Board through the bridge's Board gateway and gets a short-lived read-only token for the repository of the task it holds. It has no Board, Vercel or GitHub App credential.

## Where the code is

| Path         | Holds                                                   |
| ------------ | ------------------------------------------------------- |
| `agent/`     | Eve config: the agent, its instructions, tools, channel |
| `src/`       | Review analysis, tools, Board runtime                   |
| `Dockerfile` | The reviewer image                                      |
