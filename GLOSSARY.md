# Glossary

Terms the code and docs use. Each entry is here because the word is easy to read the wrong way.

## Tasks

**Task board**:
The hub's typed tables for pull request tasks (`review` and `explain`), their claims, results and publication status, the agent registry and the task events. Agents claim their own work from it. Short form: Board. It replaced Vercel Board, whose data stays as a read-only archive.
_Avoid_: Coordinator, queue

**Event source**:
A place where work starts and where its result goes back, such as GitHub. The hub turns its events into tasks.
_Avoid_: Integration (for a source)

**Task type**:
What a Board worker needs from its agent: the task kind, how to read the request from a claim, the result, the completion summary and the words its log lines use.

**Agent worker definition**:
One agent's work in one object, made with `defineAgentWorker`: its role, task, optional workspace, brief, output schema, checks, result and contract. The shared Board worker code runs every definition the same way: claim, prepare the workspace, one Eve session, corrections, bind, store the report and complete.

**Attempt**:
One run of a task under a valid claim, in a fresh Eve session. An attempt is never continued. After a crash, restart or lost lease, the next claim starts a new attempt. A review attempt is the reviewer's kind of attempt.
_Avoid_: Resume (that word names the end of a pause), rerun

**Execution budget**:
The limits on one task, kept on the task across all its attempts and machines. Each agent sets its deadline (`REVIEW_DEADLINE_MINUTES`, default 20; `EXPLAIN_DEADLINE_MINUTES`, default 10), and the first claim fixes it. The deadline runs from the first claim. Time the task waits after a release or a lease expiry does not count. At most three attempts count (one and two transient retries). An attempt ended by a paused release, such as a pause `--now`, a halt or a model API outage, does not count. A spent budget fails the task.
_Avoid_: Job timeout

**Lease**:
How long a claim holds a task before it runs out, 300 seconds by default. The agent renews it every third of the lease. The hub never lets a lease run past the task's deadline. When a lease runs out, the task goes back to `ready`, or fails when its execution budget is spent.

**Epoch**:
The number of one claim of a task. Each claim gets a new epoch. Every call on a held task names it, so a call from an older claim is refused as `claim-lost`. Attempt numbers count across epochs.

**Task event**:
One entry in a task's append-only log on Board, such as `claimed`, `attempt-started`, `attempt-ended`, `released`, `lease-expired`, `completed` or `published`. The hub writes it in the same transaction as the change it records. It holds each attempt's history: start, end, cause and Eve sessions.

## Review

**Review task**:
A Board task (`kind=review`) to review one fixed PR head. It completes when the reviewer's report is accepted, also when the verdict is FAIL. Publication to GitHub is tracked apart from completion.
_Avoid_: Review job

**Task request**:
The versioned record each task carries (`task-request/v1`): its request id, its trigger and its subject. The request id is the task's idempotency key: one task of each kind for each subject version. The review and explain tasks of one PR head carry the same subject, with their own request ids.
_Avoid_: Review request

**Subject**:
What a task works on, as its event source describes it. The `source` field names its shape. The only subject is `github-pull-request`: the repository, the PR, its pinned head and base, the webhook delivery, the PR title and description and the spec. The hub keys its tasks by the subject's key (`github:<repository id>:pr:<number>`) and version (the head SHA). A new event source adds one subject shape in `packages/contracts/src/subjects/`, its validators in `apps/hub/src/schema/`, one entry in `apps/hub/src/schema/sources.ts` and one case in `subjectIdentity`.

**Explain task**:
A Board task (`kind=explain`) to write the walkthrough of one fixed PR head. The hub admits it next to the review task, on its own. The explainer agent works it and returns a walkthrough report (`walkthrough-report/v2`). It never blocks or waits for the review.

**Repository snapshot**:
The exact base and head commits one attempt reads, pinned by SHA. Reads go through git's object store. Nothing is checked out or run, and a missing head is never replaced by another commit. The agent removes its pins and attempt records after 7 days.
_Avoid_: Checkout, working copy

**Governing project rules**:
The agent guides, coding standards, glossary and accepted ADRs on the PR's target branch. A review applies them. A PR's edits to them are reviewed, never used as the baseline.

