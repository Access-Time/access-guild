---
status: accepted
---

# Admit automatic tasks only for authors with write access

The hub admits the automatic review and explain tasks of a PR head only when the PR author has write access, as the repository permission API returns it (`admin` or `write`). Other PRs get no automatic tasks, and a person with write access starts each task with a task command (`/review` or `/explain`) on the current head. An open PR from anyone would otherwise spend model tokens and machine time and send text from an unknown author to the agents.

The gate checks the PR author, not the pusher, because the author wrote the PR text and most of the code. A new head of such a PR needs a new command, because a push can change the code and text the agents read. We rejected `author_association`, which does not show the permission level, a maintainer approval as a trigger, an allow-list for bots such as Dependabot and Renovate, and a gate on the event sender.
