🏛️ **Architect**
[paseo-architect:plan]

## Goal

Spec revision 1, the dry run of a `--dispatch` pass (templates/spec-example.md). Provenance: spec revision 1, updated_at 2026-10-20T08:00:00Z, spec commit 1234abc, inspected commit 1234abc, triggering comment 1.

## Behavior

As in the spec.

## Design

The dry run is a write mode of the existing runners, `plan`, and an allowlist around each adapter. Affected files: src/cli.ts, src/dry-run.ts, the runners of each stage, and the Paseo adapter in src/paseo.ts.
At each write, a runner in plan mode gives its machine a Planned input instead of the write. The pure machine decides what follows, as for a real answer.
`reportDryRun` in src/dry-run.ts builds the output from the stages' final states alone.

### Decisions

| ID  | Decision | Options considered | Decisive evidence | Tradeoff | Reversibility | Revisit when |
| --- | -------- | ------------------ | ----------------- | -------- | ------------- | ------------ |
| D-1 | Planned inputs in the existing machines | A separate dry-run machine | The machines already decide each write | Each machine accepts one more input | Reversible | A machine needs an answer that only a write gets |

### Where each rule is enforced

| Rule | Enforced in | Mirrored in | Checked by |
| ---- | ----------- | ----------- | ---------- |
| R-1 | The runners' plan mode | `readOnlyGitHub`, the Paseo adapter's `readOnly` option, `blockedDecisions` | test/dry-run.test.ts |
| R-2 | The machines' Planned inputs | `reportDryRun` | test/dry-run.test.ts |
| R-3 | src/cli.ts | None | test/cli.test.ts |
| R-4 | `readOnlyGitHub`, the Paseo adapter's `readOnly` option, `blockedDecisions` | None | test/dry-run.test.ts |

## Subtasks

### ST-1: Plan mode in the runners

- Kind: build
- Scope: `--dispatch --dry-run` runs each runner in plan mode and prints the positions and the planned effects. Non-goals: the adapter guards.
- Acceptance criteria: AC-1, AC-2, AC-3, AC-5
- Steps: add the write mode `plan` to each runner, the Planned inputs to the machines, and `reportDryRun`.
- Depends on: None.
- Tests: the dry run's report, and a real pass over the same fakes right after it (protected).
- Done when: `npm test` reports `fail 0`, and the dry-run test shows the same writes as the real pass.

### ST-2: Guards on the adapters

- Kind: build
- Scope: block every write request of a dry run at its adapter. Non-goals: a new write mode.
- Acceptance criteria: AC-4
- Steps: wrap the GitHub fetch, the Paseo adapter, and the Decisions API fetch in an allowlist.
- Depends on: ST-1. It gives the dry run's command line.
- Tests: a blocked request of each adapter.
- Done when: `npm test` reports `fail 0`, and a blocked write ends the run with exit status 1.

## Implementation steps

1. ST-1: plan mode in src/cli.ts and the runners, and `reportDryRun` in src/dry-run.ts.
2. ST-2: `readOnlyGitHub`, `blockedDecisions`, and the Paseo adapter's `readOnly` option.

## Test plan

test/dry-run.test.ts compares a dry run's reads and planned effects with a real pass's reads and writes over the same fakes. test/cli.test.ts checks the usage error.

## Risks, migrations and rollout

None.

## Suggestions

None.

## Open questions for Maintainer

None.

<!-- paseo-architect:v1 revision=1 blocked=false commit=1234abc -->
