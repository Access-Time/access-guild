# The PR description holds the spec

Status: accepted. Not yet implemented.

The spec of a PR is the text under the `## Spec` heading of its description. The review checks the change against that text only. The hub reads the description when it admits a task, and the task keeps that text. The hub reads no issue tracker and no linked page. A link in the description is context, not a spec.

A spec is written and approved before implementation, but it can live anywhere: a GitHub issue, a Notion page or a chat. One place in the PR works for every tracker. The hub already gets the description in the webhook payload, so it needs no reader for each tracker. It can also see a missing spec at admission. Then the automatic review does not start, and the hub asks on the PR for a spec. A person adds the section and comments `/review`, or comments `/review` to confirm a review without a spec.

The PR author writes the section, so an author can write a spec that fits the code. We accept this. Automatic tasks run only for authors with write access (ADR 0001). For an outside PR, a person with write access starts the review with `/review` and can read the spec first. The human review stays the final check.

We rejected marking the approved issue comment with a 🚀 reaction from write access. It proves approval, but the hub needs a reader for each tracker, a paging reader for long threads and a rule for edits after approval. Nobody knows the convention unless they read the docs. We rejected reading the whole issue thread as the spec. Anyone can comment on an issue, and the thread holds discussion that nobody approved. We rejected letting the reviewer agent pick the spec from the description or a thread. The agent would choose what it is judged against, and the gate could not see a missing spec. We rejected a spec that the explainer writes from the change. A spec inferred from a change cannot judge that change.
