# PR review

## Language

**Project knowledge**:
Durable, project-specific rules and context kept in the project repository, such as AGENTS.md and coding standards, and shared by all agents working on that project.
_Avoid_: Chat history

**Specification**:
Requirements identified in GitHub or referenced by a link in a PR, against which its changes are reviewed when accessible. A specification is optional; without accessible requirements, review coverage is general rather than spec-based.
_Avoid_: Inferred intent

**Repository snapshot**:
The exact base and head commits of a PR that one attempt reads, verified and pinned by SHA in an agent's bare repository cache and bound to that attempt (`@access-guild/repository-snapshot`). Reads go through git's object store at those commits: nothing is checked out or executed, symlinks are never followed, and a later fetch or another attempt cannot change it. An unobtainable head is never replaced by another commit.
_Avoid_: Checkout, working copy

**Review snapshot**:
The repository snapshot a review attempt reads. Review tools read only it.
_Avoid_: Checkout, working copy

**Repository access grant**:
A short-lived, read-only installation token the GitHub bridge mints for the repository of a review task the reviewer currently holds. It stays in reviewer memory and is used only by the reviewer's own code, for that one repository: git fetches of the review snapshot and read-only GitHub REST reads (the PR's description, linked issues and files, existing check runs and commit statuses). It never enters Board, model context, reports, logs or files.
_Avoid_: GitHub credential, App key

**Governing project rules**:
A repository's agent guides, coding standards, glossary and accepted ADRs on the PR's target branch, the baseline a review applies. A PR's edits to them are assessed explicitly, never adopted as the baseline.

**General review**:
A review of PR changes against repository standards and engineering correctness, without claiming compliance with an unavailable specification.

**Spec review**:
A review of PR changes against accessible, linked requirements, reported separately from standards findings. It runs as its own fresh pass over the same review snapshot as the Standards pass and is skipped when no requirement source can be read.

**Requirement source**:
An issue or link the review request identifies as a specification (closing issues, links labelled as specs), retrieved by the reviewer's own code before review: GitHub content of the reviewed repository through its repository access grant, public pages through a bounded fetch, nothing else (a `board-verify` acceptance task's fixture repository stands in for the GitHub content, from what the operator staged). The report records each source's retrieved version or why it could not be read, and how the Spec pass judged it (`applied`, `context-only`, `not-requirements`, `ambiguous`, `conflicting`). An unreadable source is disclosed, never guessed at.
_Avoid_: Spec URL, ticket

**Spec scope**:
The requirements a PR affects and claims to finish, which bound its Spec review. A broader specification is context: requirements outside the scope are not reported as missing.

**Review synthesis**:
The final pass of a review attempt with an applied specification: it explains the whole change, gives one confidence, merges findings that are the same problem while keeping each one's axis and citation, and records contradictions. It cannot drop a finding or change its severity; code decides the verdict.

**Explainer pass**:
The pass of a review attempt that explains the change to the people who review it, in its own session beside the review passes. It sees the snapshot and the diff but not the review's findings, and judges nothing. Its result is the walkthrough.

**Walkthrough**:
The explainer's account of a change for people: what changed and why, how it works with diagrams where flow matters, and risks. The bridge publishes it as the PR's one walkthrough comment, before the review and apart from it, with CI evidence added by the bridge. It describes the agent's reading of the diff; nothing was run.

**Review confidence**:
A score from 1 to 5 expressing confidence that the reviewed changes are correct, accompanied by evidence and coverage limits. It is separate from the review verdict.

**Review task**:
A request on the task board to review a fixed PR snapshot. Completion means the review was performed and its validated report accepted on Board, including when its code verdict is FAIL. GitHub delivery is tracked separately.
_Avoid_: Review job

**Review report**:
The validated, platform-neutral result of a review attempt, bound to its task, attempt and PR snapshot: verdict, confidence, explanation, Standards/Spec coverage, findings and limitations. It is accepted only when the reviewer completes the task under a valid claim with a result naming it; a stored report without that completion is not publication authority. A later valid owner may accept a report an interrupted owner stored, recording that provenance, only when it was stored before that owner's lease ended, that owner's claim confirmed it still held the task after storing it, and it is bound to the task's own snapshot.
_Avoid_: Review comment

**Review attempt**:
One execution of a review task under a valid claim, linked to its review sessions and evidence. An attempt is never continued. After a crash, restart or lost lease, the next valid claim starts a fresh attempt with fresh sessions, and the interrupted attempt counts as one attempt. An authorized manual re-review also starts a fresh attempt, even when the PR head has not changed. It is the reviewer's attempt.