**Spec**:
The text under the `## Spec` heading of the PR description, kept with the task at admission. The review checks the change against it only. The rest of the description is context, and a link in it is not a spec. The hub reads no issue tracker and no linked page. Without a spec, the hub admits no automatic review task and posts one spec notice on the PR. A person with write access then adds the section and comments `/review`, or comments `/review` to confirm a review without a spec, which is a general review.
_Avoid_: Requirement source, ticket, spec URL

**Review report**:
The validated result of one review attempt: verdict, merge confidence, findings and limits, bound to the task, attempt and snapshot. It is accepted only when the reviewer completes the task under a valid claim. A stored report without that completion gives no right to publish.
_Avoid_: Review comment

**Note**:
A review finding that is not blocking. It names a concrete risk or a likely defect that a person should act on or decide about, and says what could go wrong. Behavior that is intended, required or compliant is not a note.
_Avoid_: Observation, comment (for a note)

**Previous review**:
The latest published review report of the same PR when a review task is first claimed, from any head and from an automatic or a manual task. The new review follows up on its findings. A result that was withheld, superseded or never published is not a previous review. A report that the current review report contract refuses, such as one stored with requirement sources before the spec moved into the PR description, is not a previous review either.
_Avoid_: Last review, old review

**Earlier finding**:
A finding of the previous review. The new review gives it a follow-up and never reports it again as a new finding.
_Avoid_: Old finding, prior finding

**Follow-up**:
The new review's state for one earlier finding: `resolved` when the change fixed it, `open` when it is still there or only partly fixed, or `withdrawn` when the reviewer now finds it wrong or no longer relevant. An open earlier finding stays a finding of the new review and counts for its verdict.

**Merge confidence**:
The review report's `confidence` score, from 1 to 5: how safe it is to merge the PR as it is. 5 is safe to merge and 1 is do not merge. A PASS has 3 to 5. A FAIL or an INCOMPLETE has 1 or 2. It is not the reviewer's certainty about its own verdict.
_Avoid_: Confidence (alone)

**INCOMPLETE**:
Has two meanings. As a report's verdict, the review ran but could not read what it needed: the task completes with that report. As the `review-incomplete` marker, the execution budget ran out before any report: the task fails.

**Review depth**:
How far the reviewer agent takes one review. `trivial` is a small documentation-only change that the agent reads itself. `full` sends the change to the explorer, standards and spec subagents. Code refuses a trivial depth that the change does not allow.

**Report correction**:
A message the reviewer's code sends back to the review session when the agent's report fails a check. The agent fixes its own report. Code never rewrites it. A contract failure in the fields code made gets no correction: the attempt fails at once.
_Avoid_: Retry (that word names a new attempt)

**Walkthrough**:
The explainer agent's account of a change for people, from the explain task, in the shape of a PR body: Markdown with a visual summary and the merge danger, with the CI evidence that the hub adds. It sees the diff but not the findings, and judges nothing. The hub's publisher keeps one walkthrough comment for each PR, and updates that comment for each new head.

**Merge danger**:
The part of a walkthrough that describes what merging could do: the door (one-way when the change is hard to walk back, two-way when a revert undoes it) and the blast radius. It describes and gives no verdict. Merge confidence is the reviewer's.

**Superseded review task**:
A review or explain task whose subject version is no longer the current one, such as a head that is no longer the PR's head. The hub marks it with the newer version (`supersededBy`) and cancels it unless it already completed. Its result is never published as the current review or walkthrough.
_Avoid_: Stale task

**Review retry**:
A new task for a head whose last task of the same kind failed. Closing and reopening the PR asks for one. It retries only the kind that failed. Nothing retries a failed task on its own. Only a PR whose author has write access gets one. To run a task of a head again for any other reason, use a task command.
_Avoid_: Rerun

**Task command**:
A PR comment from a person with write access that asks for one task of the PR's current head: `/review` for a review task, `/explain` for an explain task. The whole comment, trimmed and in any case, must be the command. The hub reacts to it and admits a manual task. While a task of that kind and head is still open, or when the PR is closed, the hub admits nothing and replies with the reason. A comment from a person without write access starts nothing.
_Avoid_: Re-review, rerun

**Manual task**:
A task that a task command admitted. Its trigger is `manual`, so it never shares a request id with the automatic task of that head. A manual review is published as another GitHub review. A manual review of a PR without a spec is also the confirmation of a review without a spec. A manual explain updates the PR's walkthrough comment. A new head never repeats it on its own: the PR author's write access decides whether the new head gets automatic tasks.
_Avoid_: Re-review (it can be the first review of a PR from an author without write access)

