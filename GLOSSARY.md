# Glossary

Terms the code and docs use. Each entry is here because the word is easy to read the wrong way.

## Tasks

**Task board**:
Vercel Board. It holds the tasks, claims, results and publication records. Agents claim their own work from it. Short form: Board.
_Avoid_: Coordinator, queue

**Event source**:
A place where work starts and where its result goes back, such as GitHub. The bridge turns its events into tasks.
_Avoid_: Integration (for a source)

**Task type**:
What a Board worker needs from its agent: the task kind (the `kind` label and the prefix of its records, such as `review-attempt`), the request, the result contract and the words its replies use. Recovery reads records already on Board, so a task type's kind and words never change once its tasks exist.

**Agent worker definition**:
One agent's work in one object, made with `defineAgentWorker`: its role, task, optional workspace, brief, output schema, checks, result and contract. The shared Board worker code runs every definition the same way: claim, prepare the workspace, one Eve session, corrections, bind and complete.

**Attempt**:
One run of a task under a valid claim, in a fresh Eve session. An attempt is never continued. After a crash, restart or lost lease, the next claim starts a new attempt. A review attempt is the reviewer's kind of attempt.
_Avoid_: Resume (that word names the end of a pause), rerun

**Execution budget**:
The limits on one task: a deadline (20 minutes by default) and two transient retries, across all its attempts. Time while the model API cannot serve the model does not count. A spent budget fails the task.
_Avoid_: Job timeout

## Review

**Review task**:
A Board task to review one fixed PR head. It completes when the reviewer's report is accepted, also when the verdict is FAIL. Publication to GitHub is tracked apart from completion.
_Avoid_: Review job

**Review request**:
The versioned record a review task carries: repository, PR, pinned head and base, trigger and requirement references. Its request id is the task's idempotency key: one review per PR head. An explain task carries the same record, with its own request id.

**Explain task**:
A Board task (`kind=explain`) to write the walkthrough of one fixed PR head. The bridge admits it next to the review task, in the same channel. The explainer agent works it and returns a walkthrough report (`walkthrough-report/v1`). It never blocks or waits for the review.

**Repository snapshot**:
The exact base and head commits one attempt reads, pinned by SHA. Reads go through git's object store. Nothing is checked out or run, and a missing head is never replaced by another commit. The agent removes its pins and attempt records after 7 days.
_Avoid_: Checkout, working copy

**Governing project rules**:
The agent guides, coding standards, glossary and accepted ADRs on the PR's target branch. A review applies them. A PR's edits to them are reviewed, never used as the baseline.

**Requirement source**:
An issue or link the PR names as its specification, such as a closing issue. The reviewer's code reads it before the review. A source it cannot read is reported, never guessed at. A PR with no readable source gets a general review only.
_Avoid_: Spec URL, ticket

**Review report**:
The validated result of one review attempt: verdict, confidence, findings and limits, bound to the task, attempt and snapshot. It is accepted only when the reviewer completes the task under a valid claim. A stored report without that completion gives no right to publish.
_Avoid_: Review comment

**INCOMPLETE**:
Has two meanings. As a report's verdict, the review ran but could not read what it needed: the task completes with that report. As the `review-incomplete` marker, the execution budget ran out before any report: the task fails.

**Review depth**:
How far the reviewer agent takes one review. `trivial` is a small documentation-only change that the agent reads itself. `full` sends the change to the explorer, standards and spec subagents. Code refuses a trivial depth that the change does not allow.

**Report correction**:
A message the reviewer's code sends back to the review session when the agent's report fails a check. The agent fixes its own report. Code never rewrites it. A contract failure in the fields code made gets no correction: the attempt fails at once.
_Avoid_: Retry (that word names a new attempt)

**Walkthrough**:
The explainer agent's account of a change for people, from the explain task. It sees the diff but not the findings, and judges nothing. The bridge posts it as one PR comment and updates that comment for each new head.

**Superseded review task**:
A review or explain task whose head is no longer the PR's head. The bridge labels and cancels it unless it already completed. Its result is never published as the current review.
_Avoid_: Stale task

**Review retry**:
A new task for a head whose last task of the same kind failed. Closing and reopening the PR is the only way to ask for one. It retries only the kind that failed. Nothing retries a failed task on its own.
_Avoid_: Rerun

## Bridge

**Bridge**:
The Vercel project in `apps/bridge`. It admits events from event sources as tasks, serves the Board gateway, pairs agents, gives agents access to a task's source and publishes results back to the source.