**Board worker**:
An agent's deterministic Board task lifecycle (`@access-guild/board-worker`) for one channel and task type: claim-and-wait, the trust re-check, lease renewal and fencing, attempts within an execution budget, the model check, recovery and settlement. The agent supplies only its task type and how one attempt runs. The reviewer's Board worker works review tasks.
_Avoid_: Runner, job queue

**Task type**:
What a Board worker needs from its agent: the task kind (the `kind` label, and the prefix of attempt ids and of the records the worker writes, such as `review-attempt`), how a task's text becomes a request, what attempts are bound to and which snapshot they share, the result's contract and completion, and the words its replies use. Records on Board are read by other capabilities and by recovery of tasks already there, so a task type's kind and words never change once its tasks exist.

**Attempt**:
One execution of a Board worker's task under a valid claim, with the same retry and budget rules as a review attempt, which is the reviewer's kind of attempt.

**Execution budget**:
The bounds on performing one review task: the review deadline (20 minutes by default) and two transient retries, each in a fresh attempt. It runs from the first attempt that reached the model (an attempt released because the model endpoint could not serve the model spends nothing of it, nor does the time the task then waits released) and spans every attempt and reviewer process since the task was last settled unfinished, as recorded on the task, so recovery continues it rather than resetting it. A spent budget fails the task as an incomplete review; a person reopening or unblocking the task starts a new one.
_Avoid_: Job timeout

**Incomplete review**:
A review whose code or required context could not be sufficiently inspected to reach a verdict. An unavailable optional specification alone does not make a general review incomplete.
INCOMPLETE appears in two places with different task outcomes. As a review report's verdict, the review was performed and its report states what could not be inspected: the task completes with that report accepted, like PASS or FAIL. As the marker of the evidence a spent execution budget leaves (`review-incomplete`), execution never produced an accepted report: the task fails and no report is accepted.

**Task board**:
Vercel Board, the factory's shared authority for tasks, claims, dependencies, and work discussions. Agents claim their own work from it.
_Avoid_: Coordinator, Markdown queue

**Review channel**:
The task-board channel from which reviewer agents claim work admitted by the bridge producer.

**GitHub bridge**:
The supporting application that translates GitHub events into review tasks, consumes accepted Board results and publishes them through scoped GitHub access. It also serves the reviewer's Board gateway.

**Board gateway**:
The GitHub bridge route through which the reviewer reaches the task board. It holds the Board credential, fixes the reviewer's identity, and forwards only the reviewer's own work in the review channel; the reviewer holds no Board credential of its own.
_Avoid_: Board proxy, reviewer credential

**Trusted machine**:
A machine the operator controls and trusts with the agent admin secret (`AGENT_ADMIN_SECRET`, kept in `~/.access-guild/admin-secret`). Only a trusted machine makes pairing codes and revokes agent keys.
_Avoid_: Admin host

**Agent key**:
A machine's own Ed25519 private key, made by the setup wizard and kept 0400 in its state directory. It never leaves the machine; the agent registry holds only its public half. The machine signs with it to get a session token.
_Avoid_: Machine secret, reviewer key

**Pairing code**:
A one-use code, valid for 10 minutes, that lets one named machine add its agent key to the agent registry with the roles the operator chose. A trusted machine makes it with `pnpm factory pair create`. It is the only secret the factory prints, and only to the operator who made it.
_Avoid_: Invite token, enrollment key

**Agent registry**:
The private Board channel (default `agents`) where the GitHub bridge records each paired machine: its name, roles, public key and status (active, revoked, replaced or rotated). The bridge trusts only records its own `registry` actor wrote; other principals must have no access to the channel.
_Avoid_: Agent list, key store

**Session token**:
A short-lived token (15 minutes) that the GitHub bridge issues to a paired machine for one role after it signs a fresh challenge with its agent key. It authenticates the machine to the Board gateway and repository access, and names the machine in the bridge's logs.
_Avoid_: Access token, Board token

**Reviewer access key**:
The legacy shared secret for reviewer machines that are not paired yet. It authenticates a reviewer to the GitHub bridge's repository-access route and Board gateway while the bridge's Vercel project has `REVIEWER_ACCESS_KEY`, and names no machine. Pairing replaces it.
_Avoid_: Bridge key, Board token