**Write access**:
A person's permission on the repository, as the repository permission API returns it: `admin` or `write`. The `maintain` role shows as `write`. `triage`, `read` and `none` are not write access, and a bot that the API does not know has `none`. `author_association` never decides it. The hub admits automatic tasks only for a PR whose author has write access, and runs a task command only from a person with write access.

## Hub

**Hub**:
The Convex deployment in `apps/hub`. It admits events from event sources as tasks, supersedes tasks of older heads, keeps Board and the agent registry, checks agent access, gives repository access grants and publishes accepted results back to the source. It holds the GitHub App credentials as environment variables.
_Avoid_: Bridge (the Vercel project it replaced), backend, server

**Hub operator**:
A person with access to the hub's Convex deployment, through the dashboard or a deploy key. Only a hub operator deploys the hub (by hand, or by a push to `master`, which runs the `Deploy hub` workflow), sets its environment variables and makes, lists or revokes machine keys.

**Admission**:
The hub turning a genuine, eligible event into tasks, such as a pull request event into a review task and an explain task. A pull request event is eligible only when the PR author has write access. Its review task also needs a spec. A task command is eligible only from a person with write access. Each kind is admitted on its own and succeeds only when Board has that kind's task. A failed admission is reported to the sender, which can redeliver the event. Nothing is queued anywhere else.
_Avoid_: Enqueue

**Repository access grant**:
A short-lived, read-only token for the repository of the task an agent holds under a valid lease, such as a GitHub App installation token. The hub gives it to the agent only. It stays in the agent's memory and never goes into Board, the model's context, reports, logs or files.
_Avoid_: Source credential

**Publisher**:
The hub's code that delivers an accepted result to the task's event source: the review from a review task and the walkthrough comment from an explain task. It starts as soon as the task completes. Each kind is published on its own.

**Publication status**:
The delivery state of an accepted result: `pending`, `published`, `withheld` (the result gives no right to publish, cannot be read, or no longer matches the source, for example because the PR head moved) or `failed` (needs the operator). The hub records it on the task. It is separate from task completion and from the verdict.

**Delivery attempt**:
One try to publish one accepted result back to the task's event source, such as a review on the GitHub PR. The hub writes its lock row before it publishes, so two runs never deliver the same attempt. When the source does not answer, the next delivery attempt follows after 30 seconds, 2, 10 and 30 minutes. A publication gets at most five, then it is `failed`. It is not an Attempt: it publishes a result and never runs the task again.
_Avoid_: Republish

**Delivery guard**:
A check the hub schedules 2 minutes after each delivery attempt's planned start. When that delivery attempt never ended, for example because its action crashed, the guard closes it as `unavailable` and schedules the next one.

**Publication marker**:
A hidden identity in what the hub publishes to the event source. A review carries the task, attempt and report digest, so the publisher finds a review it already posted instead of posting it again. The walkthrough comment carries the repository and PR, so the publisher finds and updates its own comment.

## Agent access

**Agent access**:
The check every hub function an agent calls runs first. It finds the agent by its machine key, refuses a missing, unknown or revoked key, and allows only task work whose kind fits the key's role: `reviewer` for `review`, `explainer` for `explain`.

**Machine key**:
A secret (`agm_…`) that lets one agent role on one named machine call the hub. A hub operator makes it in the Convex dashboard. The hub shows it once and keeps only its hash. A machine that runs the reviewer and the explainer has two machine keys. Revoking one stops only that agent.
_Avoid_: Agent key, session token, API key

**Machine key file**:
Where a machine keeps one role's machine key: `<state dir>/<role>/machine-key`, mode 0400, written by `pnpm factory machine-key <role>`. Only that role's container mounts it, as `/run/secrets/<role>_machine_key`. A machine runs only the agents that have one.

**Agent registry**:
The hub's table of machine keys: machine name, role, the key's hash, status and when it was made and last seen. Only hub code writes it.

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
The agent's work stops by itself on a failure it cannot fix, such as a refused or revoked machine key. The agent becomes `blocked` with the reason, and a resume starts it again.

**Rehearsal**:
A test that runs real parts together against local doubles, such as the real hub functions in an in-memory Convex runtime with the real reviewer and explainer, scripted Eve sessions and a GitHub double (`packages/rehearsal`). It proves the parts agree. It does not prove hosted behavior.
