🏛️ **Architect**
[paseo-architect:plan]

<!--
The architect's plan comment. Keep every section, in this order. Write "None." for an empty
section rather than deleting it. The rules for writing each section are in
the Architect's role prompt; this file fixes only the shape. Delete these comments.

On a revision: the line after [paseo-architect:plan] is "Changes since revision N: ..." (one
sentence). Mark changed items "(changed)" and new items "(new)" after their ID; list each
retired ID once more as "(retired)" with the reason in a few words. Never renumber. A retired
subtask is one line under Subtasks, never an ST heading.
-->

## Goal

<!-- With an approved product spec: a link to its revision, without restating it. Without one: the
requested behavior, restated precisely, then the non-goals. Then one provenance line: spec
reference and updated_at, the spec's commit when supplied, the inspected commit, and the
triggering comment ID. -->

## Behavior

<!-- With a spec: only details the spec leaves open that the build must settle, or "As in the
spec." Without one: what the user sees, meaning the main flow, edge cases and error states. -->

## Design

<!-- Affected packages and files; data, schema, API and contract changes, each binding contract
stated once; the authoritative layer for each business rule; what is left to the worker. -->

### Decisions

<!-- One row per consequential decision. Trivial choices get no row. -->

| ID  | Decision | Options considered | Decisive evidence | Tradeoff | Reversibility | Revisit when |
| --- | -------- | ------------------ | ----------------- | -------- | ------------- | ------------ |

### Where each rule is enforced

<!-- One row per spec rule R-n and per binding contract. "Checked by" names the test, lint,
structural check or review step that proves the row, existing or proposed. -->

| Rule | Enforced in | Mirrored in | Checked by |
| ---- | ----------- | ----------- | ---------- |

## Subtasks

### ST-1: <title>

- Kind: <!-- build, spike or integration -->
- Scope: <!-- outcome, bounded scope and non-goals -->
- Acceptance criteria: <!-- The spec's AC-n this subtask delivers or contributes to. Delete the line when there is no spec. -->
- Steps:
- Depends on: <!-- First sentence: only the predecessor IDs (ST-n, or #N ST-n for another issue), or "None." when there is no predecessor, or "Not ready." when it waits for a spike or an open question. Then the contracts they provide. -->
- Tests: <!-- mark protected tests the worker may not weaken, skip or delete -->
- Done when: <!-- observable result, checks with expected outcome, evidence to return -->

## Implementation steps

<!-- Numbered and grouped by subtask. Each step is small enough to verify. -->

## Test plan

<!-- The focused tests to add or change, and what each one proves. Checks run now versus checks
planned for workers. -->

## Risks, migrations and rollout

<!-- The transition plan, each one-way door with its rollback or roll-forward, and the remaining
risks. -->

## Suggestions

<!-- Important work noticed outside this feature. Then debt this plan knowingly adds, with the
trigger to pay it. Then one draft decision entry per D-n (situation, rejected option, chosen
option, decisive tradeoff, boundary) for the Documenter after {{owner}} approves. -->

## Open questions for {{owner}}

<!-- Numbered, blocking ones first. Each starts with "Blocking:" or "Nonblocking:", then the
question and why it matters. Its first sub-bullet is "Changes:" with each ST-n that the answer
changes (full IDs, commas, no ranges), or "Changes: none.". When the answer can change a binding
contract or a one-way door, the list starts with "shared contract (C-n)". Then the options
lettered A, B, C with the default you will use if {{owner}} accepts the defaults, or "no safe default
established" for a blocking question. Each subtask that a blocking question names is not ready.
Write "None." when there is no question. -->

1. Blocking: <question and why it matters>
   - Changes: ST-2.
   - A: <option> (recommended, or "no safe default established")
   - B: <option>

<!-- paseo-architect:v1 revision=R blocked=B commit=SHA -->
