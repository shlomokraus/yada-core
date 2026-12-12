# 6. The dispatch command

`npm start -- <project> --dispatch` runs one pass of [hub mode](21-hub-mode.md) for a project that sets `dispatch.hub`. `--dispatch --dry-run` runs the same pass [without its writes](#the-dry-run). A default run never contacts Paseo.
YADA has no other pass. A `--dispatch` pass of a project without `dispatch.hub` on Ready ends in ProjectLoadFailed. This chapter gives the order of the stages of a pass, the exit status, the GitHub cost line, and the dry run.

## The command

[src/cli.ts](../src/cli.ts) runs startup ([chapter 3](3-current-state.md)) under the project lock. Then:

- **A default run** prints the startup state, Ready or Idle or a startup failure, and exits. It reads no comment and starts nothing.
- **A `--dispatch` pass on Ready of a hub project** runs, under the same lock: the [hub pass](21-hub-mode.md#the-pass), which starts at most one role agent or sends one message to a living agent; the [flow](22-flow.md#the-pass), which makes each admitted issue's next write through the comment, close, split, and board stages; the [audit stage](23-auditor.md#the-audit-stage); after a hub pass without a top-level `reason`, the [archive stage](14-archive.md); and after it the [card archive stage](8-board.md#the-archive-of-a-done-card).
- **A `--dispatch` pass on Ready of a project without `dispatch.hub`** ends in ProjectLoadFailed with the reason `Project "<name>" does not set dispatch.hub. YADA runs only in hub mode.`
- **A `--dispatch` pass on Idle** of a project with dispatch settings runs the [archive stage](14-archive.md#the-command) for the agents of the issues in Done. In hub mode the audit stage runs first, the archive stage also archives the role agents past their run limits, and the card archive stage runs last.

| Setting | Value |
| --- | --- |
| Daemon | `YADA_PASEO_URL`, default `ws://127.0.0.1:6767/ws` |
| Handshake bound | 10 seconds |
| Lookup, agent read, listing, and timeline read answer bound | 10 seconds each |
| Creation answer bound | 120 seconds |

The output is the startup state with each stage's fields: the hub pass's issues and events ([chapter 21](21-hub-mode.md#results)), the flow's `flow` and `board` fields ([chapter 22](22-flow.md#output)), and the top-level `audit`, `archive`, and `cardArchive` fields when the stage has results or a reason.

The exit status tells, without the JSON, whether something failed. [src/exit-status.ts](../src/exit-status.ts) derives it from the printed state alone, so the same facts give the same status. This table is the command's only list of exit statuses:

| Status | A default run or a `--dispatch` pass | A [dry run](#the-dry-run) |
| --- | --- | --- |
| 0 | Nothing failed. Idle, also with an [`archive`](14-archive.md#report) field, or Ready without a failure below. A `skipped` card move or close changes nothing | The dry run completed: Idle, or Ready without a top-level `reason`, whatever its positions and planned effects |
| 1 | A usage or startup failure. A top-level `reason` of a Ready pass. An issue in StartFailed, StartUncertain, or Unknown, an issue whose `flow` result is `failed`, or whose `board` result is `failed`. An [`audit`](23-auditor.md#results) field with a `reason`, a `failed` or `uncertain` result, or a `failed` output, also in an Idle pass. A [`cardArchive`](8-board.md#the-archive-of-a-done-card) field with a `failed` result, also in an Idle pass. Its `reason` alone does not count | A usage error, a startup failure, or a top-level `reason`: a pass failure or a blocked write |

`failedIssue` in [src/exit-status.ts](../src/exit-status.ts) is the rule for a failed issue, which the timer's failure summary reuses. `dryRunExitStatus` gives a dry run's status. The [timer](11-timer.md#classification) classifies each of its passes by this status.

## The GitHub cost

Each `--dispatch` pass, also a [dry run](#the-dry-run) and a failed pass, writes one line to stderr at its end. A default run writes none:

```text
yada-github: GraphQL cost <cost> in <queries> queries and <writes> writes, <rest> REST requests. Remaining <remaining> of <limit> until <resetAt>.
```

[src/cli.ts](../src/cli.ts) wraps the `fetch` of the pass's GitHub connection with `meterGitHub` from [src/github.ts](../src/github.ts). In a dry run, the meter is behind the read-only guard, so a blocked write is not counted.

Below the meter, `boundGitHub(send, limitMs)` gives each request of a `--dispatch` pass the request limit `requestLimitMs`, 30 seconds. A request without its whole answer in that time fails. Its error is `GitHub did not answer within 30 s.`, and the read that sent it fails with this reason. The next pass reads again. Without the limit, such a request waits for the [pass limit](11-timer.md#settings) of 10 minutes. This happens on a host that sleeps or changes its network during a request. The answer that `boundGitHub` returns holds the whole body. Each other error stays as it is.
The meter counts each request to the GraphQL URL as a query, or as a write when its `query` starts with `mutation`. It counts each other request as a REST request.
Each `query` document in [src/github.ts](../src/github.ts) selects `rateLimit { cost limit remaining resetAt }`. `<cost>` is the sum of these costs. An answer without a valid `rateLimit`, for example a mutation's answer or a primary-limit error, adds a cost of 0.
The budget comes from the GraphQL answer that shows the lowest `remaining`: from its `rateLimit`, or else from its `x-ratelimit-remaining`, `x-ratelimit-limit`, and `x-ratelimit-reset` headers. The headers of a REST answer give the core limit, so the meter does not use them.
Without a GraphQL answer that shows a budget, the second sentence is `Remaining unknown.` The meter never fails a request. An answer that it cannot read adds no cost and no budget.
Before that line, a pass with a query writes the cost of each query by its operation name, with its count, in the order of its first request (#391):

```text
yada-github: Query costs: <name> <cost> in <count>, ...
```

When the sum of these costs is more than 50 points (`passCostLimit`), the next line is one incident line with the names of the queries, most expensive first:

```text
yada-github: Incident: the pass cost <cost> points, more than 50: <name> <cost>, ...
```

The [timer](11-timer.md#the-github-cost) keeps the lines in the pass's block of the log. Its [budget gate](11-timer.md#the-budget-gate) reads the line before the next pass.

## The dry run

`start <project> --dispatch --dry-run` runs a `--dispatch` pass that writes nothing. It makes the reads of a real pass in the same order, with the same bounds and failure reasons, and prints every position and every write that the real pass would make. Use it to see what a change to the flow does to issues in progress (FLOW §10).
`--dry-run` is valid only after `--dispatch`, once. Any other use is a usage error.

**Plan mode.** The command runs each runner in write mode `plan` (`WriteMode` in [src/dispatch-runner.ts](../src/dispatch-runner.ts)). At each write, the runner does not perform the action. It records the write as `planned`, or gives its machine a Planned input, which the machine accepts only at the checkpoint of that write and only for its current issue:

| Write | Planned input | Result |
| --- | --- | --- |
| The role creation or the message of the [hub pass](21-hub-mode.md#the-dry-run) | `CreationPlanned`, `MessagePlanned` | The event is `planned` |
| The flow's Decisions API call, labels, merges, empty commits, retargets, workflow dispatches, backlog issues, and hook commands ([chapter 22](22-flow.md#the-dry-run)) | None: the flow runner records the write, and starts no hook command | The write is `planned` |
| AddComment of the flow's posts ([posting](9-questions.md#posting)) | `CommentPlanned` | The post is `planned`. The next due post is checked |
| CloseIssue ([close stage](12-delivery.md#the-close-stage)) | `ClosePlanned` | The close is `planned`. The next close is checked |
| The writes of the [split stage](13-splits.md#the-split-stage) | `WritePlanned` | The write is `planned`. A planned creation or card leaves its child waiting, and no split comment follows a planned write |
| MoveCard ([board projection](8-board.md)) | `MovePlanned` | The move is `planned`. The next due move is checked |
| ArchiveAgent, ArchiveWorkspace ([archive stage](14-archive.md#writes)) | `ArchivePlanned` | The archive is `planned`, its worktree's write included. The next due archive is checked |

The dry run never guesses an answer. What follows a creation, a message, or a Decisions API call depends on Paseo's answer or on a model's answer, so the dry run shows only the planned write. The next dry run, after a real pass made that write, shows what follows. A dry run makes no call, so it never plans a judgment comment.
Every check before a write applies as in a real pass: one start and one call per pass, the comment read and the login read before a post, the fresh issue state read before a close, and the fresh card read before a move.

**Guards.** The dry run also wraps each adapter in an allowlist, so a write path that misses plan mode, also one that a later change adds, is blocked:

- GitHub: [src/dry-run.ts](../src/dry-run.ts) `readOnlyGitHub` sends a request only when its JSON body has no `operationName` and its `query` starts with `query` and names no `mutation` or `subscription`, or when it is a REST read: method `GET` without a body, such as the [check runs of a subtask pull request's head](22-flow.md#the-pass).
- Paseo: the [adapter's](5-paseo-contract.md#adapter) `readOnly` option sends only the handshake, `creation.subscribe.request` with `subscribe: false`, `fetch_agent_request`, `fetch_agent_history_request`, `fetch_agent_timeline_request`, and `fetch_workspaces_request` without a subscription.
- Decisions API: `blockedDecisions` never sends. The dry run never calls `callDecisions`, so it never reads or checks the key file.

A blocked request is not sent. The command records it, and the dry run ends with the top-level `reason` `The dry run blocked a write: <github mutation|paseo <type>|decisions request>.` and exit status 1. A correct dry run never reaches a guard.

**Output.** `reportDryRun` in [src/dry-run.ts](../src/dry-run.ts) builds the output from the stages' final states alone, so the same facts and times give the same bytes. It is the JSON of a real pass with three changes:

- It starts with `"dryRun": true` and `"times": { "dispatch", "judging", "archive" }`. `dispatch` is the hub pass's time, and `archive` the time that the [archive stage](14-archive.md#the-command) used. `judging` is always `null`. A time is `null` when its stage did not run.
- A planned card move leaves its issue. The `archive` and `cardArchive` fields keep only results that are not `planned`, and leave the report when none remains and the stage has no reason.
- A top-level `effects` list holds every planned write, in the order in which a real pass writes them: the hub pass's role creation or message, then the [flow's](22-flow.md#the-dry-run) planned writes, then the [audit stage's](23-auditor.md#the-dry-run) effects, then the archives, then the [card archives](8-board.md#the-archive-of-a-done-card). An Idle pass of hub mode plans the audit stage's effects, the archives, and the card archives. An empty list means that a real pass over the same facts writes nothing.

| `kind` | Fields after `kind` and `issue` |
| --- | --- |
| `role-creation` | `role`, `operationId`, `agentId`, `title`, `eventId`, `workspaceId`: the creation that starts a role agent for one role event in [hub mode](21-hub-mode.md#the-dry-run), with the event's key as `operationId` |
| `message` | `agentId`, `messageId`, `operationId`: the message to the [living agent](21-hub-mode.md#living-agents) that gets the event, with the event's key as `operationId` |
| `decisions` | `role`, `operationId`, `judgmentId`, `resultUrl`, `step`: the flow's Decisions API call, with the run's key as `operationId` and `step` `judgment` |
| `label` | `label`: the approval label that the [flow](22-flow.md#the-dry-run) adds to the issue |
| `unlabel` | `label`: the stale `agent:approved` that the [drift check](22-flow.md#the-drift-check) removes from the issue |
| `admission` | `id`, `at`: a comment of the flow's [admission record](22-flow.md#the-admission-record), named by its ID, with the admission time of the record |
| `command` | `role`, `key`: the flow's [command comment](22-flow.md#commands) that starts the role, named by its key, also `@review` or `@fix` on a pull request of the issue |
| `merge` | `pullRequestId`, `head`: the pull request's node ID and the head that the [merge](22-flow.md#the-merge-rule) expects |
| `rerun` | `pullRequestId`, `head`, `branch`: the empty commit of the flow's [queued check](22-flow.md#a-queued-check) on the head of the pull request's branch |
| `retarget` | `pullRequestId`, `base`: the flow's retarget of a stacked pull request to the base branch ([the stack of a sub-issue](22-flow.md#the-stack-of-a-sub-issue)) |
| `dispatch` | `workflow`, `pullRequest`, `head`: the flow's run of the [project gate](22-flow.md#gates) workflow for the pull request's number and head |
| `issue` | `id`: a backlog issue of the [P2 triage](22-flow.md#p2-triage) |
| `triage` | `pullRequest`, `head`: the P2 triage comment of the pull request and its head |
| `question` | `questionId`, `questionKind`, `operationId`: a flow question, with the run's key as `operationId` |
| `notice` | `noticeId` |
| `closure` | `closureId`: the closure comment's ID |
| `close` | `issueId`: the node ID of the issue that the [close stage](12-delivery.md#the-close-stage) would close. `issue` is the issue that it closes: the issue itself or one of its sub-issues |
| `child`, `child-link`, `child-item`, `child-status`, `child-dependency`, `split-comment` | The [split stage's](13-splits.md#output) writes, with the parent as `issue`: `task` and `plan` for a creation, `task` and `child` for the others, and `itemId` or `blockedBy`, and `splitId` for the split comment |
| `move` | `itemId`, `from`, `to`. `issue` is the card's issue: the issue itself or one of its sub-issues |
| `retitle`, `describe` | `issueId`: the node ID of the flow's sub-issue, the `issue`, that gets the title of its subtask's heading or its new description in a later plan revision. The text is not shown |
| `unblock` | `issueId`, `blockerId`: the blocked-by relation that the flow removes from a sub-issue |
| `audit-folder` | `folder`: the [audit folder](23-auditor.md#the-dry-run) that the audit stage writes for the closed issue |
| `audit-creation` | `operationId`, `agentId`, `title`: the creation of the issue's [Auditor](23-auditor.md#the-dry-run), with the audit key as `operationId`. No prompt and no environment value |
| `audit-issue` | `title` and `repository`: a backlog issue of an ended Auditor's [report](23-auditor.md#the-outputs), and the repository of its fix's target |
| `audit-record` | The record line of the issue's audit |
| `audit-comment` | The audit comment of the issue |
| `archive` | `agentId`, `operationId`, `workspaceId`: the agent that the real pass archives, its operation key, and its own Paseo worktree that the real pass archives after the agent, or `null` |
| `card-archive` | `itemId`: the card in Done of the closed `issue` that the [card archive stage](8-board.md#the-archive-of-a-done-card) archives |

The output holds no comment body, prompt, note, API input, or key.

**Lock and restart.** A dry run takes its working directory's project lock like a real pass, and a busy lock ends it in ProjectLockFailed. A dry run from another directory, such as a worktree, neither waits for nor blocks the canonical checkout's passes, and its reads can see a real pass at work. It saves nothing, so a stop at any point leaves nothing to recover.

**Comparing two commits.** Run the dry run in a checkout of main and in a worktree with the change, close together in time, and compare the two outputs, for example with `diff`. Each difference names the issue and the identity of a write that the change adds, removes, or alters. The times always differ. A real pass between the two runs can change the facts.
