# Agent instructions

Read the Book before changing the engine. Use the installed project’s own Book and instructions for project policy.

Every design decision must follow the [restart principle](FLOW.md#design-principle-restart-at-any-point): a run can stop at any point, for any length of time, and the next run recovers without corrupt state. Keep runs stateless and deterministic. YADA also follows the [state machine principle](FLOW.md#design-principle-a-state-machine-not-an-event-processor): each pass reads the current state and acts on it. A decision does not read GitHub timeline events to find a past state.

Test every piece deterministically. Decisions live in pure transitions, and their tests give exact inputs (facts, time) and compare exact outputs (state, actions). Read the clock, randomness, and the environment only in the shell, and pass them in as inputs. Test the adapters against small fakes at their edge. Cover each edge case as it becomes relevant. Every edge case found in a live run gets a deterministic test before its fix.
End-to-end checks run against the real Paseo and GitHub on the development board. Do not build a simulated GitHub or Paseo.

Use an isolated Git worktree for changes. Keep any checkout that runs the timer read-only.

Work test-first, and keep every commit on main green. Commit new tests before their implementation, marked `{ todo: "..." }`, so `npm test` reports `fail 0` while they still fail. The implementation commit removes the markers. Before every commit, check that `npm test` reports `fail 0`, not only that it printed a summary. A change of Book prose only runs the prose checks of the code rules instead.
