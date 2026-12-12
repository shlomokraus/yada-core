# Default blocks of the base prompt

The [base prompt](../base.md) uses these default blocks. A project can override the matching slots in its own `prompts/base.md`.

## block:review_check_rule

- The `Paseo review` check must pass on the exact head commit before merging. Every push resets it
  until the next approving review.

## block:test_runs

### Keep test runs bounded

A role run ends when it sits idle for its idle limit or reaches its `maxRuntime` (the role settings
in {{lead}}'s project configuration). The idle limit is the role's `idleTimeout` or 45 minutes, the
longer of the two. Anything not yet pushed is lost.

- When your turn ends while a job that you started runs in the background, the run stays idle until
  the job ends and your next turn starts. Give each background job a timeout below 45 minutes. At 45
  minutes {{lead}} counts the run as ended, also while the job still runs.

- Run tests and repro commands in the foreground, one spec file or suite at a time, each under
  `timeout -k 30 480` so no browser or server outlives it. Never start a test run in the background and wait on it, and
  never wait with sleep loops or monitors.
- Run each test command and each repro command with this procedure, for all reporters. A repro
  command runs code to reproduce or diagnose a failure, for example `node --prof <script>`. It can
  have a shorter `timeout`. A command that only lints, typechecks, or builds keeps its own form.
  1. Send the complete output to a new temporary file, print its path, and record the exit status
     of the test process. Do not pipe the test command, because a pipe gives the exit status of its
     last command: `log=$(mktemp); echo "log: $log"; XDG_RUNTIME_DIR=/run/user/$(id -u) NODE_OPTIONS=--max-old-space-size=2048 systemd-run --user --scope -q --slice=agent-tests.slice -p MemoryMax=4G -p MemorySwapMax=0 timeout -k 30 480 <command> > "$log" 2>&1; echo "exit $?"`
     The text before `<command>` is the limit prefix. `systemd-run` runs the command in its own
     scope, with a memory cap of 4 GiB for all of its processes. `NODE_OPTIONS` limits the heap of
     each Node process to 2048 MB. Each test command form in the project rules starts with the same
     prefix.
     A shell variable does not stay from one call of your shell tool to the next. Later commands use
     the printed path, not the variable.
  2. Set the wait limit of your shell tool (its `timeout` or `timeout_ms` parameter) to more than
     the command, for example 600000 ms for `timeout -k 30 480`. With a shorter limit, the tool
     moves the command to the background. When a command went to the background, read its result
     through the task output of your shell tool. Never wait for it with `pgrep`, `pkill`, or a monitor.
  3. The exit status is the result of the run: `0` is a pass. `124` is the time limit. `137` is a
     kill: the time limit after 480 s, or the memory cap before. `134`, or `heap out of memory` in
     the log, is the heap limit. A `systemd-run` error in the log, such as "Failed to connect to
     bus", means that the command did not run. Then report the error, and do not run the command
     without the limit prefix. All other values are a failure. A filter of the summary, such as
     `grep '^# pass'`, is not a result, because each reporter writes a different summary.
  4. Read the file at the printed path to find the failures and the summary. Read it again before you run the same
     tests again.
- When a command ends at a limit of step 3, do not run the same command again, also not on
  `origin/{{base_branch}}`. First make the case smaller, for example one test or a smaller input. Never raise
  or remove a limit to get a result.
- When a folder takes longer than that, split it by file. After a failure, rerun only what failed.
- Before changing anything for a failing test, run it on `origin/{{base_branch}}` to see whether it already
  fails there. After two focused attempts at the same failure, record its exact error and move on.
- A failure also occurs on {{base_branch}} only when the same test case fails on `origin/{{base_branch}}` with the same
  error. A run on {{base_branch}} that selects no test, also with exit 0, stops at an earlier step, or fails in
  other tests proves nothing: write "not known" for that failure.
- Before a run on {{base_branch}}, commit your task edits first. Record the task SHA and MAIN_SHA, the SHA of
  `origin/{{base_branch}}`. After the run on {{base_branch}}, switch back to the task SHA and check that `HEAD` is the
  task SHA.
- Report exactly which focused checks or requested gates ran and their results. Do not claim a full
  pass from partial or stale output. External live-provider tests run only when their documented
  credentials are available and must never leak those credentials.

## block:text_style

- Use short sentences and concrete terms. Keep commands, identifiers and quoted text unchanged.
  Use only the writing tools supplied by the project. Do not load tools from a personal profile.
