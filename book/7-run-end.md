# 7. Run rules

The run rules decide, from Paseo's state of an agent and its timeline, whether a role agent's run goes on. [src/run-end.ts](../src/run-end.ts) holds them as pure functions. The [hub pass](21-hub-mode.md#the-pass), the [flow](22-flow.md#the-facts), the [archive stage](14-archive.md), and the [audit stage](23-auditor.md#the-audit-stage) use them. [test/run-end.test.ts](../test/run-end.test.ts) tests them.

## Whether an agent runs

`isRunning(agent, now)` is true while the agent has an open turn or a pending permission, or while its status is `running` or `initializing` and its `updatedAt` is less than `staleRunMs` (fifteen minutes) before `now`. An `error` or `closed` status without an open turn or pending permission ends the run at once.
Paseo updates `updatedAt` on every timeline event. A stored agent that the daemon has not loaded after a restart reports its last saved status, possibly `running`, without an open turn; it ends fifteen minutes after its last activity.
`now` is the pass time: the caller reads the clock once and gives it to the rules, so they stay pure.

### Idle grace

An `idle` agent may still resume on its own: Claude Code ends a turn while a background job that it started runs, and starts the next turn when the job finishes (issue #25). `inIdleGrace(agent, now)` is true while the status is `idle`, no turn is open, no permission waits, and `updatedAt` is less than `idleGraceMs` (**45 minutes**) before `now`. A Worker job such as a render, a test suite, or a build can run for more than ten minutes (issue #493). An `error` or `closed` agent has no grace.
The [flow](22-flow.md#the-facts) takes the run of an agent in its grace as idle, not as ended. In hub mode, the [archive stage](21-hub-mode.md#run-limits-and-archives) does not archive an idle role agent before its grace ends (`idleGraceMs` in [src/hub.ts](../src/hub.ts)).
In hub mode, the [base prompt](17-role-prompts.md#the-base-prompt) tells each role to give each background job a timeout below 45 minutes.

## A hung tool call

In [hub mode](21-hub-mode.md#run-limits-and-archives), a run ends when its last tool call has no result for 15 minutes (`hungToolMs`). A run also ends when a permission request of its agent has no answer for 15 minutes. [src/run-end.ts](../src/run-end.ts) holds the three pure rules:

- `mayHang(agent, now)` is true for an unarchived agent with an open turn, no pending permission, and an `updatedAt` at least 15 minutes before `now`. Paseo updates `updatedAt` on every timeline event, and a tool call without a result makes none. Only for such an agent does the hub pass read the timeline.
- `hungToolCall(entries, now)` takes the last `tool_call` entry of the [timeline entries](5-paseo-contract.md#adapter). When its `status` is still `running` at least 15 minutes after the entry's `timestamp`, it gives `{ command, startedAt }`. Otherwise, and without a tool call, it gives null. A later `completed` or `failed` call makes it null. `command` is the entry's `detail.command`, or the tool's `name` without one. Each run of whitespace becomes one space, each backtick a quote, and a command longer than 200 characters ends after 199 with `…`. `startedAt` is the entry's time.
- `permissionWait(agent, now)` is not null for an unarchived agent with a pending permission and an `updatedAt` at least 15 minutes before `now`. Then it gives `{ permission, command, startedAt }`. `permission` is the tool of the agent's [`permission`](5-paseo-contract.md#adapter), the first pending permission. `command` is its command, normalized as `hungToolCall` does, or null without a command. `startedAt` is the agent's `updatedAt`, because Paseo gives no time for the request. Other activity of the agent therefore moves the start of the wait.

The [hub pass](21-hub-mode.md#the-pass) gives the hung call of each listed role agent in its reads as `hung`, by agent ID. `permissionWait` comes first: an agent with a pending permission gets no timeline read. Without a pending permission, `mayHang` and `hungToolCall` apply as before. A timeline that cannot be read gives none. The reads name that agent in `activity` instead: its [activity evidence is missing](#missing-activity-evidence). The [flow](22-flow.md#the-facts) then takes the run of that agent as ended, also while Paseo shows it running. A living agent's run is its newest event. The run's `failed` question starts with this reason, in front of the reason of the role's step:

```text
Tool call hung: the command `<command>` gave no result for <minutes> minutes, so YADA ended the run.
```

For a pending permission, the reason is this text instead:

```text
Permission request pending: <tool> `<command>` waited <minutes> minutes with no answer, so YADA ended the run.
```

Without a command, the text has no command and no code span, for example `Permission request pending: Edit waited 16 minutes with no answer, so YADA ended the run.`

`<minutes>` are the whole minutes from `startedAt` to the pass time. Once that question exists, or the pass posted or planned it, the flow names the agent in its `hung` list. The [archive stage](14-archive.md#role-agents) then archives the agent while it runs, which cancels its run, after the [stack stop](14-archive.md#the-stack-stop) of its workspace. A pass that cannot post the question keeps the agent running, so the next pass finds the same hung call and asks again.

YADA never answers a permission request. [src/paseo.ts](../src/paseo.ts) has no request that answers one. The archive cancels the turn, and Paseo denies the request. A `retry` answer starts a new agent in the issue's workspace by the [start rules](21-hub-mode.md#kept-work).

Why does an agent in `bypassPermissions` mode ask? Claude Code asks for approval of some commands also in that mode. No permission rule can allow them. An example is an `rm` whose target is the output of a command substitution, such as `out=$(cat .tmp/evdir); rm -f $out/*`. Paseo shows such a request as a pending permission, without the reason of Claude Code. The cause is outside YADA (issue #686).

### Missing activity evidence

A hub pass reads the timeline entries of each agent that `mayHang` gives ([chapter 21](21-hub-mode.md#the-pass)). When that read fails, the reads of the pass name the agent in `activity` (`ActivityMissing` in [src/hub-runner.ts](../src/hub-runner.ts)). The record holds its issue, role, last activity time, and reason. The printed pass shows these agents as `activityMissing` (`reportActivity`). The pass does not count such an agent as healthy, and it does not stop its run. When the agent shows new activity, the time changes. [test/hub-runner.test.ts](../test/hub-runner.test.ts) checks the read.

## The comment read

`readIssueComments(connection, repository, issue)` in [src/github.ts](../src/github.ts) reads the issue's comments through GraphQL, 100 per page, and reads every page.
It returns every comment in GitHub's order as `{ id, url, body, author, editor, createdAt, lastEditedAt }`: the comment's node ID, its URL and body, the logins of its author and its last editor, and GitHub's creation and last-edit times.
`author` and `editor` are `null` for a deleted account. `editor` and `lastEditedAt` are `null` for a comment that nobody edited.
The read fails, and is never taken for fewer comments, on an HTTP error (`GitHub returned HTTP <status>.`), a GraphQL error (its first message), or a page with more comments but no cursor or a malformed comment (`Cannot read the comments of issue <owner/repo>#<n>.`).

## Restart

Nothing about a run is saved. Every `--dispatch` pass reads the agents and their timelines again and applies the rules again.
The same agent state, timeline, and pass time give the same result.
