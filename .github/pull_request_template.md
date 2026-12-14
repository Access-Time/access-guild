## Problem and change

<!-- Describe the problem and the resulting behavior. -->

## Spec

<!-- Paste the approved spec here. A short text is enough for a small change. The review checks the change against this section only. Without it, the automatic review does not run. See CONTRIBUTING.md#the-spec-section. -->

## Issue and approval

- Issue:
- Maintainer approval comment:

<!-- An approved issue is required before implementation. Only straightforward corrections, such as typos or broken documentation links, can proceed without one. For these, mark the fields N/A and explain the correction. Behavior changes always need an approved issue. -->

## Validation

<!-- List the checks you ran and their results: `pnpm validate`, and any acceptance runs the change needs (see CONTRIBUTING.md#test-your-change). Explain skipped or failing checks, such as hosted runs you could not do. -->

## Human review

Human review: pending

<!-- The human contributor replaces "pending" with "complete" after reviewing the full diff and verifying the validation results. Coding agents must leave this marker pending. See CONTRIBUTING.md#coding-agents. -->

## Review checklist

- [ ] A maintainer approved the linked issue before implementation, or this PR contains only a straightforward correction as explained above.
- [ ] The change follows CODING_STANDARDS.md and uses the terms in GLOSSARY.md.
- [ ] New or changed logic has direct tests, including a regression test for a bug fix.
- [ ] The change needs no acceptance run, or the runs it needs are reported above.
- [ ] No credentials, keys, tokens, `.env` values or `.state/` contents are in the diff, logs or evidence.
- [ ] Documentation and agent guidance reflect any behavior changes.
- [ ] The diff contains only changes needed for this task.

<!-- Mark items N/A with a reason when they do not apply, such as tests for a documentation-only change. -->