**Admission**:
The GitHub bridge turning an authenticated, eligible PR event into a review task. It succeeds only when Board confirms the task; a delivery that could not be admitted is reported as failed and retried, never queued locally.
_Avoid_: Enqueue

**Review request**:
The validated, versioned record a review task carries: repository, PR, pinned head and base, trigger, source event and requirement references. Its request id is the task's idempotency key, so the same automatic request always maps to the same task: one review per PR head.

**Review retry**:
A new review task for a PR head whose last review task failed, requested by closing and reopening the PR. It is the only way the same head gets another review; its request id adds the retry number (`…:automatic:retry-1`). Nothing retries a failed review on its own.
_Avoid_: Rerun, retrigger, manual re-review (not available yet)

**Reconciliation**:
The GitHub bridge comparing enabled repositories' open PRs with Board, on a five-minute schedule or on demand, and admitting through the same admission as webhook deliveries wherever a PR's current head lacks its automatic review task. It recovers missed deliveries without duplicating work, reviving obsolete heads or retrying failed reviews; Board tasks are its only progress record.
_Avoid_: Backfill, sync, polling

**Superseded review task**:
A review task, first attempt or retry, whose pinned head is no longer the PR's head. The bridge labels it with the head that replaced it and cancels it unless it already completed; its history and any report stay. Its result is never published as the current review.
_Avoid_: Stale task, deleted task

**Bridge producer**:
The `github-bridge` actor (`<principal>+github-bridge`) of the GitHub bridge's production deployment, the only producer reviewers accept review tasks from. Only bridge code writes as that principal, and the Board gateway pins the reviewer's writes to its own profile, so within the bridge's principal the profile identifies the writer.
_Avoid_: GitHub user, bot label

**Publication status**:
The downstream delivery state of an accepted review result: `pending` (a delivery attempt started, or failed transiently and waits for publication recovery, with its cause and retry context), `published` (GitHub confirmed the review's id and URL), `withheld` (the result is no authority to publish, or no longer the PR's current review) or `failed` (delivery could not proceed and needs the operator, with its cause). The bridge's publisher records it on the review task as a publication record and a `publication` label. It is separate from review-task completion and the report's code verdict.
_Avoid_: Receipt (for the publication record)

**Delivery attempt**:
One numbered try at publishing one completion's accepted result to GitHub, started by the watcher, a scheduled publication recovery run or the operator. Its first publication record is its lock, so concurrent runs never deliver the same attempt twice. It is not a review attempt: it never reruns review or touches the completed task.
_Avoid_: Retry job, republish

**Publication recovery**:
The GitHub bridge delivering, every five minutes and on the operator's demand, the completed review tasks whose wake-up was missed or whose delivery is still `pending`, from their saved reports on Board. It reconciles GitHub by the publication marker before any write, and Board and GitHub are its only record. Board completion, the GitHub review and Board's publication record stay separate transactions with no exactly-once guarantee across them.
_Avoid_: Republish, backfill

**Publication marker**:
The identity of one accepted result's GitHub review (task, attempt and report digest), hidden in the review body, by which the bridge finds a review it already published instead of posting another. A new review task has a new marker, so a fresh attempt at the same head is a new review, not a duplicate.

**Journey acceptance**:
The operator's proof of the whole review path on real services: a controlled repository's seeded PRs go from GitHub's signed delivery through the deployed GitHub bridge and the hosted task board to the Docker reviewer's real analysis, and come back as GitHub reviews (an approval for a PASS, a comment otherwise) with publication records (`pnpm factory journey-verify`). It composes the narrower acceptance commands and lists every prerequisite it could not prove as a blocker, never as a pass.
_Avoid_: End-to-end test, smoke test

**Rehearsal**:
A run of an acceptance command against local doubles (built bridge functions, the GitHub double, Board's local backend, a stand-in review analysis), so the operator's hosted run is not its first run. A rehearsal proves the pieces agree; it is not acceptance, which always uses the real services.

**Model endpoint**:
The OpenAI-compatible model API the reviewer calls, run outside this project. The factory knows only its base URL (`MODEL_ENDPOINT_URL`) and the client key it issued. It holds the provider logins. Eve reports the reviewer's model as `model-endpoint/<model>`.
_Avoid_: proxy, provider, AI Gateway

**Integration**:
Platform-specific capabilities that connect an external service to factory inputs and outputs. GitHub is the initial integration; others can be added independently.
