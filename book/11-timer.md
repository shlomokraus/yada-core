# 11. The timer

The timer runs a dispatch pass about every 60 seconds for each project in the [host file](#the-host-file). It does not discover projects by scanning the checkout.
A Node.js process, the **loop**, starts one **round** after another. Each round fast-forwards the checkout to `origin/main` before its passes. In the optional [managed release](16-managed-release.md) mode, a round only checks the installed commit and does not fetch code. In a [local run](#a-local-run), a round runs the checkout's own commit and can run other projects.
It classifies every pass by its [exit status](6-dispatch.md#the-command), writes a record of each pass to the day's log, and reports a lasting failure of a project in one GitHub issue, without repeating it. A round without a log line for 5 minutes gives a [stall alert](#the-stall-alert) to the owner.
Each project's streak comes from its newest record in the log. The incident issue shows what YADA posted. The only state file, the [incident file](#the-incident-file), saves incident reads.
The Tracker itself is unchanged: a timer pass is the same command, with the same output, writes, and exit status, as a manual pass.

[src/timer.ts](../src/timer.ts), [src/incident.ts](../src/incident.ts), and [src/timer-loop.ts](../src/timer-loop.ts) hold the pure rules.
[src/timer-runner.ts](../src/timer-runner.ts) and [src/timer-loop-runner.ts](../src/timer-loop-runner.ts) are the shells.
[src/timer-loop-cli.ts](../src/timer-loop-cli.ts) is the loop's entry point, and [src/timer-cli.ts](../src/timer-cli.ts) is a round's.
[src/timer-control.ts](../src/timer-control.ts), [src/timer-control-runner.ts](../src/timer-control-runner.ts), and [src/timer-control-cli.ts](../src/timer-control-cli.ts) are the rules, the shell, and the entry point of the [status and stop commands](#status-and-stop).

## The loop

`node src/timer-loop-cli.ts` (`npm run timer`) in the canonical checkout is the loop. It takes no arguments; with any it prints `Usage: node src/timer-loop-cli.ts` to stderr and exits with status 1.

1. It takes the loop lock `.yada/locks/timer.loop.lock` with the [project lock's](3-current-state.md#project-lock) mechanism. When another loop holds it, the loop logs `Another loop runs.` and exits with status 0, so starting a second loop is harmless.
2. It logs `Loop started: pid <pid>.` and starts round 1 at once.
3. Each round is `node src/timer-cli.ts` in the checkout, with the loop's environment, in its own process group. Its stdout and stderr are appended straight to the day's log file, so its lines reach the log even when the loop stops.
4. The next round starts 60 seconds after the previous round started, or as soon as it ended when it took longer. Two rounds never overlap: the loop waits for each round, and the round lock also prevents it.
5. A round that ended by itself with exit status 20 had a healthy pass that wrote. Then the next round is a **chained round**, `node src/timer-cli.ts chain`, and starts at once. A round that is not chained is a **full round**. See [The chain](#the-chain).
6. At the round limit, 20 minutes, the loop sends SIGTERM to the round's whole process group, and SIGKILL 10 seconds later. Each pass runs in its own process group under its own [pass limit](#settings), 10 minutes, which ends before the round limit.
7. While a round runs, the loop reads the time of the last write to the round's log file every 30 seconds. When the round wrote no log line during the silence limit, 5 minutes, the loop sends the [stall alert](#the-stall-alert) to the owner, one time for each round.
8. After each round it deletes the log files older than 14 days.

Nothing that a round does ends the loop. A round that fails, crashes, or cannot start is logged, and the next round starts on time. An error in the loop itself, also an uncaught one, is logged as `Loop error: <message>`, and the loop goes on.
The loop ignores SIGHUP, so a closed terminal does not stop it. SIGTERM or SIGINT stops it: it logs `Loop stopped by <signal>.`, and when a round runs, `Round <n> keeps running to its end.` That round finishes in its own process group, and its records reach the log.

The loop's own code is the code it started with. Each round runs the newest `main`, but a change to the loop's files ([src/timer-loop-cli.ts](../src/timer-loop-cli.ts), [src/timer-loop-runner.ts](../src/timer-loop-runner.ts), [src/timer-loop.ts](../src/timer-loop.ts), or [src/lock.ts](../src/lock.ts)) reaches it only through a restart. After a round that sees such a change, the loop logs `The loop's code changed. Restart the loop to run the new code.` once. The chain is in the loop's files, so a loop restart activates a change of the chain rule. A loop without the chain logs `exit status 20` and starts the next round by the interval.

On this host, the operator starts the loop in the canonical checkout:

```sh
cd /srv/engine
npm run timer
```

The loop runs in the foreground of that shell. To keep it running after the terminal closes, detach it with the shell's usual means, for example `nohup npm run timer > /dev/null 2>&1 &` or a `tmux` session. The loop writes its lines to its log, not to the terminal.
`npm run timer:status` in the same checkout shows whether the loop runs and its last log line. `npm run timer:stop` stops it. The day's log is `.yada/logs/timer-<UTC date>.log` in that checkout.
Nothing supervises the loop. No service restarts it after it exits, and nothing starts it after a host boot. Start it again by hand after a stop, a crash, a reboot, or a change to its own code.

### The chain

A pass gives each issue at most one write (see [chapter 22](22-flow.md)). The chain lets the next write of a hand-off come without the wait of an interval.

`nextRound(end, chain, startedAtMs, endedAtMs, intervalMs)` in [src/timer-loop.ts](../src/timer-loop.ts) gives the wait before the next round and the new chain count. The loop keeps the count in memory, and a loop start sets it to 0.

| End of the round | Next round | Count |
| --- | --- | --- |
| Exit status 20 by itself, and the count is under 10 | A chained round, at once | The count plus 1 |
| Exit status 20 with a count of 10, any other exit status, a signal, the round limit, a start error, or a round that threw | A full round, by the interval of step 4 | 0 |

So at most 10 chained rounds come in a row. A failed or busy pass and a skipped round give no exit status 20. A pass that starts an agent in Paseo without a GitHub write also gives none. A chain thus ends after the pass that starts the next agent.

### Status and stop

`npm run timer:status` and `npm run timer:stop` run `node src/timer-control-cli.ts status` and `stop` in the checkout's root, and act on that checkout's loop. Neither takes arguments; with any, they print `Usage: npm run timer:status` or `Usage: npm run timer:stop` to stderr and exit with status 1 without a read or a signal. npm prints its own `> yada@0.0.0 …` header lines before the output, and `npm run --silent` leaves them out. It passes the exit status on.

Both commands find the loop through its lock, not through a match of command lines, so a shell or another process whose command line contains `src/timer-loop-cli.ts` is never the loop:

1. They `stat` `.yada/locks/timer.loop.lock`. Without the file no loop runs.
2. They look through `/proc/<pid>/fd/` of every process for a descriptor on that file's device and inode, and skip a process whose entries they may not read or that has gone. For each match they read that descriptor's `fdinfo`, `cmdline`, `cwd`, and `stat`.
3. The kernel lists a `flock` lock in `fdinfo` only for a descriptor of the open file description that holds it. `/proc/locks` would name the short-lived `flock` helper instead, which has already exited.
4. The **loop** is a process whose descriptor holds the lock (a `lock:` line with `FLOCK`), with exactly two arguments, the second of which resolves from its working directory to `<checkout>/src/timer-loop-cli.ts`. The loop's handle is closed on exec, so a round or a pass never holds it.
5. No locked descriptor means that no loop runs. Exactly one loop is the loop; the `flock` helper next to it, which holds the descriptor for a moment while the lock is taken, is ignored. Locked descriptors without a loop, more than one loop, or a failed read mean that the command cannot tell.

`timer:status` never signals and never takes the lock, so a loop that starts at the same moment is not turned away. It prints to stdout:

```text
Loop running: pid <pid>.
Last log line: <the last non-empty line of the newest .yada/logs/timer-<date>.log, verbatim>
```

or `No loop runs.` with the same second line, and `Last log line: none.` without a log file or a non-empty line. It reads the log from its end. Its exit status is 0 when the loop runs and 3 when none runs. When it cannot tell, it prints `Cannot tell whether a loop runs: <reason>` to stderr and exits with status 1. When the log cannot be read, it prints `Cannot read the log directory <path>: <error>` or `Cannot read the log <path>: <error>` to stderr instead of the second line and keeps its exit status.

`timer:stop` keeps no state, so a repeated stop is harmless:

1. It finds the loop as above. With none it prints `No loop runs.` and exits with status 0. When it cannot tell, it prints `Cannot tell whether a loop runs: <reason>` to stderr and exits with status 1. Neither signals.
2. Right before the signal it reads that one pid again: the same start time (field 22 of `stat`), still the loop, and still holding the lock. Otherwise it starts again at step 1, at most 3 times, and then cannot tell, so a reused pid is never hit.
3. It sends SIGTERM to that pid alone, never to a process group, so a running round, in its own group, gets no signal and finishes as described above. ESRCH means that the loop ended first: `No loop runs.`, exit status 0.
4. It checks the pid every 100 ms. The loop has ended when `/proc/<pid>` is gone, its start time differs, or its state is `Z` or `X`. Then it prints `Loop stopped: pid <pid>.` and exits with status 0.
5. When the loop has not ended 30 seconds after the signal, it prints `The loop (pid <pid>) did not end within 30 s.` to stderr and exits with status 1. It never sends SIGKILL.

A few microseconds remain between the recheck and the signal, because Node.js has no pidfd interface.

The steps above read Linux `/proc`. On macOS, which has no `/proc`, `darwinTable` in [src/timer-control-runner.ts](../src/timer-control-runner.ts) reads the same facts with other tools. It uses the C locale. [src/timer-control-cli.ts](../src/timer-control-cli.ts) selects the table by the platform. The rules of [src/timer-control.ts](../src/timer-control.ts) are the same on both.

1. `lsof -t -- <lock file>` lists the processes with a descriptor on the lock file.
2. For each process, `ps -ww -o lstart=,stat=,command= -p <pid>` gives its start time (to the second), its state, and its command line. The state is the first letter of `stat`. `lsof -a -p <pid> -d cwd -Fn` gives its working directory. The scan skips a process that ends between the reads. The arguments are the command line split at spaces, so a process with a space in an argument is never the loop.
3. On macOS, `lsof` shows no `flock` lock. Thus `perl` opens the lock file for reading and asks `F_GETLK` whether a write lock would conflict. macOS reports a `flock(2)` lock there too. This probe takes no lock. While it finds the lock held, each process with a descriptor counts as locked. A second loop opens the file for a moment before it exits with `Another loop runs.` A status or a stop at that moment can then be unable to tell.
4. The recheck and the polls of the stop use the same reads. The loop has ended when `ps` no longer shows the pid, its start time differs, or its state is `Z`.

### The log

The log is `.yada/logs/timer-<UTC date>.log` in the checkout, one file per UTC day, ignored by git. The loop creates the directory with mode `0700` and the files with `0600`.
The loop's lines are `yada-timer-loop: <UTC ISO time> <text>`:

| Text | When |
| --- | --- |
| `Loop started: pid <pid>.` | The loop took the loop lock |
| `Another loop runs.` | Another loop holds the loop lock |
| `Round <n> started.` | Before each full round |
| `Round <n> started after a write (<k> of 10).` | Before each chained round. `<k>` is the chain count |
| `Round <n> ended: exit status <status> after <seconds> s.` | The round ended by itself. Status 20 means that a healthy pass wrote |
| `Round <n> ended by signal <signal> after <seconds> s.` | A signal from outside ended the round |
| `Round <n> stopped at the round limit (1200 s) after <seconds> s.` | The round limit stopped it |
| `Round <n> could not start: <error>` | The round's process or its log file could not be opened |
| `Round <n> wrote no log line for <seconds> s, since <time>. The owner gets an alert.` | The round wrote no log line during the silence limit. The [stall alert](#the-stall-alert) follows |
| `Stall alert of round <n> could not start: <error>`, `Stall alert of round <n> stopped at its limit (60 s).` | The alert command could not start, or its limit stopped it |
| `Cannot delete <path>: <error>` | An expired log file could not be deleted |
| `The loop's code changed. Restart the loop to run the new code.` | Once, after the first round that sees a change |
| `Loop error in round <n>: <message>`, `Loop error: <message>` | Anything unexpected in the loop |
| `Loop stopped by <signal>.`, `Round <n> keeps running to its end.` | SIGTERM or SIGINT |
| `Loop ignored SIGHUP.` | SIGHUP |

Between a round's start and end lines are the round's own lines: the [pass blocks](#records-and-the-log) and lines that start with `yada-timer: `.
The [audit folder](23-auditor.md#the-files) reads the log files of an issue's days for its `passes.txt`.
When a loop line cannot be written to the file, the loop prints `yada-timer-loop: Cannot write the log: <error>` to stderr and goes on.

## A round

`node src/timer-cli.ts`, which the loop starts, is the **round controller**. `node src/timer-cli.ts chain` is the controller of a chained round. The round process takes `round` or `round chain`. `node src/timer-cli.ts alert <round> <since> <silent ms>` is the [stall alert](#the-stall-alert). Any other arguments print `Usage: node src/timer-cli.ts [round] [chain] | alert <round> <since> <silent ms>` to stderr, and the process exits with status 1.

1. It takes the round lock `.yada/locks/timer.round.lock` with the [project lock's](3-current-state.md#project-lock) mechanism. A project name cannot contain a dot, so no project shares it. When the previous round still holds it, the process prints `yada-timer: The previous round still runs.` and exits with status 0 without a record.
2. With `YADA_MANAGED_RELEASE=1`, it checks that `HEAD` is a full commit, the branch is `main`, and no tracked file changed. It does not fetch or merge. The operator installs a reviewed commit in the release checkout and restarts the loop ([chapter 16](16-managed-release.md)).
3. Else, with `YADA_TIMER_NO_UPDATE=1`, it only checks that `HEAD` is a full commit (`localRound` in [src/timer-runner.ts](../src/timer-runner.ts)). It does not check the branch or the tracked files, and it does not fetch, merge, or compare with `origin/main` ([a local run](#a-local-run)).
4. Else it checks the branch and tracked files, fetches `origin`, fast-forwards to `origin/main`, and checks that `HEAD` equals `origin/main`. `roundMode` in [src/timer.ts](../src/timer.ts) gives the mode of steps 2 to 4. Only the value `1` sets a mode.
5. A failed check or update is a **skipped round**. No pass runs. Every listed project receives a failed record with a `Managed release failed:`, `Local run failed:`, or `Code update failed:` reason. The incidents follow. The names come from `YADA_TIMER_PROJECTS`, or from the host file.
6. After a successful check or update, it starts `node src/timer-cli.ts round`, the **round process**, and keeps the round lock until it ends. For a chained round it starts `node src/timer-cli.ts round chain`. The round process is new, so every pass and its rules run the installed commit.
7. It exits with the exit status of the round process. A skipped round and a busy round lock exit with status 0.

Before step 1, both the round controller and the round process read `YADA_TIMER_PROJECTS` and the [host file](#the-host-file). When they give no valid list, each logs `yada-timer: Cannot run the round: <reason>` and exits with status 1, without the round lock, a pass, or a record.

The round process does these steps:

1. It reads the previous and current day's [log](#records-and-the-log), and takes the previous records from it.
2. It lists the names in `YADA_TIMER_PROJECTS` when the variable has a value, or else the names in `timer.projects` of the host file, in name order. It does not read project directories or configurations for this choice. A missing directory still gets a failed pass.
3. In a chained round, it keeps only the projects that `passesInChain(previous, newest, now, intervalMs)` in [src/timer.ts](../src/timer.ts) names:
   - The project's newest record in the record window is `healthy` with `wrote: true`.
   - The project has no pass block in the log, or its newest block started 60 seconds or more before the round's time.

   Another project gets no pass, no block, and no record in this round.
4. It applies the [budget gate](#the-budget-gate) to each project. A held project gets no pass, no block, and no record in this round.
5. It runs the pass of each other project, concurrently. For each pass it gets a fresh token of the project: for a project with `dispatch.githubApps` its author app's token from the [token cache](17-role-prompts.md#the-token-cache), for a project with `dispatch.githubLogin` the login's token from the host's `gh` ([login mode](17-role-prompts.md#yadas-own-token-in-login-mode)), otherwise one from `gh auth token`. Then it runs `node src/cli.ts start <project> --dispatch` in the checkout. The pass's environment is the loop's environment with `GH_TOKEN` set to that token. The timer never passes `--dry-run`.
6. It runs each pass in its own process group. At the pass limit, 10 minutes, it sends SIGTERM to that group, and SIGKILL 10 seconds later, so the pass's own children stop too. The operating system releases the pass's project lock either way. `guardedRun` in [src/timer-runner.ts](../src/timer-runner.ts) gives the pass's result when its output closes, at most 10 seconds after the pass exits, because a child of the pass can keep the output open. When the pass has not exited 10 seconds after the SIGKILL, the result comes then. So a stopped pass always gets its block, with the reason `Stopped at the pass limit (<seconds> s).` in its record, and the round ends.
7. It classifies each pass when it ends and writes its block to the log.
8. After all passes end, it handles the [incidents](#the-incident-issue) of the records of this round.
9. It exits with status 20 when a record of this round is `healthy` with `wrote: true`, and with status 0 otherwise. `roundExitStatus(records)` in [src/timer.ts](../src/timer.ts) gives the status. The value is `chainExitStatus` in [src/timer-loop.ts](../src/timer-loop.ts).

A pass that cannot get a token, or that cannot start, runs no Tracker and fails with the reason `Cannot get a GitHub token.` or `Cannot start the pass: <error>`. A project whose `config.json` exists but does not load with its [local override](3-current-state.md#the-local-override) gets no token. The round then does not look up an app key, the token cache, or `gh`. The pass fails with `Cannot get a GitHub token.` An unreadable `config.json`, or a local override without `config.json`, also gets no token. Only a project with neither file still gets the token of `gh auth token`, and its pass fails with the reason of the missing file ([the read](3-current-state.md#the-local-override)). The stall alert and the incident writes log the read reason of an unreadable incident project, for example `No stall alert: Cannot read projects/<project>/config.json.`
The token exists only in the round process and the pass environment. Never write it in the checkout, the log or GitHub.

Projects are independent: a project that fails to load fails only its own pass, because the Tracker ends in ProjectLoadFailed for that project alone.

### The budget gate

The passes of all projects can share one GraphQL budget of GitHub. Before each pass, the round takes the project's budget from the [cost line](#the-github-cost) of the project's newest pass block in the two log files. `newestBudget(lines, project)` in [src/timer.ts](../src/timer.ts) gives the block's start and the `remaining`, `limit`, and `resetAt` of that line. A block without a cost line, or with `Remaining unknown.`, gives no budget. Cost lines outside the project's blocks, such as the line of the incident reads, do not count.

`budgetGate(project, newest, now, lines)` gives the result:

| Budget | Result |
| --- | --- |
| No block, no budget, the time is at or after `resetAt`, or `remaining` is 25 % of `limit` or more | The pass runs |
| `remaining` is under 5 % of `limit` | The pass waits until `resetAt`. Line: `Project <p> waits for the GitHub GraphQL limit until <resetAt>: <remaining> of <limit> points remain.` |
| Otherwise | The pass runs only when the time is 5 minutes or more after the block's start. Line: `Project <p> runs one pass every 5 minutes until <resetAt>: <remaining> of <limit> points remain.` |

The round logs the line after `yada-timer: `. It does not log a line that the previous or current day's log already holds. Thus a wait gives one line until a new pass writes a new budget.
A held pass writes no block and no record, so the project's newest block and record stay the same, and its streak does not change. The other projects pass as usual.
When the log cannot be read, the round has no lines, and every pass runs. A pass that GitHub stops at the limit fails like any other pass, and its cost line holds the budget for the next round.

### The measured budget

Measure pass cost, remaining budget and hand-off latency on the target host. A point-in-time reading from one board cannot predict the cost of another.


## Classification

`classify(outcome, previous, limits, wrote)` in [src/timer.ts](../src/timer.ts) gives the record of a pass from its outcome, the project's previous record, and `passWrote(stderr)` of the pass. It reads no clock: the start and end times and the limits are inputs. The rules, in order:

| Outcome | Classification | Fields |
| --- | --- | --- |
| A skipped round, or a pass without a token or that cannot start | failed | checkpoint `null`, the reason |
| A pass that the guard stopped | failed | checkpoint `null`, reason `Stopped at the pass limit (<seconds> s).` |
| Exit status 0 or 3 | healthy | streak 0, `firstFailureAt` and `busySince` `null`. `recovery` is `{ at: <start>, after: <previous streak> }` when the previous streak was more than 0, and the previous recovery otherwise |
| A pass that a signal ended | failed | checkpoint `null`, reason `Ended by signal <signal>.` |
| Exit status 1, and the output is ProjectLockFailed whose reason ends with `Another Tracker run holds the project lock.` | busy | streak, `firstFailureAt`, and `recovery` unchanged. `busySince` is the previous `busySince`, or this pass's start |
| The same, when this pass starts 10 minutes or more after `busySince` | failed | `busySince` kept, so every following busy pass also fails |
| Anything else: exit status 1, also a ProjectLockFailed for another reason, or any other status | failed | the failure summary |

A failed pass sets the streak to the previous streak plus 1, `firstFailureAt` to the previous one or this pass's start, `recovery` to `null`, and `busySince` to `null`, except under the busy limit.
Without a previous record the fold starts from streak 0 with every field `null`.
A flow write that is `queued`, a [Decisions API call](10-judgments.md#judgments-of-hub-format-results) that waits for a later pass, is no failure: a pass whose issues are queued and otherwise need nobody exits with status 0 and is healthy, and the failure summary never names such an issue.
The command exits with status 0 or 1 ([the command](6-dispatch.md#the-command)). A pass that waits for the owner's answer exits with status 0 and is healthy.
A busy pass neither grows nor ends a streak. A manual pass that holds the lock makes the timer's pass busy; a run that holds it for 10 minutes is reported like any failure.

The checkpoint is the printed startup checkpoint, or the phase (`Idle`, `Ready`), and `null` when the output does not parse. The failure summary is:

- for a startup failure, its `reason`;
- for Ready, `Issue #<n> <checkpoint>: <reason>` of the first issue that the exit status counts as failed (`failedIssue` in [src/exit-status.ts](../src/exit-status.ts)), with the issue's reason or the reason of its failed write: a judgment or items record, a question, notice, or closure comment, a close, a card move, a write of the [split stage](13-splits.md#the-split-stage), or a failed write or read of the [flow](22-flow.md#output) in hub mode, or else the top-level dispatch `reason`;
- for Ready or Idle without such a failure, the failure of the [audit stage](23-auditor.md#results): `Audit: <reason>`, or `Audit of #<n> <start>: <reason>` for its first `failed` or `uncertain` result, or else `Audit of #<n> <write> failed: <reason>` for its first `failed` output;
- `Unreadable output.` when the output does not parse.

A summary longer than 300 characters is cut to 299 and `…`. A healthy record's reason is empty; a busy record keeps the lock's reason.

## Records and the log

A round's stdout is the [log](#the-log). For each pass the round writes one block, in one write, so the lines of two passes never mix:

```text
yada-timer-pass <project> <start>
| <each line of the pass's stdout, then of its stderr>
yada-timer-record:v1 <record JSON on one line>
```

Every output line stands behind `| `, so no output line can start a record. Other lines start with `yada-timer: `, for example for a busy round lock, a log read that failed, and each incident write or the reason why none was made.

### The GitHub cost

The last stderr line of each pass is its [GitHub cost line](6-dispatch.md#the-github-cost), also for a dry run and a failed pass:

```text
| yada-github: GraphQL cost <cost> in <queries> queries and <writes> writes, <rest> REST requests. Remaining <remaining> of <limit> until <resetAt>.
```

Without a GraphQL answer, the second sentence is `Remaining unknown.` A skipped or stopped pass can have no such line. The lines of the [query costs and the incident](6-dispatch.md#the-github-cost) come before it.
When the [incident reads](#the-view) of a round send a request, the round logs the same line for them after `yada-timer: `.

The record line holds exactly these fields, in this order, and nothing else: no output, no environment, no token. It stays under 2 KB:

| Field | Value |
| --- | --- |
| `project`, `startedAt`, `durationMs`, `commit` | The project, the pass's start (UTC ISO), its duration, and the round's `HEAD` |
| `exitStatus` | The Tracker's exit status, or `null` for a skipped or stopped pass |
| `classification` | `healthy`, `busy`, or `failed` |
| `checkpoint`, `reason` | See [classification](#classification) |
| `streak`, `firstFailureAt`, `busySince`, `recovery` | The fold |
| `wrote` | `true` when the last cost line of the pass's stderr shows more than 0 writes, also for a failed pass. Otherwise `false`, also for a skipped pass |

`parseRecord` returns `null` for any line that is not a valid record, also a torn last line of a round that was stopped mid-write. A line whose `wrote` is not a boolean is also not a valid record. It reads a line without `wrote` as `wrote: false`.
At its start the round reads the previous UTC day's log file and the current one's, in that order. It reads every line of both files, at any size. `recentRecords` keeps the valid records whose `startedAt` is at most 15 minutes before the round, and the newest of each project is its previous record. A missing file has no records. Any other failure to read a file is logged as `Cannot read the log <path>: <error>`, and every project starts again from no previous record.
The 15-minute window covers the busy limit. After a pause or an outage of more than 15 minutes the fold starts again at zero: an incident can then come later, but never twice, because the incident issue records what was posted.

## The incident issue

Each project has at most one incident issue. The issue is in the repository of the **incident project**, `timer.incidentProject` of the [host file](#the-host-file). The target is `github.repository`, `owner`, and `dispatch.agentLogin` of the incident project. They come from its configuration and its [local override](3-current-state.md#the-local-override), and the Tracker's own configuration rules check them, also for other projects. `incidentTarget(project, contents, noIncidents, localOverride)` in [src/timer-runner.ts](../src/timer-runner.ts) gives the target. Without an incident project, or when its configuration does not load, the round makes no incident write. It logs the reason, for example `No incident write: yada.local.json names no timer.incidentProject.` The round still writes the records.
YADA never adds the issue to a board.

### Wording

The first line of the issue body, and of a comment that reports a new streak, is the marker `<!-- yada-incident:v1 {"project":"<project>"} -->`. The text follows:

```text
@<owner> The YADA timer has failed <streak> passes in a row for project "<project>" since <firstFailureAt>.
Last result: exit status <status or none>, <checkpoint or no pass>: <reason>.
The timer log on the host has every pass. YADA will comment and close this issue when a pass succeeds again.
```

The title is `Tracker incident: project <project>`. When the reason already ends with `.`, `!`, or `?`, no second period follows it.
A recovery comment has the marker `<!-- yada-incident-recovered:v1 {"project":"<project>"} -->` and the line `The YADA timer recovered for project "<project>" at <recovery.at> after <recovery.after> failed passes.` A healthy record without recovery data, after the fold started again at zero, gives `The YADA timer recovered for project "<project>" at <startedAt>.`
All times are UTC ISO strings.

### The view

A record can call for a write when it is a healthy record, or a failed record with a streak of 10 or more. The round reads the incident issues only when such a record causes a read by the rule of the [incident file](#the-incident-file). Then it:

1. gets a fresh token of the configured incident project;
2. reads the token's login with `readViewer`. It must be `agentLogin` or `agentLogin[bot]`; otherwise the round makes no incident write;
3. reads every page of the repository's open and closed issues that this login created, with `listIssuesCreatedBy`. This is the repository's issue list, not the search API, so a just-created issue is not missed. The filter needs a GitHub App's login with `[bot]`, which is why the login is read first.

`incidentView(issues, comments, project, agentLogin)` in [src/incident.ts](../src/incident.ts) finds the project's issue: an issue by `agentLogin` whose body's first line is the project's failing marker. With several, the lowest number wins. The round reads that issue's comments. The phase is the newest marker by `agentLogin` among the body and the comments, in GitHub's order: `failing` or `recovered`. The body counts as a failing marker. Comments by others do not count.

### The writes

`incidentStep(record, view, owner)` gives the next write for the project's newest record:

| Record | Incident issue | Write |
| --- | --- | --- |
| failed, streak 10 or more | none | Create the issue with the title and the failing body |
| failed, streak 10 or more | recovered, closed | Reopen it |
| failed, streak 10 or more | recovered, open | Comment with the failing body |
| failed, streak 10 or more | failing, open or closed | None. The streak is reported. An issue that the owner closed stays closed |
| healthy | failing, open or closed | Comment with the recovery text |
| healthy | recovered, open | Close it |
| busy, failed with a streak under 10, or no incident issue | any | None |

After each write that GitHub confirms, `applyIncidentWrite` gives the view that the write leaves, and the table applies again, at most three times per project per round. A new streak therefore reopens the issue and then comments, and a recovery comments and then closes, in one round.
The reopen comes before its comment, and the recovery comment before the close. A stop between the two leaves a view that the table completes in the next round without a second post.
A failed read or write is logged with its reason, and the project's writes stop for this round. The next round reads again and repeats the write until GitHub confirms it.
So each streak gets at most one open or reopen with its comment, and each recovery one comment with the close.

### The incident file

The file `.yada/cache/incidents.json` keeps the view of the last incident read. Its text is `{ "version": 1, "readAt", "views": { "<project>": <view> } }`. After each read, the round replaces the file atomically. `readAt` is the round's time, and `views` has the view of each project that the round read, after its last confirmed write.

`incidentViews(text, now)` in [src/incident.ts](../src/incident.ts) gives the views. The file counts only when it is well formed, `now` is at or after `readAt`, and `now` is less than 60 minutes after `readAt`. `incidentReadDue(record, views, owner)` gives the rule. A record that can call for a write causes a read only in these cases:

- The file does not count.
- The file has no view of the project.
- `incidentStep(record, view, owner)` gives a write for the view in the file.

When no record causes a read, the round gets no token and sends no request. When one record causes a read, the round reads the incident issues of all the records that can call for a write.
After a failed write, the file keeps the view before the write, so the next round reads again. After a failed comment read, the file has no view of that project. After a failed issue read or another login, the round does not write the file. The round logs a failed file write as `Cannot write the incident file <path>: <error>`. A missing or malformed file causes a read, so the file is safe to remove.
The round sees a change that YADA did not make only after the file is 60 minutes old. An example is a manual reopen of a recovered issue.

[src/github.ts](../src/github.ts) performs them, each confirmed by GitHub or failed:

- `readRepositoryId(connection, repository)`: the repository's node ID, read once before a creation. It fails with `Cannot read the ID of repository <owner/repo>.`
- `listIssuesCreatedBy(connection, repository, login, since)`: `issues(states: [OPEN, CLOSED], filterBy: { createdBy, since })`, 100 per page, every page, with `id number state body author { login }`. `since` is optional. With it, GitHub gives only the issues updated at or after that time. An incomplete or malformed page fails the read with `Cannot read the issues of <owner/repo> created by <login>.`
- `createIssue(connection, repositoryId, title, body)`: `createIssue` with the repository, title, and body only. It fails with `GitHub did not confirm the new issue in <repositoryId>.` without the new issue's ID and number.
- `reopenIssue(connection, id)` and `closeIssue(connection, id)`: they succeed only when GitHub answers with the same issue, open or closed.
- [`readIssueComments`](7-run-end.md#the-comment-read), [`addComment`](9-questions.md#posting), and `readViewer` as the Tracker uses them.

Each fails on an HTTP error or a GraphQL error, like the board read.

## The stall alert

The stall alert tells the owner that a round wrote no log line during the silence limit, 5 minutes. A pass that hangs, or a round that hangs outside its passes, gives such a round. The longest pass in the logs of 2026-11-01 to 2026-11-11 took 96 s.

`silenceDue(startedAtMs, lastWriteMs, nowMs, limitMs)` in [src/timer-loop.ts](../src/timer-loop.ts) gives the silence when it reaches the limit. The silence counts from the last write to the round's log file, or from the round's start when that is later. `startRound` in [src/timer-loop-runner.ts](../src/timer-loop-runner.ts) checks it every 30 seconds and calls the alert one time for each round. `stallAlert` in the same file logs the `Round <n> wrote no log line` line. Then it runs `node src/timer-cli.ts alert <round> <since> <silent ms>` in its own process group, with the newest code of the checkout, and with its output in the log. The alert command has a limit of 60 seconds. The round runs on: the pass limit or the round limit stops it.

The alert command gets the token of the incident project and the incident target, as the [incident reads](#the-view) do. It reads the token's login, which must be `agentLogin` or `agentLogin[bot]`, and the issues that this login created. `stallAlertStep(issues, login, body)` in [src/incident.ts](../src/incident.ts) gives the write:

| Issues | Write |
| --- | --- |
| An open issue by `agentLogin` whose body's first line is `<!-- yada-timer-stall:v1 -->` | Comment on the lowest-numbered such issue with the alert text |
| None | Open the issue `Timer stall` with the alert text |

The alert text, `stallBody` in [src/incident.ts](../src/incident.ts), is:

```text
<!-- yada-timer-stall:v1 -->
@<owner> Round <n> of the YADA timer has written no log line for <seconds> s, since <time>. A pass or the round can hang.
The loop stops the round at the round limit. Check the timer log on the host and `npm run timer:status`. Close this issue when the timer runs again.
```

The command logs `Stall alert: issue opened, #<number>.` or `Stall alert: comment added, #<number>.` after `yada-timer: `. Without a usable target or with another login, it logs `No stall alert: <reason>`. A failed read or write gives `Stall alert failed: <reason>`. It logs its GitHub cost line when it sent a request. It makes no retry: the next silent round alerts again. The owner closes the issue, and the next alert opens a new one.

The silence watch is in the loop's files, so a loop restart activates a change of it. The alert command is not: each alert runs the newest code of the checkout. The alert keeps no state.
The loop must run to send the alert. A loop that ended, for example by SIGKILL, writes no line and sends no alert. Use `npm run timer:status` to see whether it runs.

## Timer hooks

A timer hook is a [hook](22-flow.md#hooks) of a project on an event of the timer. Each project sets in `dispatch.hooks` where its alert goes, for example a message to a chat. The hooks do not need `dispatch.humanMerge`. A hook cannot change a record, the round's exit status, or the incident writes.

**The events.** `timerHookEvent` in [src/timer-hooks.ts](../src/timer-hooks.ts) gives the event of a record. The threshold is the [incident threshold](#settings), 10.

| Event | It holds for a project when |
| --- | --- |
| `timer-failing` | The project's record of this round is `failed`, and its `streak` is 10 or more |
| `timer-recovered` | The project's record of this round is `healthy`, its `recovery` is not null, `recovery.after` is 10 or more, and the record's `startedAt` is less than 1 hour after `recovery.at` |
| `timer-stalled` | The loop runs the [alert command](#the-stall-alert) for a silent round |

A healthy record carries `recovery` until the next failure. The 1 hour limit stops a recovery from running its hooks again after its run record went out of the logs that a round reads.

**Where they run.** The hooks of `timer-failing` and `timer-recovered` run where the round makes its incident writes. They run after each pass of the round ended and after the incident work, in `passRound` and in `skippedRound` of [src/timer-runner.ts](../src/timer-runner.ts). They run also with `YADA_TIMER_NO_INCIDENTS=1`, which turns off only the GitHub writes. `runTimerHooks` reads `projects/<project>/config.json` only for a project whose record has an event, with the startup rules (`timerHookSettings`). A configuration that does not load gives the line `No timer hook for project "<project>": <reason>` and no hook. A project with neither `config.json` nor `config.local.json` has no hook and gives no line. An unreadable `config.json` gives the line with its read reason, for example `Cannot read projects/<project>/config.json.`

**The run record.** One record per hook, event, project, and incident: a line that the round logs after `yada-timer: `:

```text
yada-hook-run:v1 {"id":"h-…","hook":"<name>","on":"<event>","project":"<project>"}
```

The ID is `h-` and the first 16 hex digits of the SHA-256 of `["yada.hook.v1", name, event, project, key]` (`timerHookRunId` in [src/questions.ts](../src/questions.ts)). `key` is the record's `firstFailureAt` for `timer-failing`, and `recovery.at` for `timer-recovered`. So a new streak gets its own run. A round finds the record only in the log lines that it reads at its start. These are the logs of the previous and the current UTC day. A streak that lasts longer runs its hooks again: the hook is then a reminder.

**The order.** `dueTimerHooks` gives the due runs: the records in project order, then the hooks of each project in list order. They run one after the other.

**The input.** YADA writes one JSON object to the command's standard input, in this key order. No value goes into the arguments or the environment.

```json
{ "version": 1, "id": "h-…", "hook": "<name>", "event": "timer-failing", "project": "<project>", "text": "<the alert in plain words>",
  "record": { "startedAt": "…", "commit": "…", "exitStatus": 1, "checkpoint": "<checkpoint or null>", "reason": "…", "streak": 10, "firstFailureAt": "…" },
  "recovery": null }
```

For `timer-recovered`, `recovery` is `{ "at": "…", "after": 12 }`. For `timer-stalled` (`stallHookRuns`):

```json
{ "version": 1, "hook": "<name>", "event": "timer-stalled", "project": "<project>", "text": "<the alert in plain words>", "round": 7, "since": "…", "silentMs": 300000 }
```

`text` is the wording of the incident issue and of the stall alert: `failingText`, `recoveredText`, and `stallText` in [src/incident.ts](../src/incident.ts). It has no marker line, no `@<owner>`, and no sentence about the GitHub issue.

**The run.** `runHookCommand` in [src/hook-runner.ts](../src/hook-runner.ts) runs each command in YADA's root directory, with its timeout, as for the [hooks of the flow](22-flow.md#hooks).

- An exit with 0 within the timeout logs the record line. A `timer-stalled` run has no record and logs no line.
- Anything else logs `Timer hook <name> failed: <reason>`, with the reason of `hookFailure`, and no record line. The next round sees no record and runs the hook again.

**The stall.** The alert command first runs the [stall alert](#the-stall-alert) as before. Then `runStallHooks` runs the `timer-stalled` hooks of each project of the timer's list, `YADA_TIMER_PROJECTS` or the list of the host file. `timer-stalled` has no record: the loop calls the alert one time per silent round, and each such round runs each hook one time. The loop gives the alert command 60 seconds in total, for the stall alert and all its hooks.

**The limit.** The timer must run to alert. A loop that ended alerts nobody, and a project whose configuration does not load has no hook. An outside check is still necessary for these cases.

## Settings

| Setting | Value |
| --- | --- |
| Interval | 60 seconds from each round's start, or at once after a longer round; the first round when the loop starts |
| Chain | A chained round at once after a round with exit status 20, at most 10 in a row |
| Pass limit | 10 minutes, for the pass's whole process group. `YADA_TIMER_PASS_LIMIT_MS` overrides it with a positive integer of milliseconds, for a live check of the guard. Any other value is ignored |
| SIGKILL after SIGTERM | 10 seconds |
| Busy limit | 10 minutes from the first busy pass of an unbroken busy run |
| Incident threshold | 10 consecutive failed passes |
| Record window | 15 minutes |
| Budget gate | The pass waits under 5 % of the GraphQL limit, and runs once in 5 minutes under 25 %, until `resetAt` |
| Incident writes per project per round | At most 3 |
| Incident file age | Less than 60 minutes from its `readAt` |
| Round limit | 20 minutes, for the round's whole process group, with SIGKILL 10 seconds after SIGTERM |
| Silence limit | 5 minutes without a log line in a round, checked every 30 seconds. One stall alert for each round |
| Alert command | 60 seconds, with SIGKILL 10 seconds after SIGTERM |
| Log retention | 14 days of daily files |
| Token | Once per pass and once per round with an incident read. `gh auth token` has 30 seconds. A mint has 10 seconds for each of its two GitHub calls |
| Git commands | 120 seconds each, with `GIT_TERMINAL_PROMPT=0` |
| Projects | `timer.projects` of the [host file](#the-host-file). `YADA_TIMER_PROJECTS` replaces it ([a local run](#a-local-run)) |
| Code of a round | The fast-forward to `origin/main`. `YADA_MANAGED_RELEASE=1` checks the installed release, and else `YADA_TIMER_NO_UPDATE=1` runs the checkout's own commit |
| Incidents and stall alerts | Written into the repository of the incident project of the host file. `YADA_TIMER_NO_INCIDENTS=1` keeps them in the log ([a local run](#a-local-run)) |
| Timer hooks | The `dispatch.hooks` of each project on `timer-failing`, `timer-recovered`, and `timer-stalled` ([timer hooks](#timer-hooks)) |

## Manual passes

Run manual passes in the checkout used by the timer so the per-project locks are shared. Check the timer status first.
A `--dispatch` pass from another checkout does not share that lock. Do not run one while the timer runs. A [dry run](6-dispatch.md#the-dry-run) writes nothing, so run it from a worktree.

## Host prerequisites

- An operator account with Node.js 24 or later, Git, the lock helper and the configured authentication tools.
- A dedicated checkout. Auto-update requires a clean tree and access to its configured source. Use the managed release mode for externally managed installations.
- Readable project key files when the authentication mode requires them. Keep secrets out of the Book and Git.

## The host file

The host file `yada.local.json` is in YADA's root directory, the directory of the timer. Git ignores it. It holds the choice of the host, not a rule of a project, so no project name is in the source of the timer. `readTimerHost` in [src/timer-runner.ts](../src/timer-runner.ts) reads it, and `timerHost` in [src/timer.ts](../src/timer.ts) checks it:

```json
{ "timer": { "projects": ["one", "two"], "incidentProject": "one" } }
```

| Key | Value |
| --- | --- |
| `timer.projects` | Optional. A non-empty list of different [project names](3-current-state.md#project-lock): the projects of each round |
| `timer.incidentProject` | Optional. The project name of the [incident project](#the-incident-issue) |

The project list has a fixed precedence. `YADA_TIMER_PROJECTS` applies when it has a value. Else `timer.projects` applies. `timerProjectList(value, hostProjects)` in [src/timer.ts](../src/timer.ts) gives the list. Without both, the round exits with status 1 and logs this line:

```text
yada-timer: Cannot run the round: No project list: set timer.projects in yada.local.json or YADA_TIMER_PROJECTS.
```

A host file that is not valid JSON, has another key, or cannot be read also stops the round with its reason. A broken symbolic link at `yada.local.json` cannot be read: the round logs `Cannot read yada.local.json.` and does not take it as a host without the file. The round then takes no round lock and writes no pass and no record. The [host settings tests](../test/host-settings.test.ts) check two roots with different host files.

Each timer host needs an explicit project list. A pack does not schedule itself.

## A local run

Three switches of the timer's environment let another host run the timer. An example is a Mac that runs its own project from a local branch. The shell reads them in [src/timer-cli.ts](../src/timer-cli.ts) and passes their values to the pure rules. Unset, the timer behaves as the sections above describe.

| Variable | Effect |
| --- | --- |
| `YADA_TIMER_PROJECTS` | The timer's projects, separated by commas, for example `demo`. It replaces the list of the host file. Spaces around a name are ignored. `timerProjectList` in [src/timer.ts](../src/timer.ts) checks the list: an empty value, or a name that is not a [project name](3-current-state.md#project-lock), is not valid, and the round runs no pass |
| `YADA_TIMER_NO_UPDATE` | With the value `1`, a round runs the checkout's own commit: it does not fetch, merge, or require `main` or `HEAD` equal to `origin/main`. A branch that is not on `origin/main` can thus run, and the timer never changes it. `YADA_MANAGED_RELEASE=1` wins over it |
| `YADA_TIMER_NO_INCIDENTS` | With the value `1`, the round makes no [incident write](#the-incident-issue) and the [stall alert](#the-stall-alert) writes no issue. Each logs one line instead: `No incident write: YADA_TIMER_NO_INCIDENTS=1 keeps incidents and stall alerts in the log.` or `No stall alert: ` with the same reason. Neither gets a token or sends a GitHub request, and the round writes no incident file. `incidentTarget(contents, noIncidents)` in [src/timer-runner.ts](../src/timer-runner.ts) gives this reason for the value `1` only. Any other value, also an empty one, leaves the incidents on. The [timer hooks](#timer-hooks) of the projects still run |

Choose an incident target that this host can read and write, or explicitly disable incident writes for a local run.

On macOS the loop, the round, and the passes use the [macOS lock helper](3-current-state.md#project-lock), and `timer:status` and `timer:stop` use the [macOS process table](#status-and-stop). In the checkout that the timer runs from:

```sh
YADA_TIMER_PROJECTS=demo YADA_TIMER_NO_UPDATE=1 YADA_TIMER_NO_INCIDENTS=1 npm run timer
npm run timer:status
npm run timer:stop
```

`timer:status` and `timer:stop` need none of the switches. Every round and pass inherits the loop's environment, so the switches apply until the loop stops. Each round runs the newest commit of the checkout, as the round process is new. A change to the loop's own files needs a restart, as on this host.

## Restart

The timer keeps nothing outside the log, GitHub, and the incident file. After a restart of the loop, the next round reads the newest records again. It reads the incident issues again when the incident file causes a read.
A stop at any point leaves at most a pass that the next round repeats, a record that the next round's fold continues, or an incident write that the next round completes. A loop restart loses only the chain count, and its round 1 is a full round.
Nothing starts the loop again after it exits or after a host boot. The operator starts it by hand. Use `npm run timer:status` to check whether it runs. While no loop runs, no pass runs, and no record or incident appears.
