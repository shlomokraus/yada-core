# 23. The Auditor

The Auditor is a role that examines how YADA and its agents worked on an issue closed as completed with YADA's closure comment. It examines the process, not the product code.
YADA gives the Auditor every fact in an audit folder. The Auditor does not collect data itself.

This chapter describes the audit folder, the reads that supply it, and the audit stage. The stage writes the folder, starts the Auditor, and after the Auditor's run turns its report into backlog issues, one record line, and one comment.

## The audit folder

[src/audit-folder.ts](../src/audit-folder.ts) builds the files of the folder of one closed issue. `auditFolder(facts)` is pure: it reads and writes nothing, and the same facts always give the same files.

The folder of an issue is `.yada-audit` in the worktree of the [issue's workspace](21-hub-mode.md#the-workspace-of-an-issue) (`auditFolderPath(worktree)`). Without that workspace, the folder is in the worktree of the issue's [audit workspace](#the-audit-workspace). The audits root, `YADA_AUDITS` or else `~/.local/state/yada/audits` (`auditsRoot`), holds only the [records files](#the-outputs) and the [copies of reports that are not valid](#the-outputs). The folder holds a `.gitignore` with the one line `*`. Git therefore ignores every file of the folder, and the worktree's `git status` stays clean.

### The facts

| Fact | What it holds | Read with |
| --- | --- | --- |
| `repository`, `head` | The project's repository, and YADA's `HEAD` commit | |
| `admittedAt` | The time of the issue's [admission record](22-flow.md#the-admission-record) by `dispatch.agentLogin`, or `null` without one | The comments of the [candidates' read](#one-auditor-per-issue), `readIssuesComments` |
| `logins` | The owner's login, and the logins of the author app and the reviewer app, or in [login mode](17-role-prompts.md#the-logins-of-the-events) the login two times (`eventLogins`) | |
| `issues` | The closed issue first, then each of its sub-issues: GitHub's `state`, `stateReason`, and `closedAt`, and its role facts: the issue, its comments with their bodies as created, and its pull requests with their comments, reviews, and merge | [`readBoard`](3-current-state.md#reading-the-board), [`readRoleFacts`](19-role-events.md#the-read) |
| `agents` | Each agent of the issue and of its sub-issues: its Paseo state, its stored system prompt or `null`, and every entry of its timeline | [`listAgents`, `readTimelineEntries`, and `readStoredSystemPrompt`](5-paseo-contract.md#adapter) |
| `diffs` | The diff of each pull request, by its number | `readPullRequestDiff` |
| `created` | The issues that YADA's login created in the project's repository, then in `dispatch.audit.yadaRepository` when that is another repository | `listIssuesCreatedBy`, one read of each repository |
| `prompts` | Each file of YADA's `prompts/` directory, by its path in that directory | |
| `project`, `log` | The project's name, and the lines of the timer loop's logs `.yada/logs/timer-<date>.log` of the issue's days, oldest first | `readPassLog` |

`readPassLog(directory, from, to)` in [src/audit-runner.ts](../src/audit-runner.ts) reads the log file of each UTC day from the admission's day to the close's day. Without an admission, it reads only the close's day. The loop keeps its logs for 14 days, so it reads at most the 15 days up to the close. A missing file has no lines, and the audit continues. Any other failed read gives the candidate a [`faulted`](#results) result, and the candidate waits for a later pass.

`readPullRequestDiff(connection, repository, number)` in [src/github.ts](../src/github.ts) reads `GET /repos/<owner/repo>/pulls/<number>` at `GITHUB_GRAPHQL_URL` without `/graphql`, with the `Accept` header `application/vnd.github.diff`. It gives the diff text. GitHub returns HTTP 406 for the diff of a large pull request, with more than 300 files or 20,000 lines. Then the read builds the diff from `GET /repos/<owner/repo>/pulls/<number>/files?per_page=100&page=<page>`, with the `Accept` header `application/vnd.github+json`. The text starts with the line `YADA built this diff from the changed files of pull request #<number>, because GitHub returned HTTP 406 for its diff.` Each file gets a `diff --git` line, then its `---` and `+++` lines and its patch. A file without a patch, for example a binary file, gets the line `GitHub gives no patch of this file (<status>).` The read stops at a page with fewer than 100 files. GitHub lists at most 3,000 files. After 30 full pages, the text therefore ends with `GitHub lists at most 3,000 files of a pull request. This diff can be incomplete.` A failed page fails the read with `GitHub returned HTTP <status> for the files of <owner/repo>#<number>.` Another HTTP error fails the read with `GitHub returned HTTP <status> for the diff of <owner/repo>#<number>.`

### The files

`auditFolder` indents each JSON file by 2 spaces and ends it with a newline. It sorts the files by path.

| File | Contents |
| --- | --- |
| `audit.json` | `repository`, the `issue` with its URL, title, author, state, state reason, close time, and admission, its `subIssues` with the same fields without the admission, and `yada.head` |
| `timeline.json` | `events`, `steps`, and `unknown`, as below |
| `passes.txt` | The pass history of the issue and its sub-issues, as below. Without log lines, the file is empty |
| `agents/<agentId>/agent.json` | `agentId`, `role` and `issue` from the labels `yada.role` and `yada.issue`, `labels`, `model`, `effort` (Paseo's `thinkingOptionId`), `lastUsage`, `createdAt`, and `archivedAt`. A value that Paseo does not give is `null` |
| `agents/<agentId>/system-prompt.md` | The stored system prompt, or `Unknown: Paseo keeps no system prompt for agent <agentId>.` |
| `agents/<agentId>/messages.json` | Each user message of the timeline, the first message and the later ones, as `{ at, text, messageId, clientMessageId }` |
| `agents/<agentId>/timeline.json` | Every timeline entry as `{ timestamp, item }`, with each tool call's input and output |
| `github/issues/<N>.json` | The issue or sub-issue with its state, body, and comments |
| `github/pull-requests/<N>.json` | The pull request with its labels, head branch, closing issues, comments, reviews, and `merged` |
| `github/pull-requests/<N>.diff` | Its diff, or `Unknown: YADA read no diff of pull request #<N>.` |
| `github/backlog.json` | Each open issue of `created` whose body has a `<!-- yada-audit-fix:v1 ` marker, as `{ repository, number, body }`. The issues of the project's repository come first, then those of YADA's repository. Each list keeps the order of its read |
| `prompts/<path>` | A copy of each file of YADA's `prompts/`, so a finding can name a file and a line |

The audit stage adds the `.gitignore` when it writes the folder. `auditFolder` does not give it.

A pull request that the facts of more than one issue hold gets one file.

**Events.** `timeline.json` lists these timed events, oldest first. Events with the same time keep the order in which YADA adds them. That is the order of this list, with one exception. YADA adds the questions, the answers, and the close issue by issue, with each answer after its question:

1. `admission`: the issue's admission.
2. `command`: each role event of the issue and of its sub-issues at or after the admission, by the [rules of role events](19-role-events.md), once each. It has its role, its URL, and the ID of its agent or `null`.
3. `agent created`, `agent first entry`, `agent last entry`, and `agent archived` of each agent, from its `createdAt`, its first and last timeline entry, and its `archivedAt`.
4. `question`: each comment of the author app whose first line is a `yada-question:v1` marker, with its question ID. `answer`: the first later comment whose first line is `yada <id> <word>`, with the word and its author.
5. `close`: each issue with a close time.
6. `merge`: each merged pull request with its merge commit.

**Steps.** `auditSteps(repository, events, agents)` gives one step for each command, in the order of the commands: `{ issue, role, command, at, agentId, startedAt, delayMs }`. The agent of a command is the agent whose ID derives from the command's [key](18-event-input.md#starting-a-role-agent). Its start is that agent's first timeline entry. Without such an agent, the command went as a message to a [living agent](21-hub-mode.md#living-agents). Its start is then the first matching user message, in the order of the agents and then of their timelines. A matching message has the command's message ID as `messageId` or `clientMessageId`. A user message with a line that is the command's event context also counts. A command that joins a [round](19-role-events.md#the-key) has the key and the event context of its round's first event. Thus its agent is the agent of that round. `delayMs` is the time from the command to that start. Without a start, `agentId`, `startedAt`, and `delayMs` are `null`.

**Pass history.** `passHistory(lines, project, issues)` reads the [pass blocks](11-timer.md#records-and-the-log) of the project in the log lines, oldest first. The issues of a pass are the `issues` of the JSON object that the pass printed. Each line of `passes.txt` starts with the time of its pass:

- `<time> #<issue> <checkpoint> | reason: <reason> | write: <write>`: a pass that changed the checkpoint, the reason, or the write of one of the audit's issues. The reason is the issue's `flow.reason`, or else its `reason`, for example the reason of a hold that waits for a blocker. The write is `flow.write`. A value that the pass does not give is `none`. Equal passes after it give no line.
- `<time> failed pass | checkpoint: <checkpoint> | reason: <reason>`: each record line of the project with the classification `failed`, with its checkpoint and its reason.

No flow decision reads the pass history. It is an input of the Auditor's report only.

**Unknown commands.** When a comment that can start a role has no known body as created, the role events of its issue are unknown. `unknown` then holds the reason, and that issue gives no commands or steps.

### Redaction

The last step replaces each secret in every file with `[redacted]` (`redact`). The secrets are the usual forms of a GitHub token and each PEM private key, also inside a JSON string. A GitHub token is `ghp_`, `gho_`, `ghu_`, `ghs_`, or `ghr_` followed by 36 or more letters and digits, or `github_pat_` followed by 22 or more letters, digits, and underscores. Other secret forms stay in the text.

## The audit stage

In hub mode, a project with [`dispatch.roles.Auditor`](17-role-prompts.md#the-auditor) and `dispatch.audit` runs the audit stage in each `--dispatch` pass. Without one of them, the stage does nothing. A Ready pass runs it after the [flow](22-flow.md) and before the [archive stage](14-archive.md). It also runs when the hub pass has a `reason`, which skips the archive stage. An Idle pass runs it before the archive stage. The last close often leaves no admitted issue, so the Idle pass needs the stage. [src/audit.ts](../src/audit.ts) holds the pure decisions, and [src/audit-runner.ts](../src/audit-runner.ts) the reads and the writes. [src/cli.ts](../src/cli.ts) runs the stage with the pass's board read.

### Candidates

`auditCandidates(items, since, now)` gives the board items that can be audited. An item is a candidate when all of these conditions are true:

- Its issue is not a sub-issue: its `parent` is `null`.
- Its card is in Done.
- GitHub shows its issue `CLOSED` with the state reason `COMPLETED`.
- Its `closedAt` is at or after `dispatch.audit.since`, and at most 7 days before the pass time (`auditWindowMs`).
- YADA delivered it: one of its comments, written by `dispatch.agentLogin` and edited by nobody else, has a `yada-closure:v1` marker on its first line (`closedByYada` in [src/questions.ts](../src/questions.ts)).

The oldest close goes first. Equal closes keep board order. A closing keyword can make GitHub close an issue at the merge. That issue gets the closure comment after its close ([the close](22-flow.md#the-close)), so it is a candidate too. A person or the answer `done` can close an issue as completed without a merged pull request. That issue gets the closure comment of the [closed route](22-flow.md#the-closed-route), so it is a candidate too. A sub-issue gets no closure comment, so the audit of its parent covers it. Its workspace therefore does not wait for an audit. The 7-day window limits the reads of each pass, and YADA saves no list of audits.

### One Auditor per issue

`auditKey(repository, issue)` is the hex SHA-256 of `["yada.audit.v1", repository, issue]`. The agent ID and the client message ID derive from it as for a [role event](18-event-input.md#starting-a-role-agent). The same issue therefore always gives the same creation, and Paseo's receipt of its key prevents a second Auditor.

For each candidate, oldest first, the stage:

1. Takes the issue's comments from one `readIssuesComments` read of all candidates, which the stage makes before the first candidate. That read sends one `nodes(ids:)` request per 100 issues. It reads an issue with more than 100 comments with `readIssueComments`. A failed read stops the stage at the first candidate with its reason. An issue with its [audit comment](#the-outputs) (`auditCommented`), or without the closure comment, gives nothing, and the stage goes to the next candidate.
2. Finds the issue's workspace: the active workspace with the ID `issueWorkspaceId(repository, N)` and a directory, in the stage's one `listWorkspaces` result. Without it, the issue's [audit workspace](#the-audit-workspace) with a directory is the workspace. Then it looks up the audit key in Paseo. The stage opens its Paseo session only for these reads, so a pass without such an issue contacts no Paseo. A creation receipt gives the result `exists`, with the receipt's problem as its `reason` when it has one. When the run of that Auditor ended, the stage makes its [outputs](#the-outputs) from the folder in the workspace and ends. Without a workspace, the result is `skipped` instead, and the Auditor gets no outputs. Otherwise the stage goes to the next candidate.
3. After an explicit null, renders the Auditor's prompt with `readRolePrompt(project, "Auditor", roleMaxRuntime(dispatch, "Auditor"))` and builds the creation. A creation that it cannot build gives `failed` and writes nothing.
4. Without a workspace, creates the issue's [audit workspace](#the-audit-workspace) with `createWorkspace`. A refusal ends the stage with the reason `Paseo did not create the audit workspace <ID> of issue #<N>: <error>`.
5. Reads the [facts](#the-facts) of the folder, in this order:
   - YADA's `HEAD` (`readHead` in [src/git.ts](../src/git.ts))
   - `readRoleFacts` of the issue and of each sub-issue of its card
   - the project's agents of those issues, without an Auditor, with the stored system prompt and every timeline entry of each agent
   - the diff of each pull request
   - the issues that the author app's login created, in the project's repository and then in YADA's repository
   - each file of YADA's `prompts/`

   A failed read of these facts gives the candidate the result `faulted` with the `reason` of the read. The stage writes no folder for it and goes to the next candidate.

   A sub-issue's state comes from its own card. Without a card, it comes from the parent's card, without a close time.
6. Writes the folder. It removes an earlier temporary sibling `.yada-audit.tmp`, and writes the `.gitignore` first and then the files into a new one. The directories have mode 700, and the files mode 600. Then it removes an earlier folder of the issue and renames the sibling into place. A sibling that a stopped pass left also has its `.gitignore`, so git ignores it too.
7. Sends the creation with `createAgent`. The stage then ends: in a pass, it makes one start, or the outputs of one Auditor run, at most.

### The audit workspace

The issue's workspace can be gone before the audit, for example when a person archived it in Paseo. The audit then runs in a new workspace of its own. [src/issue-workspace.ts](../src/issue-workspace.ts) gives it:

| Part | Value |
| --- | --- |
| Key | `auditWorkspaceKey(repository, issue)`: the hex SHA-256 of the JSON array `["yada.audit-workspace.v1", repository, issue]` |
| ID | `auditWorkspaceId(repository, issue)`: `wks_` and the first 16 hex digits of the key |
| Creation | `auditWorkspace(configuration, issue)`: the keyed creation `{ idempotencyKey: key, workspaceId: ID, cwd: dispatch.checkout, refName: "origin/<baseBranch>", branchName: "yada/audit-<issue>", worktreeSlug: "yada-audit-<issue>" }` |

The key and the ID are not those of the issue's workspace, because Paseo keeps the receipt of the archived workspace's key. A later pass finds the audit workspace in its listing. A pass that stopped before Paseo's answer repeats the creation with the same key, and Paseo's receipt prevents a second workspace. A dry run creates no workspace. It plans the folder in the directory that Paseo would give: `worktreePath(root, repoRoot, "yada/audit-<issue>")`, as for the [issue's workspace](21-hub-mode.md#the-workspace-of-an-issue). The archive stage archives the audit workspace by the rules of the issue's workspace.

The stage ignores the project's capacity, and [hub mode's capacity](21-hub-mode.md#the-pass) counts no Auditor. A running Auditor also holds back no role event of its issue.

### The creation

`auditCreation` gives the Auditor's creation (#110 C-1):

| Field | Value |
| --- | --- |
| `idempotencyKey`, `agentId`, `clientMessageId` | The audit key and the IDs that derive from it |
| `provider`, `model`, `modeId`, `thinkingOptionId` | From `dispatch.roles.Auditor` |
| `cwd`, `workspaceId` | The directory of the issue's worktree, and the ID of the issue's workspace. The Auditor is therefore in the issue's entry of the Paseo client, as the issue's role agents are. Without the issue's workspace, they are the directory and the ID of the [audit workspace](#the-audit-workspace). The creation has no worktree and no `mcpServers`, so Paseo makes no workspace and no project |
| `systemPrompt` | The rendered Auditor prompt |
| `initialPrompt` | `Audit folder: <folder>`, the `.yada-audit` folder in the worktree, then on the next line `Brief: audit the process of issue #<N> of <owner/repo>, closed as completed at <closedAt>. Write your report to <folder>/report.json.`, then on the next line `Check command: node <YADA root>/src/audit-check-cli.ts <folder>/report.json` (the [check command](#the-check-command)) |
| `labels` | `yada.project`, `yada.issue`, `yada.key` (the audit key), and `yada.role` = `Auditor` |
| `title` | `<PROJECT> #<N> Auditor` |
| `env` | The [agent's environment](17-role-prompts.md#the-agents-environment) with the token of the role's `github` setting |

### The outputs

The run of an Auditor ended in one of these conditions:

- Paseo's receipt shows a failed creation.
- The listing of the agents with its `yada.key` does not have the agent, or has it archived.
- The agent does not run by the [capacity's rule](21-hub-mode.md#the-pass).

A receipt with another problem, such as a creation that is still pending, waits. [src/audit.ts](../src/audit.ts) decides each output, and [src/audit-runner.ts](../src/audit-runner.ts) reads its facts and makes it.

**The facts.** The stage reads these facts in this order:

1. The admission from the folder's `audit.json`, the `steps` from its `timeline.json`, and the role of each agent from `agents/<agentId>/agent.json`.
2. The report. `auditReport` reads `report.json` of the folder. A failed creation gives `Paseo creation failed: <error>`, and a missing file gives `the Auditor wrote no report.json`. These reasons, and that of a report that is not valid, tell why the run has no valid report. Before the record line and the comment, the stage copies a `report.json` that is not valid to the audits root (`keptReportPath`). The copy is `<owner>-<name>-<N>-invalid.json`, for example `example-org-widget-app-1711-invalid.json`. It writes a temporary sibling `.tmp` with mode 600 and renames it into place. The comment is the last output, and the archive of the workspace comes only after it, so the copy stays after the archive. The name comes from the repository and the issue, so a repeated pass writes the same file. A dry run copies nothing. A failed copy ends the stage with its reason, and the outputs wait.
3. The issues that the author app's login created, with one `listIssuesCreatedBy` read of each repository: the project's repository first, then `dispatch.audit.yadaRepository` when that is another repository. Each read asks only for the issues changed since the close that the folder's `audit.json` records, or else since its admission. Each fix issue of the outputs is created after that close, so these issues hold it, in fewer pages (#405). The stage writes the folder once, so this time does not move when the issue is reopened and closed again (#412 review).
4. The records file.

A failed read ends the stage with its `reason`. The outputs then wait for a later pass.

**The report.** `auditReport` checks each field of the Auditor's [report](17-role-prompts.md#the-auditor):

- `version` is 1.
- `summary` is a text that is not empty, of 600 characters or less.
- Each agent item has an `agentId` and a `brief` of `done` or `drifted`. Its `time` items have a `ms` of 0 or more.
- Each prompt fault has a known `kind`, a `file`, and a `line` of 1 or more.
- Each bottleneck has a `title`, an `evidence`, and a `fix` with a `title`, a `body`, and a `kind` of `bug` or `enhancement`. The `target` of a fix is `project` or `yada`. A fix without a `target` is a `project` fix, so a report of an earlier prompt stays valid.

The first field that is not valid gives the reason, for example `report.json has no valid bottlenecks[1]`. A valid report keeps its first 5 bottlenecks.

**The order.** `auditOutput` gives the next output:

1. A backlog issue for the first fix without an issue. One issue per pass.
2. The record line.
3. The audit comment.

A run without a valid report gives only the record line, with the reason, and the failure comment. A pass writes the record line, and then posts the comment after a fresh read of the issue's comments. Before the first GitHub write of a pass, YADA reads the token's login once. A token of another login than `dispatch.agentLogin` writes nothing, and the write is `failed` with `GH_TOKEN acts as <login>, not dispatch.agentLogin <agentLogin>.`

**Backlog issues.** A `project` fix goes to the project's repository, and a `yada` fix goes to `dispatch.audit.yadaRepository`.

```text
🤖 **YADA**

## Observed behavior

<bottleneck title>

<evidence>

## Expected behavior

<fix body>

## Found in

The audit of <owner/name>#<N> by the Auditor run <agentId>.

<marker>
```

YADA removes each `<!--` and `-->` from the report's text before it writes it, and removes the spaces at its ends. A title and the summary become one line.

**The record line.** The records file `<audits root>/<project>.jsonl` has one JSON line per issue (`recordsText`). An issue has its line when a line of the file is a JSON object with its `issue` (`recordedIssues`). YADA writes the file again as a temporary sibling `<project>.jsonl.tmp` with mode 600, and renames it into place. The line:

| Field | Value |
| --- | --- |
| `issue`, `agentId` | The closed issue and its Auditor |
| `admittedAt`, `closedAt`, `durationMs` | The admission, the close, and the time between them, or `null` without an admission |
| `steps` | The steps of the folder's `timeline.json` |
| `wasted` | The number of wasted calls of each role, most first, then by role. An agent of the report that the folder does not have does not count |
| `findings` | The number of `drifted` agents, of prompt faults, and of bottlenecks, or `null` without a valid report |
| `fixes` | The backlog issues as `<owner/name>#<number>`, in the order of the bottlenecks, each one time |
| `failure` | The reason why the run has no valid report, or `null` |

**The audit comment.** An issue has its audit comment when a comment of the agent login, edited by nobody else, has the last line `<!-- yada-audit:v1 {"issue":<N>} -->`. YADA posts it with `addComment`:

```text
🤖 **YADA**

Audit of #<N> by the Auditor: <summary>

- Time from admission to close: <duration>, in <n> steps.
- Longest delay from a command to its agent's start: <Role>, <command url>, <duration>.
- Wasted tool calls: <Role> <n>, <Role> <n>.
- Fixes for the backlog: <owner/name>#<a>, <owner/name>#<b>.

<!-- yada-audit:v1 {"issue":<N>} -->
```

A duration has hours, minutes, and seconds without the parts that are 0, for example `2 h 5 s` or `2 min 5 s`. With one step, the first line says `in 1 step`. Without an admission, the time is `unknown`. Without a step that has a delay, the delay line says `unknown.`. Without a wasted call or a fix, its line says `None.`. A run without a valid report gets this comment:

```text
🤖 **YADA**

Audit of #<N>: the Auditor run <agentId> ended without a valid report: <reason>.[ YADA kept the report in <copy>.]

<!-- yada-audit:v1 {"issue":<N>} -->
```

The part in brackets is there only when the stage kept a copy of the report. `<copy>` is the copy's path.

### The check command

The check command is `node src/audit-check-cli.ts <report.json>` ([src/audit-check-cli.ts](../src/audit-check-cli.ts)). It runs `auditReport`, the check of [the report](#the-outputs), on one file. A valid report prints `report.json is valid.` and exits with status 0. A report that is not valid prints its first fault on stderr, for example `report.json has no valid agents[0].`, and exits with status 1. A file that cannot be read prints `Cannot read <file>.`, and a call without exactly one file prints the usage. Both exit with status 1. The Auditor's first message names the command with the absolute path in YADA's root, and the Auditor runs it until its report passes ([the Auditor](17-role-prompts.md#the-auditor)). [test/audit-check-cli.test.ts](../test/audit-check-cli.test.ts) runs it as a process on a valid report, on a report with two faults, on text that is not JSON, on a missing file, and with no file or two files.

### Results

The stage adds the field `audit` to the printed state, with `results` and a `reason` when it has either:

```text
"audit": {
  "results": [
    { "issue": 110, "operationId": "<64 hex characters>", "agentId": "<version 5 UUID>", "folder": "/srv/agent/.paseo/worktrees/<hash>/yada-workspace-110/.yada-audit", "start": "created" }
  ]
}
```

| `start` | Meaning |
| --- | --- |
| `exists` | Paseo has a creation for the audit key. `folder` is `null` when Paseo lists no workspace of the issue |
| `skipped` | The Auditor's run ended, and Paseo lists no workspace of the issue, so the run gets no outputs. `folder` is `null`. It is not a failure |
| `created` | This pass created the Auditor, and the receipt is complete |
| `planned` | A dry run planned the folder and the creation |
| `failed` | The creation could not be built, or Paseo's receipt shows a failed creation |
| `faulted` | The read of the [facts](#the-facts) of the folder failed, with the `reason`. The stage wrote no folder and created no Auditor, and the next pass tries again. It is not a failure of the pass |
| `uncertain` | The workspace listing or the lookup failed, with `folder` `null`, or Paseo gave no complete receipt for the creation. The next pass's lookup decides |

An `exists` result whose Auditor run ended adds `outputs`, this pass's writes in order. Each write has `write` (`issue`, `record`, or `comment`) and `result`. The results:

- `created`: the new issue, with its `url`.
- `written`: the record line.
- `posted`: the comment, with its `url`.
- `planned`: a write of a dry run. A planned issue has its `title` and its `repository`.
- `failed`: a failed write, with its `reason`.

A failed read of the facts of a folder gives a `faulted` result with its `reason`, and the stage continues with the next candidate. Any other failed read ends the stage with the `reason` `Cannot audit issue #<N>: <reason>`, writes no folder after it, and creates nothing. The candidate waits for a later pass. A failed lookup or listing of the workspaces gives an `uncertain` result without a `reason`. A failed listing of the Auditor gives an `exists` result and the `reason`. A sub-issue list that the board read cuts short fails the read with `GitHub has more sub-issues of #<N> than the board read shows.` A `reason`, a `failed` or `uncertain` result, or a `failed` output, makes the pass [exit](6-dispatch.md#the-command) with status 1, also in an Idle pass. A dry run exits with status 0 all the same. The [timer's](11-timer.md) failure summary then names the audit.

### The dry run

A dry run makes the same reads and writes nothing. Its start or its outputs are `planned`. It also checks the token's login, so a token of another login makes a planned issue or comment `failed`. Its `effects` list the planned outputs, then the folder and the creation, after the flow's writes and before the planned archives:

```text
{ "kind": "audit-folder", "issue": 110, "folder": "/srv/agent/.paseo/worktrees/<hash>/yada-workspace-110/.yada-audit" }
{ "kind": "audit-creation", "issue": 110, "operationId": "<64 hex characters>", "agentId": "<version 5 UUID>", "title": "YADA #110 Auditor" }
```

The planned outputs are `{ "kind": "audit-issue", "issue": 110, "title": "[agent-audit] <fix title>", "repository": "<owner/name>" }`, `{ "kind": "audit-record", "issue": 110 }`, and `{ "kind": "audit-comment", "issue": 110 }`.

### The archive of an Auditor

The [archive stage](14-archive.md#role-agents) archives an Auditor only past its own [run limits](21-hub-mode.md#run-limits-and-archives): the `idleTimeout` and `maxRuntime` of `dispatch.roles.Auditor`, or else hub mode's defaults. Its issue's card in Done does not make it a candidate.

The Auditor runs in its issue's workspace and writes its report into the audit folder there. The outputs read that folder after the Auditor's run ended. The workspace must therefore stay until the audit comment, the last output, exists. A closing keyword can make GitHub close the issue at the merge, before YADA's closure comment. The workspace must then stay until that comment and the audit. The stage classifies every candidate from its one comment read, before its loop. Thus the lists also hold the candidates that the loop does not reach. The stage state has `unaudited`: the candidates with the audit comment. A candidate without the closure comment is not in it. It has `unclosed`: the candidates without the audit comment and without YADA's closure comment. A failed read leaves both lists empty. `auditedIssues(items, since, now, state)` gives the issues whose workspace waits: the [candidates](#candidates) of the pass without those in `unaudited`. The archive stage gets these issues as `audited`, and does not archive the workspace of such an issue ([role agents](14-archive.md#role-agents)). After the audit comment, the next pass archives the workspace. Paseo then archives the Auditor with it and removes the worktree, also the audit folder in it. A closed issue whose close is more than 7 days before the pass does not wait. The audit workspace follows the same rules.
`auditWaits(items, since, now, state)` in [src/audit.ts](../src/audit.ts) gives the issues whose card waits for their audit. These are the candidates without those in `unaudited` and `unclosed`, or every candidate when the stage did not run. The [card archive stage](8-board.md#the-archive-of-a-done-card) keeps the card of such an issue in Done.

### Restart

The stage saves nothing. A pass that stopped after the folder write and before the creation leaves a folder without an Auditor. The next pass's lookup answers null again, so it writes the folder again and sends the creation. A pass that stopped after the creation leaves its receipt, so the next pass finds `exists` and writes nothing while the Auditor runs. The stage creates a workspace only with the audit workspace's keyed creation, so a restart cannot make a second one. The workspace waits for its audit from the board, the comments, and Paseo's listings of each pass, so a restart keeps it.

Each pass finds the earlier outputs again from their facts. A backlog issue has its marker, and so does the comment. The record line is in the records file. A pass can stop after a write, or lose GitHub's answer to it. The next pass then finds the write and makes the next output, so it repeats no write. A stop during the write of the records file leaves the earlier file or its temporary sibling.

## Tests

[test/audit-folder.test.ts](../test/audit-folder.test.ts) gives the facts of an issue with a sub-issue, three agents, a question, an answer, and a merge. It compares each file of the folder exactly. `backlog.json` lists the open marked issues of both repositories, the project's repository first, and no closed or unmarked issue. It also checks `passes.txt` from two log parts. Equal passes give one line, and a change gives a new line. A failed pass of the project shows, and the passes of another project do not. Without log lines, the file is empty.
[test/audit.test.ts](../test/audit.test.ts) checks the audit key, each condition of a candidate and its boundaries, a sub-issue that is no candidate, the closure comment, and the creation in the issue's workspace. It also uses a fake Paseo and a fake GitHub. With them, it checks these results:

- A candidate gets one creation in its issue's listed workspace while running agents fill the capacity.
- The folder's `passes.txt` holds the passes of the close's day from the timer logs. Without a log file, it is empty, and the audit continues.
- The first message names the folder. The stage creates no workspace, and `git status` of the worktree stays clean.
- A pass with the receipt writes and creates nothing. An issue without YADA's closure comment gives nothing, and its workspace waits.
- GitHub closes an issue at the merge. The next pass archives nothing. The closure comment follows, and the audit starts in the issue's workspace.
- An issue without a listed workspace gets its audit workspace and its Auditor in it. A later pass creates neither again, a dry run plans the folder, and a refused workspace creation ends the stage with its reason.
- The dry run, a failed read, the issues that wait for their audit, the report, and the exit status.
- A failed read of the facts of one candidate gives it a `faulted` result with the reason and no folder. The next candidate gets its Auditor, and the pass does not fail.

It also checks the check command in the first message. It checks the name of the copy of a report that is not valid, and the failure comment that names the copy. It also checks the report reader and the order of the outputs. It checks the backlog issues, the record line, both comments, and the records file. A `yada` fix goes to YADA's repository with `yada-lesson` and the marker that names the project's repository. In YADA's own project, it keeps the marker of the project's repository. A fix without a `target` is a `project` fix, and another value makes the report not valid.
[test/audit-runner.test.ts](../test/audit-runner.test.ts) runs the outputs against a fake Paseo and a fake GitHub. It checks that two fixes give two backlog issues with `agent:backlog`, then the record line, then one comment. It checks that YADA sends no project mutation, and that a restart after each write repeats none. A report with a `yada` fix and a `project` fix files each in its repository once, also after a lost answer and a repeated pass. Each pass reads the created issues of each repository once. It also checks a running Auditor, the dry run, a run without a valid report, a failed creation, and a token of another login. A report that is not valid gets its copy in the audits root before the comment, also again after a repeated pass, and the comment names it. A missing report, a failed creation, and a dry run give no copy. An ended Auditor without a listed workspace gets no outputs. It checks that `readPassLog` reads the days from the admission to the close, at most 15, and that a missing file gives no lines.
[test/archive.test.ts](../test/archive.test.ts) checks the workspace of a closed issue that waits for its audit. The workspace stays without its Auditor, while its Auditor runs, and after its Auditor ended. It goes when the audit no longer waits. The audit workspace follows the same rules.