**Admission**:
The bridge turning a genuine, eligible event into a task, such as a pull request event into a review task. It succeeds only when Board confirms the task. A failed admission is reported to the sender, which can redeliver the event. Nothing is queued locally.
_Avoid_: Enqueue

**Board gateway**:
The bridge route through which agents reach Board. It holds the Board credential, fixes the agent's identity and allows only the agent's own task work.
_Avoid_: Board proxy

**Bridge producer**:
The actor the bridge writes tasks as (`<principal>+bridge`). Agents accept tasks only from it.

**Repository access grant**:
A short-lived, read-only token for the repository of the task an agent holds, such as a GitHub App installation token. It stays in the agent's memory and never goes into Board, the model's context, reports, logs or files.
_Avoid_: Source credential

**Publication status**:
The delivery state of an accepted result: `pending`, `published`, `withheld` (the result gives no right to publish, cannot be read, or no longer matches the source, for example because the PR head moved) or `failed` (needs the operator). The bridge records it on the task. It is separate from task completion and from the verdict.

**Delivery attempt**:
One try to publish one accepted result back to the task's event source, such as a review on the GitHub PR. Its first publication record is its lock, so two runs never deliver the same attempt. It is not an Attempt: it publishes a result and never runs the task again.
_Avoid_: Republish

**Publication watcher**:
The bridge's handler that Board wakes when a task completes. It starts a delivery attempt for the accepted result. It writes publication records as the publisher actor (`<principal>+publisher`), and the bridge trusts only that actor's records. When the event source does not answer, the watcher throws and Board runs it again after a wait. A publication gets at most five delivery attempts in all, then it is `failed`. Nothing else retries a publication: the bridge has no schedule. Register the watcher again with `POST /api/board/watchers` after the watcher set changes.

**Publication marker**:
A hidden identity in what the bridge publishes to the event source (task, attempt and report digest), such as the body of a GitHub review. The bridge uses it to find a result it already published instead of publishing it again.

## Pairing

**Trusted machine**:
A machine that holds the agent admin secret (`AGENT_ADMIN_SECRET`). Only a trusted machine makes pairing codes and revokes machines.

**Pairing code**:
A one-use code, valid for 10 minutes, that lets one named machine register its agent key.
_Avoid_: Invite token

**Agent key**:
A machine's own Ed25519 private key. It never leaves the machine. The agent registry holds only its public half.
_Avoid_: Reviewer key, machine secret

**Agent registry**:
The private Board channel (default `agents`) where the bridge records each paired machine. The bridge trusts only records its own `registry` actor wrote.

**Session token**:
A 15-minute token the bridge gives a paired machine for one role after the machine signs a challenge with its agent key.
_Avoid_: Board token

## Runtime and proof

**Model API**:
The OpenAI-compatible API the agents call, run outside this project. Agents get only its URL and a client key. Its URL setting is `MODEL_API_URL`.
_Avoid_: Proxy, provider, AI Gateway

**Agent lifecycle**:
The states an agent's work goes through in its container: `starting`, `blocked`, `running`, `off`, `draining`, `paused` and `stopped`. The agent writes its state to a state file in the container. The operator CLI reads it.

**Startup check**:
A check an agent runs before it takes work, such as "its workspace is writable". A failed check makes the agent `blocked` and names the fix. The checks run at start and again at each resume.

**Intent**:
What the operator wants an agent to do: run or pause. The operator CLI writes it to the agent's control folder, which the agent reads but cannot change. No intent file means run. An intent file the agent cannot read or parse means pause.

**Pause**:
An intent that stops an agent from claiming new work. It lasts across restarts until a resume. By default the agent drains first. With `--now`, it releases the held task at once.
_Avoid_: Stop (that ends the container)

**Resume**:
An intent that lets a paused agent claim work again. The agent runs its startup checks again first.

**Held task**:
The task an agent has claimed and is working on now.

**Drain**:
To finish the held task and then claim nothing more. While it drains, the agent is `draining`.

**Release**:
To give up the held task at once, so that another machine can claim it.

**Halt**:
The agent's work stops by itself on a failure it cannot fix, such as a refused agent key. The agent becomes `blocked` with the reason, and a resume starts it again.

**Rehearsal**:
A test that runs built parts against local doubles, such as the bridge's built Vercel functions with a local Board and a GitHub double. It proves the parts agree. It does not prove hosted behavior.
