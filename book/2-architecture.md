# 2. Architecture

## Shape

YADA has a pure core and a thin shell.
The core validates configuration, admits issues, and selects first steps.
The shell checks command arguments, performs input and output, and drives the transitions.

```mermaid
flowchart LR
    CLI["Command<br/>src/cli.ts"] -- "start / step" --> Core["Tracker<br/>src/startup.ts"]
    Core -- "state + actions" --> CLI
    CLI -- AcquireProjectLock --> Lock["Project lock<br/>src/lock.ts + flock(2)"]
    CLI -- ReadProjectConfig --> Files["projects/&lt;name&gt;/config.json"]
    CLI -- ReadBoard --> Adapter["GitHub reader<br/>src/github.ts"]
    Adapter -- GraphQL --> GitHub[(GitHub)]
    CLI -- "--dispatch in hub mode: admitted issues" --> HubRunner["Hub runner<br/>src/hub-runner.ts"]
    HubRunner -- "hubEvents / hubPass" --> Hub["Hub planner<br/>src/hub.ts"]
    HubRunner -- "role facts" --> Adapter
    HubRunner -- "lookup / list / timeline / create / message" --> Paseo["Paseo adapter<br/>src/paseo.ts"]
    HubRunner -- "mayHang / hungToolCall / permissionWait" --> RunEnd["Run rules<br/>src/run-end.ts"]
    CLI -- "hub pass and its reads" --> FlowRunner["Flow runner<br/>src/flow-runner.ts"]
    FlowRunner -- "flowStep / runState" --> Flow["Flow<br/>src/flow.ts"]
    Flow -- "questions and answers" --> Questions["Question rules<br/>src/questions.ts"]
    Flow -- "rulesets, records" --> Rules["Judgment rules<br/>src/judgment.ts, src/hub-judgments.ts"]
    Flow -- "isRunning / inIdleGrace" --> RunEnd
    FlowRunner -- "comments / label events / label / subtask pull requests / merge" --> Adapter
    FlowRunner -- "one call" --> Decisions["Decisions adapter<br/>src/decisions.ts"]
    Decisions -- HTTPS --> OpenAI[(Decisions API)]
    FlowRunner -- "runPosts" --> Poster["Comment runner<br/>src/comment-runner.ts"]
    Poster -- "projectComments / stepComments" --> Posting["Comment posts<br/>src/comments.ts"]
    Poster -- "comment read / login read / comment post" --> Adapter
    FlowRunner -- "runCloses" --> Closer["Close runner<br/>src/close-runner.ts"]
    Closer -- "projectCloses / stepCloses" --> Closing["Close stage<br/>src/close.ts"]
    Closer -- "issue state read / close" --> Adapter
    FlowRunner -- "runSplits" --> Splitter["Split runner<br/>src/split-runner.ts"]
    Splitter -- "projectSplits / stepSplits" --> Splitting["Split stage<br/>src/split.ts"]
    Splitter -- "login, listing, repository ID, comment read / issue, sub-issue, card, Status, blocked-by, comment" --> Adapter
    FlowRunner -- "runColumns" --> Mover["Board runner<br/>src/board-runner.ts"]
    Mover -- "projectColumns / stepColumns" --> Projection["Board projection<br/>src/board.ts"]
    Mover -- "card read / card move / card archive" --> Adapter
    CLI -- "hub mode: card archive" --> Mover
    Mover -- "listings for the card archive" --> Paseo
    Paseo -- WebSocket --> Daemon[(Paseo daemon)]
    CLI -- "--dispatch: Done issues, approved roles, hung agents" --> Archiver["Archive runner<br/>src/archive-runner.ts"]
    Archiver -- "startArchive / stepArchive" --> Archiving["Archive stage<br/>src/archive.ts"]
    Archiver -- "listings / archives" --> Paseo
    CLI -- "hub mode: board items" --> Auditing["Audit runner<br/>src/audit-runner.ts"]
    Auditing -- "candidates / creation / outputs" --> AuditRules["Audit stage<br/>src/audit.ts, src/audit-folder.ts"]
    Auditing -- "lookup / creation / timelines" --> Paseo
    Auditing -- "comments / diffs / issues" --> Adapter
    CLI -- "--dry-run: final states" --> DryRun["Dry-run report and guards<br/>src/dry-run.ts"]
    CLI -- "JSON + exit status" --> Out[stdout]
```

The [timer](11-timer.md) is a second entry point with the same shape. [src/timer-cli.ts](../src/timer-cli.ts) and [src/timer-runner.ts](../src/timer-runner.ts) update the checkout, run the command above as a child process for each project, read the previous records from the log, and make the incident reads and writes. [src/timer.ts](../src/timer.ts) and [src/incident.ts](../src/incident.ts) decide the classification, the fold, and the incident writes. The loop, [src/timer-loop-cli.ts](../src/timer-loop-cli.ts) with [src/timer-loop-runner.ts](../src/timer-loop-runner.ts), starts that round about every 60 seconds under the round limit, appends its output to the day's log, and alerts the owner about a round without a log line. [src/timer-loop.ts](../src/timer-loop.ts) decides the next round's delay, the log files, the silence of a round, and the loop's lines. [src/timer-control-cli.ts](../src/timer-control-cli.ts) with [src/timer-control-runner.ts](../src/timer-control-runner.ts) and [src/timer-control.ts](../src/timer-control.ts) reports and stops that loop.

## Design principles

Two design principles in [FLOW.md](../FLOW.md) control each design decision:

- [Restart at any point](../FLOW.md#design-principle-restart-at-any-point): a run can stop at any point, and the next run recovers without corrupt state.
- [A state machine, not an event processor](../FLOW.md#design-principle-a-state-machine-not-an-event-processor): each pass reads the current state and acts on it. YADA reads the state, never the history. A pass can use a cache of the state, such as the [read cache](21-hub-mode.md#the-read-cache), only when a change key shows no change. A new decision must not read GitHub timeline events to find a past state, because these events can be late or missing. A fact from the past, such as the brief text at the admission, must become a record of YADA when YADA first sees it. An exception needs a written reason in the plan, and a test for a late event and for a missing event.

[test/state-reads.test.ts](../test/state-reads.test.ts) holds the list of the timeline reads in `src/*.ts`: each `itemTypes:` selection, by its file and its item types, with its count. A new selection fails that test until the list holds it with its reason.

The admission obeys this rule. The card's column admits an issue, and YADA's [admission record](22-flow.md#the-admission-record) holds the admission time, the route labels, and the issue text. YADA reads no Status change events and no title change events, and the route does not come from label events. The list holds only the timeline reads of E-1 and E-2.

Three reads are exceptions, each with a written reason. Each one has tests for a late event or version, and for a missing one:

- **E-1, the cross-references (T-5).** These events show which pull requests mention the issue now, not a past state. `readRoleFacts` and `readSubtaskPullRequests` read them. GitHub can add a cross-reference many minutes late. Thus both reads also take each pull request whose head branch starts with `yada/issue-<N>-` from the pass's [branch list](19-role-events.md#the-branch-list). The head branch is a current fact of the pull request. A pull request without both facts gives no merge and no close. The run of the Worker decides, and a run that ended without a pull request asks the owner. When GitHub shows the cross-reference, the next pass goes on.
- **E-2, the approval label events (T-2, T-3).** The newest label event shows who added an approval label, and when. This is a trust boundary, because the Product and the Architect tokens can also add labels. A label counts only while the issue has it now, by the issue's current labels (`labelState` in [src/flow.ts](../src/flow.ts)). A label that the author app added counts also before the output's GitHub time when YADA's recorded judgment of that output passed ([the spec gate](22-flow.md#the-spec-gate)). A label without a fresh event does not count, and the issue waits. A fresh event of a label that the issue does not have now does not count. Unknown current labels approve nothing. So a late or missing event never approves.
- **E-3, the edit versions.** The edit history shows who wrote a text that YADA acts on. This is a trust boundary. `ownedBody` in [src/request.ts](../src/request.ts) takes YADA's newest description of a sub-issue from the body versions. The role facts take a comment as created from its first version. A missing version gives a wait, never a start on the text of another account. When GitHub shows the version, the next pass goes on.

## Layers

YADA has five layers. [test/boundary.ts](../test/boundary.ts) gives the layer of each path (`layerOf`). The path alone sets the layer. A new project needs no list, and the layer of a pack path does not depend on the installed packs.

| Layer | Paths | Contents |
| --- | --- | --- |
| Core | Each `.ts` file under `src/`, at each depth, that is not an adapter | The pure decisions. The core gets the facts and the time as inputs, and gives a state and actions |
| Shared adapters | `cli.ts`, `*-cli.ts`, and `*-runner.ts` under `src/`, and the modules of `adapterModules` in [test/boundary.ts](../test/boundary.ts) | The input and the output: GitHub, Paseo, git, the files, the processes, and the clock |
| Project packs | `projects/<name>/` without its `config.json`, and `projects/<name>/prompts/`. Only packs use these paths, also a pack that the checkout does not have | The [hook](22-flow.md#hooks) commands and the [gate](22-flow.md#gates) modules of one project, and its prompt values, blocks, and templates |
| Tracked project policy | `projects/<name>/config.json` | The rules of one project that git tracks: its repository, board, logins, roles, gates, and hooks. Today it also holds host locations, at the keys of `hostLocationKeys` only |
| Local override | The [environment](#environment), the files that git ignores, `projects/<name>/config.local.json` ([the local override](3-current-state.md#the-local-override)) and `yada.local.json` ([the host file](11-timer.md#the-host-file)), and the files outside the repository, for example the settings files of the hooks and the key files | The values of one host: its host locations and its choice of the timer's projects. They are not in the repository |

Host locations include the checkout, key files, and local hook command paths. Keep changes specific to a machine in the ignored [local override](3-current-state.md#the-local-override).

Put pack tests in `projects/<name>/test/*.test.ts` and role snapshots in `projects/<name>/test/fixtures/role-prompts/`. Shared tests use synthetic inputs. `npm test` discovers both sets.

**The one-way rule.** The core does not know a project. `boundaryFindings` in [test/boundary.ts](../test/boundary.ts) reads each code file of `src/`, `projects/`, `prompts/`, and `test/` without its comments, and each `projects/<name>/config.json`. It gives a finding for each break of these rules, with the number of breaks:

| Rule | The rule |
| --- | --- |
| `core-io` | A core module imports no values of a node built-in other than `node:crypto` and `node:path`. The name of a built-in counts with or without `node:` (`builtinName`, with `isBuiltin` of `node:module`). An import of types only is no finding. It does not use `fetch`, `WebSocket`, `process`, `Date.now()`, `new Date()`, `Math.random()`, `setTimeout`, `setInterval`, or `console` |
| `core-adapter` | A core module imports only the types of an adapter, with `import type` or `type` names. The finding names each value that the core imports |
| `core-pack-import` | A core or adapter module imports nothing from a pack path, from the tracked policy, or from `test/`. This is also true when the checkout does not have the pack |
| `core-project-reference` | The code of a core or adapter module does not refer to a project by its ID. `projectReferences` finds these references. A project folder is `projects/<id>` in a string, or `"projects", "<id>"`. A selection is `projectName: "<id>"`, a comparison of a `project` or `projectName` variable with `"<id>"`, or a string in a list whose name ends with `Projects`. A lookup is also a reference: a call with `"<id>"` of a function whose first parameter is `project` or `projectName` (`projectFunctions`). Each use counts. Other strings do not count, so a pack with an ordinary name, such as `tools` or `api`, adds no finding |
| `pack-import` | The code of a pack imports only node built-ins, the files of its own pack, and, with `import type`, the published contracts in `publishedContracts`: `src/gate.ts` and `src/startup.ts`. A hook gets its input as JSON on its standard input ([hooks](22-flow.md#hooks)) |
| `gate-io` | A [gate](22-flow.md#gates) module, each file under `projects/*/gates/`, and each file of its pack that it imports, also through other files, does no input or output. It imports no values of a node built-in other than `node:crypto` and `node:path`, does not use the globals of `core-io`, and has no `import(`, `eval(`, `require(`, or `Function(` call (`gateClosure`). A hook is not under this rule |
| `test-pack-scope` | Only tests under `projects/<name>/test/` can import that pack’s modules, test helpers or policy. A filename prefix grants no access. |
| `policy-host-location` | The tracked policy holds a host location (a path that starts with `/`, `~/`, or a drive) only at a key of `hostLocationKeys` |

`npm test` runs [test/boundary.test.ts](../test/boundary.test.ts). `exceptionCheck` compares the findings of the repository with the list of exceptions. Each exception has its rule, its file, its detail, and its exact count. The test fails for a finding that the list does not hold. A second use or a new imported value in a file with an exception is such a finding. It also fails for an exception that applies but that the code does not have now. An exception applies when its file exists. The findings do not depend on the installed packs. The test also runs the repository without its packs, with each pack alone, and with a new pack named `tools`, `api`, or `release`. A new exception needs a written reason, the responsible role, and a removal task on the list. The responsible role of each exception is the core maintainer. The list has no `core-adapter` exception: the pure helpers `worktreeSlug`, `roleEnvironment`, and `hubMcpConfig` are in the core modules [src/worktree-slug.ts](../src/worktree-slug.ts), [src/agent-environment.ts](../src/agent-environment.ts), and [src/hub-mcp-config.ts](../src/hub-mcp-config.ts). There are no current exceptions.

**The parity baselines.** [test/parity-profiles.ts](../test/parity-profiles.ts) gives the facts of one issue in five scenarios: `admitted`, `worker-running`, `review-approved`, `check-failed`, and `notice-posted`. It does this for three neutral profiles:

- `neutral`: GitHub Apps, no required check, no human merge, and no hook. This is a project without a pack and without an extra gate.
- `app`: GitHub Apps and one required check of a trusted app.
- `login`: one login for each role, a human merge with two human gates, and one hook on `review-ready`.

[test/parity-baselines.test.ts](../test/parity-baselines.test.ts) compares the step and the cards of `flowStep` and `flowCards` in each scenario with [test/fixtures/parity/baselines.json](../test/fixtures/parity/baselines.json). The step includes the actions, the notices, and the markers. The test also runs the profiles of two projects in one process, in each order, and gets the same steps. After a deliberate change of the flow, `node test/parity-profiles.ts --write` writes the file again. Its diff shows the changed decisions.

## The startup state machine contract

```ts
start(projectName: string): Transition
step(state: StartupState, input: StartupInput): Transition
type Transition = Readonly<{ state: StartupState; actions: readonly StartupAction[] }>
```

- `start` and `step` are pure. They read no files, call no services, and do not change their arguments.
- Lock acquisition, configuration, and board-read failures become states with a `reason`. The command catches these errors and sends failure inputs to the core.
- Each action produces exactly one input. The shell gives that input to `step`.
- `step` throws `Startup cannot accept <input> at <position>.` when the state does not accept the input. This is a programming error, not a runtime outcome.

## States

```mermaid
stateDiagram-v2
    [*] --> AcquireProjectLock: start, valid name
    AcquireProjectLock --> LoadProject: ProjectLockAcquired
    AcquireProjectLock --> ProjectLockFailed: ProjectLockFailed
    [*] --> ProjectLoadFailed: start, invalid name
    LoadProject --> ProjectLoaded: ProjectConfigRead, valid
    LoadProject --> ProjectLoadFailed: ProjectConfigRead invalid, or ProjectConfigReadFailed
    ProjectLoaded --> Ready: BoardRead, admitted issues found
    ProjectLoaded --> Idle: BoardRead, no admitted issue
    ProjectLoaded --> BoardReadFailed: BoardReadFailed
    ProjectLoaded --> ProjectLoadFailed: BoardRead, a workflow that the board check refuses
    Ready --> [*]
    Idle --> [*]
    ProjectLockFailed --> [*]
    ProjectLoadFailed --> [*]
    BoardReadFailed --> [*]
```

| State | `phase` / `checkpoint` | Other fields | Actions on entry |
| --- | --- | --- | --- |
| AcquireProjectLock | Startup / AcquireProjectLock | `projectName` | `AcquireProjectLock { projectName }` |
| ProjectLockFailed | Startup / ProjectLockFailed | `projectName`, `reason` | None |
| LoadProject | Startup / LoadProject | `projectName` | `ReadProjectConfig { projectName }` |
| ProjectLoaded | Startup / ProjectLoaded | `projectName`, `configuration` | `ReadBoard { repository, project }` |
| ProjectLoadFailed | Startup / ProjectLoadFailed | `projectName`, `reason` | None |
| BoardReadFailed | Startup / BoardReadFailed | `projectName`, `reason` | None |
| Idle | Idle | `projectName` | None |
| Ready | Ready | `projectName`, `issues: { issue, parent, issueId, itemId, status, agents? }[]`, `board`, `done` | None |

Startup Ready holds the entries `{ issue, parent, issueId, itemId, status, agents? }` of the [admitted](3-current-state.md#admission) issues. `parent` is the parent issue's number, or `null`. `issueId` is the issue's node ID. `itemId` and `status` identify its card and its Status. `agents`, present only when the card chooses one, holds its [agent choices](3-current-state.md#agent-choices). The admission time and the [first step](3-current-state.md#first-step) come from the issue's admission record, not from the board read. `ReadyState<I>` is generic in its entries.
It also keeps the `board` metadata from the board read, and `done`, the numbers of the issues whose card's Status is Done, in board order, admitted or not. The [archive stage](14-archive.md#which-agents) archives their agents.
A default run prints Ready. A `--dispatch` pass of hub mode uses these entries and the loaded configuration for its [pass](21-hub-mode.md#the-pass).

## Actions and inputs

| Action | Performed by | Success input | Failure input |
| --- | --- | --- | --- |
| `AcquireProjectLock { projectName }` | `acquireProjectLock` in [src/lock.ts](../src/lock.ts) | `ProjectLockAcquired` | `ProjectLockFailed { reason }` |
| `ReadProjectConfig { projectName }` | `readFile` of `projects/<name>/config.json` in [src/cli.ts](../src/cli.ts) | `ProjectConfigRead { contents }` | `ProjectConfigReadFailed` |
| `ReadBoard { repository, project }` | `readBoard` in [src/github.ts](../src/github.ts) | `BoardRead { items, board, workflows }` | `BoardReadFailed { reason }` |

`BoardRead` carries one `BoardItem` per repository issue with a card on the board, the board's metadata, and the board's workflows for the [board check](3-current-state.md#the-board-check):

```ts
type BoardItem = {
  issue: number;            // issue number
  issueId: string;          // the issue's GraphQL node ID
  itemId: string;           // the node ID of the issue's card on this board
  status: string | null;    // the card's Status option name
  labels: readonly string[];
  parent: number | null;    // parent issue number
  // Its native sub-issues and the issues that natively block it, each with its state; null when GitHub has more than 50
  subIssues: { number: number; state: "OPEN" | "CLOSED"; stateReason: string | null; id: string; author: string | null; firstLine: string }[] | null;
  // repository: the owner/name of a blocker of another repository, absent for one of the project's repository
  blockedBy: { number: number; state: "OPEN" | "CLOSED"; stateReason: string | null; repository?: string }[] | null;
  fields?: Record<string, string>; // the card's single-select values other than Status, by field name; absent without one
};

type BoardMetadata = {
  projectId: string;        // the board's node ID
  // The single-select field named Status, or null when the board has none
  status: { fieldId: string; options: { id: string; name: string }[] } | null;
};

type BoardWorkflows = {
  totalCount: number;       // the number of workflows that the board has
  nodes: { name: string; enabled: boolean }[]; // the first 20 workflows
};
```

## One run

1. The command accepts exactly `start <project>`, `start <project> --dispatch`, or `start <project> --dispatch --dry-run`. Anything else prints `Usage: node src/cli.ts start <project> [--dispatch [--dry-run]]` on stderr and exits with status 1.
2. It calls `start`, then repeats: perform the first queued action, give its input to `step`, and queue the new actions. It stops when no action remains.
3. The first action for a valid project name acquires an exclusive lock. A busy or unusable lock ends the pass before any configuration or GitHub read.
4. On Ready, a default run ends. A `--dispatch` pass of a project with `dispatch.hub` runs [hub mode](21-hub-mode.md) under the same lock: the hub runner starts at most one role agent for the oldest unstarted role event, or sends it as one message to the issue's living Product or Architect agent, the [flow](22-flow.md) runner makes each admitted issue's next write, with at most one Decisions API call, through the comment, close, split, and board stages, the [audit stage](23-auditor.md#the-audit-stage) starts the Auditor of one closed issue or makes its outputs, and after a hub pass without a top-level `reason` the [archive stage](14-archive.md) archives at most 10 agents: the agents of Done issues, the role agents past their run limits, and the living agents whose output is approved. The [card archive stage](8-board.md#the-archive-of-a-done-card) follows. A `--dispatch` pass of a project without `dispatch.hub` ends in ProjectLoadFailed ([the command](6-dispatch.md#the-command)).
   On Idle, a `--dispatch` pass of a project with dispatch settings runs only the [archive stage](14-archive.md#the-command), under the same lock, for the agents of the issues in Done, and in hub mode also for the role agents past their run limits. In hub mode the audit stage runs first, and the card archive stage last.
5. The command closes the lock handle in `finally` when the pass ends, including on errors. The operating system also releases it when the process exits or is killed.
6. It prints the final state as indented JSON on stdout.
7. The [exit status](6-dispatch.md#the-command) is 1 when anything failed, and 0 otherwise.

A [dry run](6-dispatch.md#the-dry-run) follows the same steps with each runner in write mode `plan` and its adapters behind read-only guards. In step 6 it prints the dry-run report: the same state with `dryRun`, `times`, and the planned `effects`, the archives included. Its exit status is 1 for a startup failure or a top-level `reason`, and 0 otherwise.

The command keeps no start, judgment, merge, comment, close, card move, or archive records. It keeps only the files of the [read cache](21-hub-mode.md#the-read-cache), which save reads. Each pass reads GitHub and the checkout again, asks Paseo again, reads the issues' comments and pull requests again, and compares each card with its column again.
Each run reads current configuration and board admission again.
Empty lock files remain in `.yada/locks/`; ownership exists only while a process holds the operating-system lock.

## Code map

| Path | Contents |
| --- | --- |
| [src/startup.ts](../src/startup.ts) | Startup types, `start`, `step`, configuration checks with the delivery settings, admission by the card's column, and the first step from the route labels of the admission record (`firstStep`). `projectLockBusy`, the reason of a lock that another run holds |
| [src/github.ts](../src/github.ts) | The meter of a pass's GitHub cost, with the cost of each query by name and the incident line over 50 points. The board read of the board's items, one query per 100, as a cheap list with a `BoardItems` read of the deep cards, or with each issue's labels and label changes with their actors and its native sub-issues and blockers, and a full read of an issue whose project items the query does not all show; single-card reads, card moves, card archives, issue-content reads with the author, issue comment reads, also of up to 100 issues in one request, comment posts with the comment and its issue after it, and the token's login through GraphQL. For the close stage and the merge: the issue state read, the merge at a head, and the close as completed. For the timer's incidents: the repository's ID, the issues that a login created, and issue creation, reopening, and closing. For splits: the sub-issue link, the blocked-by relation, and the card addition. For [role events](19-role-events.md): the facts of one issue, and from the same read its comments for the flow. For the [flow](22-flow.md#the-pass): an issue's label events with their actors, the sub-issues of an issue without a card (`readSubIssues`), and the addition of a label. For the delivery: the subtask and docs pull requests of an issue with their state, head, merge state, closing issues, and head checks, a pull request's comments, the close as not planned, an issue's new title, and a new issue with its labels for the P2 triage. For a role agent's start: the head commit of its pull request for the [context](18-event-input.md#the-context) of its first message. For the [audit folder](23-auditor.md#the-audit-folder): the diff of a pull request through REST, or its paged files when GitHub refuses the diff. For the [read cache](21-hub-mode.md#the-read-cache): the change keys of up to 100 issues in one request. For the [drift check](22-flow.md#the-drift-check): `removeLabel`, the removal of a stale `agent:approved` |
| [src/run-end.ts](../src/run-end.ts) | Pure [run rules](7-run-end.md): whether an agent runs, its idle grace, and a [hung tool call or a waiting permission request](7-run-end.md#a-hung-tool-call) |
| [test/run-end.test.ts](../test/run-end.test.ts) | Run rules |
| [src/request.ts](../src/request.ts) | The roles, the [derived agent and message IDs](4-agent-requests.md#derived-identities), and `ownedBody`, a sub-issue's newest description by YADA |
| [test/request.test.ts](../test/request.test.ts) | The derived identities and `ownedBody` |
| [src/cli.ts](../src/cli.ts) | Argument check, the run loop, lock lifetime, action execution, the hub-mode pass, its flow, the audit stage, the archive stage, and the card archive stage, the failure of a `--dispatch` pass without hub mode, the dry run's write mode and guards, output, and exit status |
| [src/exit-status.ts](../src/exit-status.ts) | Pure exit status of a pass from its printed state: 1 for a failure, also of the audit stage or a card archive in an Idle pass, and for a hub-mode issue in StartFailed, StartUncertain, or Unknown, or with a failed flow write or read or a failed card move, 0 otherwise. `failedIssue`, the rule for a failed issue, which the timer's failure summary reuses. `dryRunExitStatus`: 1 for a startup failure or a top-level reason, 0 otherwise |
| [src/dry-run.ts](../src/dry-run.ts) | Pure dry-run report from the stages' final states: times, positions and archive results without planned results, and the planned effects in a real pass's order: the hub pass's planned role creation or message, the flow's planned call, labels and label removals, backlog issues, merges, empty commits, retargets, workflow dispatches, posts, closes, sub-issues, and card moves, the audit stage's planned outputs, folder, and creation, the planned archives, and the planned card archives. The GitHub and Decisions API guards |
| [test/dry-run.test.ts](../test/dry-run.test.ts) | Dry-run report and guards |
| [test/exit-status.test.ts](../test/exit-status.test.ts) | Exit status rule |
| [src/dispatch-runner.ts](../src/dispatch-runner.ts) | `WriteMode`: the write mode `send` or `plan` of every runner ([the dry run](6-dispatch.md#the-dry-run)) |
| [src/lock.ts](../src/lock.ts) | Nonblocking exclusive lock using an open file handle and a `flock(2)` helper: util-linux `flock` on Linux, `perl` on macOS |
| [src/git.ts](../src/git.ts) | For a role agent's start: the fetch of `origin/<baseBranch>`, its commit, whether that commit contains a merge commit, the real path of the main repository, the fetch of a pull request's head, the kept commit of an earlier agent's uncommitted changes and unpushed commits in a worktree, its keep on a kept branch, the list and the push of an issue's kept branches, the checkout of a commit in it on a branch or detached, the commit of a ref for an [agent started by hand](17-role-prompts.md#the-run-command), the `HEAD` of YADA's root for the audit folder, and `changedFiles`, the changes of `origin/<baseBranch>` since a plan's base for the [drift check](22-flow.md#the-drift-check) |
| [src/host-tools.ts](../src/host-tools.ts) | Find the folder of each command of `dispatch.tools` on the host's `PATH` before a role agent's creation |
| [test/git.test.ts](../test/git.test.ts) | The fetch of origin's branch, origin commit, whether a commit contains another, repository root, and the kept commit and its keep against a real temporary repository |
| [test/host-tools.test.ts](../test/host-tools.test.ts) | The folder of each listed command on a `PATH` of temporary folders, and the reason for a missing command |
| [test/git-repository.ts](../test/git-repository.ts) | Creates that repository with commits at chosen times, and a checkout cloned from a bare origin for the timer's update |
| [src/dispatch.ts](../src/dispatch.ts) | `RetiredAgent`, the type of the archive stage's [retired agents](14-archive.md#which-agents), and `branchName`, the branch from which Paseo names an operation's worktree |
| [src/split.ts](../src/split.ts) | Pure [sub-issues of a plan](13-splits.md): a child's marker, title, and body, the v2 marker and description of a child of hub mode, its identity by its parent and subtask, and `hubChildOf`, the children among the parent's sub-issues, the split comment, and the split stage. `waitsFor` and `blockersWait`, the issues that an issue still waits for |
| [src/split-runner.ts](../src/split-runner.ts) | Perform the split stage's reads and writes, or plan the writes in a dry run. `runSplits`, the stage over the parents that the flow gives it |
| [test/split.test.ts](../test/split.test.ts) | Sub-issues of a plan: a child's marker, title, and body, the children, the split comment, and the split stage, also for a child of hub mode |
| [src/close.ts](../src/close.ts) | Pure [close stage](12-delivery.md#the-close-stage): the fresh issue state read before each close, the close as completed, and the close as not planned for the flow |
| [src/close-runner.ts](../src/close-runner.ts) | Perform the close stage's reads and closes, or plan the closes in a dry run. `runCloses`, the stage over the issues that the flow gives it |
| [test/close.test.ts](../test/close.test.ts) | Close stage transitions |
| [src/archive-runner.ts](../src/archive-runner.ts) | Perform the archive stage's listings and archives with its own Paseo session, or plan the archives in a dry run, and run the [stack stop](14-archive.md#the-stack-stop) command in a worktree |
| [src/archive.ts](../src/archive.ts) | Pure [archive stage](14-archive.md): the candidates from the retired agents and the Done issues with YADA's labels and derived ID, the due archives with each agent's own Paseo worktree, at most 10 per pass, the writes and their results, and the report. In hub mode the role agents past their run limits, and the living Product and Architect agents once approved or past their turn's `maxRuntime`, alone while their issue is open, and the [workspace of their issue](21-hub-mode.md#the-workspace-of-an-issue) once its card is in Done. An older role agent with its own prepared worktree, or the workspace record of one created without a worktree. An Auditor past its own run limits, and the workspace of a closed issue only after its audit no longer waits. A hung role agent also while it runs, and the stack stop before an archive in an issue's workspace |
| [src/audit-folder.ts](../src/audit-folder.ts) | Pure [audit folder](23-auditor.md#the-audit-folder): the files of the folder of one closed issue from facts that the caller read, the steps with the delay from each command to its agent's start, the pass history from the timer log, the redaction of tokens and private keys, the audits root, and the folder's path in the issue's worktree |
| [src/audit.ts](../src/audit.ts) | Pure [audit stage](23-auditor.md#the-audit-stage) decisions: the audit key, the candidates of the last 7 days, the closure comment, the Auditor's creation in its issue's workspace with its first message and the check command, the issues whose workspace waits for their audit, the issues whose card waits for their audit (`auditWaits`), the failure of the stage, and the [outputs](23-auditor.md#the-outputs): the report reader, the name of the copy of a report that is not valid, the next output, the backlog issue in the repository of its fix's target, the record line, the audit comment, and the records file |
| [src/audit-runner.ts](../src/audit-runner.ts) | Perform the audit stage: one comment read of all candidates, the listing of the workspaces, the lookups, the reads of the folder's facts with the timer logs of the issue's days, the creation of the issue's audit workspace when Paseo lists no workspace of the issue, the folder write in the worktree with mode 700, a `.gitignore`, and a rename, and the one creation, or plan them in a dry run, and add the `audit` field to the output. For an ended Auditor, the reads of its report and its folder, the copy of a report that is not valid to the audits root, the login check, one read of the created issues of each repository, the backlog issue in the repository that the output names, the record line, and the comment |
| [test/audit.test.ts](../test/audit.test.ts) | The audit stage: the key, the candidates and their boundaries, the closure comment, the creation in the issue's workspace, one creation with the capacity full and a clean `git status`, a pass with the receipt, an issue that GitHub closed at the merge before the closure comment, an issue without a workspace and its audit workspace, a dry run, a failed read, the issues that wait for their audit, the report, and the exit status. The report reader and the order of the outputs |
| [test/audit-runner.test.ts](../test/audit-runner.test.ts) | The outputs of an ended Auditor against a fake Paseo and a fake GitHub: the backlog issues, also a `yada` fix and a `project` fix in their two repositories, the record line, and the comment, a restart after each write, a running Auditor, a dry run, a run without a valid report, the copy of a report that is not valid in the audits root before the comment, a token of another login, and an ended Auditor without a listed workspace |
| [test/archive.test.ts](../test/archive.test.ts) | Archiving agents: the candidates, their worktrees, the writes, the hung agents, the stack stops, and the report |
| [test/archive-runner.test.ts](../test/archive-runner.test.ts) | The stack stop command in a real directory |
| [src/board.ts](../src/board.ts) | Pure board projection: each card's due move to its column, and its fresh check. The [card archive stage](8-board.md#the-archive-of-a-done-card) of hub mode: the due cards in Done, at most 10 per pass, their fresh check, and their results |
| [src/board-runner.ts](../src/board-runner.ts) | Perform the card reads and moves of the board projection, or plan the moves in a dry run. `runColumns`, the projection over the flow's positions. `archiveCards`, the card archive stage with its own Paseo session, and `reportCardArchive`, its `cardArchive` field |
| [test/board.test.ts](../test/board.test.ts) | Board projection transitions |
| [src/questions.ts](../src/questions.ts) | Pure [question and notice rules](9-questions.md): identities, markers, wording, the comment that asks, and the answer. The blocker notice of the [start gate](22-flow.md#the-start-gate). The note about an [unmarked decision](22-flow.md#unmarked-decisions), `decisionNoteId` and `decisionNoteBody`. A flow question without a scope revision and with its own approve effect, and a flow command's marker on its last line with its key. The closure comments of a delivered plan, of a brief, and of the closed route, the notices of a retired sub-issue, an earlier scope, a human merge, a stack, and kept work, and the marker of a P2 triage comment with its head. The kinds `blocked`, `merge`, and `release` with their wording, which the flow does not ask |
| [test/questions.test.ts](../test/questions.test.ts) | Question and notice rules |
| [src/judgment.ts](../src/judgment.ts) | Pure [judgment rules](10-judgments.md): the rulesets, the request body, the answers, the reading of one answer, their result, and the plan's mode, the judgment comment, also with the title of a flow judgment, its recognition under each ruleset, `passedJudgment`, the judgment block, and the unavailable line. The Architect questions of ruleset v2 |
| [src/judging.ts](../src/judging.ts) | `judgmentDeadlineMs`, the 60 minutes after which a failed call of a gate asks the owner, and `waits`, the reason of a call that waits for a later pass ([judgments of Hub-format results](10-judgments.md#judgments-of-hub-format-results)) |
| [src/judging-runner.ts](../src/judging-runner.ts) | `DecisionsConnection`: the URL of the Decisions API, its `fetch`, and the wait before a retry |
| [src/decisions.ts](../src/decisions.ts) | Decisions API adapter: the key file rules, the request, its deadline and one retry, and failure reasons without the key |
| [test/decisions.test.ts](../test/decisions.test.ts) | Adapter tests with a fake `fetch` and temporary key files |
| [src/role-prompt.ts](../src/role-prompt.ts) | The [role prompts](17-role-prompts.md#rendering): a generic prompt rendered with a project's values, blocks, and rules, the reader of a project's prompt files and of a role's templates, and the base prompt, the code rules of a role that changes code, and the role's templates before each role prompt |
| [test/role-prompt.test.ts](../test/role-prompt.test.ts) and [test/project-prompts.test.ts](../test/project-prompts.test.ts) | Deterministic checks for role prompt. |
| [prompts/templates/](../prompts/templates/) | Default project-neutral role templates. |
| [test/templates.test.ts](../test/templates.test.ts) | Deterministic checks for templates. |
| [src/hub-plan.ts](../src/hub-plan.ts) | The reader of the [Architect's plan comment](17-role-prompts.md#reading-an-architect-plan): its marker, and its subtasks with their predecessors in the plan and in other issues. `endMarkers`, the end markers of a plan or a spec, with the base commit of a marker that names one |
| [src/hub-judgments.ts](../src/hub-judgments.ts) | The pure [judgments of Hub-format results](10-judgments.md#judgments-of-hub-format-results), whose spec judgment, plan gate, P2 triage, and Book check the [flow](22-flow.md) uses: the request and the outcome of the spec judgment, the plan gate with its code checks, the P2 triage with the flow's filings, the Book check with the flow's reading, and the agent check, with the 0.9 rule of src/judgment.ts |
| [test/hub-judgments.test.ts](../test/hub-judgments.test.ts) | Plan decisions and approval thresholds. |
| [src/events.ts](../src/events.ts) | Pure [role events](19-role-events.md): the Hub's trigger rules as fixed code and YADA's `@fix`, their allowed authors, the admission cutoff, the [rounds](19-role-events.md#the-key) of the Reviewer and Fixer events of a pull request, the lead of a pull request, and the pull requests of an issue |
| [src/role-result.ts](../src/role-result.ts) | Pure [role results](20-role-results.md), which the [flow](22-flow.md) uses: the result of a finished role run from its output on GitHub, or the signed reply without one. `reviewVerdict`, the verdict of one review body |
| [src/agent-environment.ts](../src/agent-environment.ts) | The pure environment of an agent: `roleScope`, each role's app and token limits from its `github` setting, `agentEnvironment` with GitHub Apps, `loginEnvironment` with its push rewrites in login mode, and `roleEnvironment` of a role in each mode |
| [src/github-app.ts](../src/github-app.ts) | [GitHub access](17-role-prompts.md#github-access): the app's JWT, the mint with the key file rules, the token cache, and the token of the [blockers read](3-current-state.md#the-blockers-read) |
| [src/github-login.ts](../src/github-login.ts) | [Login mode](17-role-prompts.md#login-mode): `eventLogins`, the owner, author, and reviewer logins of the role events, results, and gates in each mode, `hasGitHubIdentity`, and the login's token from the host's `gh` |
| [src/gh-guard.ts](../src/gh-guard.ts) | The pure [gh guard](17-role-prompts.md#the-gh-guard) of login mode: the refusal of an agent's `gh` arguments, or none |
| [src/gh-guard-cli.ts](../src/gh-guard-cli.ts) | The gh guard's shell, which bin/gh runs in login mode: exit status 0, or 1 with the refusal on stderr |
| [src/bash-guard.ts](../src/bash-guard.ts) | The pure [Bash guard](17-role-prompts.md#the-bash-guard) of login mode: the refusal of a Bash command, the Claude Code hook's answer, and the settings that register the hook |
| [src/bash-guard-cli.ts](../src/bash-guard-cli.ts) | The Bash guard's shell, the PreToolUse hook that Claude Code runs |
| [src/project-files.ts](../src/project-files.ts) | Reads the tracked policy `projects/<name>/config.json` and the [local override](3-current-state.md#the-local-override) `config.local.json` of a project, for each entry point |
| [src/token-cli.ts](../src/token-cli.ts) | Prints the token of the agent's environment or YADA's own token of a project: an app token from the cache, or in login mode the login's token from the host's `gh` |
| [bin/gh](../bin/gh) | An agent's `gh`: in login mode first the gh guard, then the next `gh` on `PATH` with the token CLI's token |
| [test/github-app.test.ts](../test/github-app.test.ts) | GitHub access with a fake `fetch`, temporary key files and caches, and keys generated in the test |
| [src/event-context.ts](../src/event-context.ts) | The [event context](18-event-input.md#the-event-context) of a Hub prompt, and jsonb key order |
| [src/hub-mcp.ts](../src/hub-mcp.ts) | The [`hub` MCP server](18-event-input.md#the-hub-tool): the reply to each line and the stdio loop |
| [src/hub-mcp-config.ts](../src/hub-mcp-config.ts) | The pure `hubMcpConfig`: the `hub` server and its preapproval for a Paseo creation |
| [test/hub-mcp.test.ts](../test/hub-mcp.test.ts) | The `hub` MCP server's replies, the script on stdio, and its creation config |
| [src/issue-workspace.ts](../src/issue-workspace.ts) | Pure rules of the [workspace of an issue](21-hub-mode.md#the-workspace-of-an-issue): its key and ID from the project and the issue, its keyed creation, its title and a sub-issue's, the agent title, and the commit that each role starts on. The key, ID, and keyed creation of an issue's [audit workspace](23-auditor.md#the-audit-workspace) |
| [src/role-start.ts](../src/role-start.ts) | The Paseo creation that [starts a role agent](18-event-input.md#starting-a-role-agent) for one role event, which hub mode sends: its key, the role prompt as the system prompt, and the first message with the event context, the issue's worktree, and the context, the issue's workspace, the hub tool, and the role's environment. `roleSettings` gives the role's settings of the creation, also to an [agent started by hand](17-role-prompts.md#the-run-command). The keyed [message](18-event-input.md#a-message-to-a-living-agent) that gives a role event to a living agent instead |
| [src/hub.ts](../src/hub.ts) | Pure [hub mode](21-hub-mode.md): the events of all admitted issues oldest first, the planner `hubPass` with its one creation or message, the capacity, which counts no Auditor, each event's result, and each issue's checkpoint. `heldIssue`, the [held](21-hub-mode.md#the-pass) issue that the board read alone decides. The [living agents](21-hub-mode.md#living-agents) of the Product and Architect roles, the timelines to read, and the delivered messages. The run limits of each role's agents with the Hub's defaults, `roleMaxRuntime`, the `maxRuntime` that the prompt of a role that changes code names, and a living agent's turn past its `maxRuntime` |
| [src/hub-runner.ts](../src/hub-runner.ts) | Hub mode's runner in [three phases](21-hub-mode.md#read-decide-execute), `readIssues`, `readAgents`, and `readStartFacts`, the pure `startPlan`, and `executeStart`: each admitted issue's role facts and events, and its comments from the same read for the flow, and no read for a held issue, the [read cache](21-hub-mode.md#the-read-cache) of a send pass with the keys of the sub-issues for the flow, the lookups, the listing, and the timeline reads in one Paseo session, the rendered prompt, the [start inputs](21-hub-mode.md#start-inputs), and the creation of the planned start, or the message to a living agent, or its plan in a dry run, and the printed state `hubRun` gives the pass with its reads for the flow, and `hubDispatch` the pass alone. |
| [src/read-cache.ts](../src/read-cache.ts) | The [read cache](21-hub-mode.md#the-read-cache) of hub mode: the text of an issue's file and of its pulls file, the pure rules that give their reads for an equal key and an age under 60 minutes, the pull requests only when none is open, YADA's own comment in an issue's files for this pass's probe key and an equal comment read, and the read and the atomic write of the file |
| [test/hub.test.ts](../test/hub.test.ts) | Hub mode's planner, its living agents, and run limits with exact facts |
| [test/hub-runner.test.ts](../test/hub-runner.test.ts) | Hub mode's runner against a fake Paseo daemon and a fake GitHub fetch |
| [test/read-cache.test.ts](../test/read-cache.test.ts) | The read cache's rule with exact keys and times, and its file in a temporary folder |
| [src/flow.ts](../src/flow.ts) | Pure [flow](22-flow.md) of hub mode: `flowStep`, an issue's next write from its facts, the route, the [start gate](22-flow.md#the-start-gate) with its blocker notice, `blockerProgress` and the [delivery gate and the merge gate](22-flow.md#the-delivery-gate-and-the-merge-gate), the [drift check](22-flow.md#the-drift-check) with the removal of the stale `agent:approved`, the note about an [unmarked decision](22-flow.md#unmarked-decisions), the spec gate and the plan gate with their labels, questions, judgments, and answers, the question of a run without its output, the command comment with its key, signature, relay, and marker, `labelState`, and `runState`, also of a message to a living agent. `approvedRoles`, the roles whose approval counts, for the archive of their living agents. The [delivery](22-flow.md#delivery): its reads, the sub-issues, where each subtask runs, each ready sub-issue's first `@worker` and a one-subtask plan's `@worker ST-1`, a [sub-issue's own route](22-flow.md#the-route-of-a-sub-issue), the questions of the Worker, Reviewer, and Fixer runs, the retirement and new titles of a later revision's sub-issues, the merge rule with `headCheck` and its question when a conflict or a failed check stays, the [P2 triage](22-flow.md#p2-triage) with its judgment, backlog issues, and triage comment, the [Book check and the Documenter](22-flow.md#documenter) with its docs pull requests, the closes and the closure comment, and `flowCards`, the card moves |
| [src/flow-runner.ts](../src/flow-runner.ts) | The flow's runner: each issue's comments from the hub pass's read and its label events and current labels from the board read, or their reads when they are unknown, its run states from the hub pass's results, its step, in the settle order that takes each followed blocker first, with the blocker's progress, its approved roles, the login check, the labels, the one Decisions API call with its failure, the posts through the comment stage, or their plan in a dry run, and the `flow` field of the output The delivery's reads, each at most once per pass, the states from the board read, and the pull requests from the pulls files of the read cache in a send pass, also the reads of the issues that the author app created, its backlog issues, its merges, its posts on pull requests and sub-issues, a sub-issue's own description read, its closes, sub-issues, and card moves through the close, split, and board stages, and the `board` field |
| [src/gate.ts](../src/gate.ts) | The published [gate](22-flow.md#gates) contract: the types of a gate, its input, and its results, and `gateResult`, the check of a result's shape |
| [src/gate-runner.ts](../src/gate-runner.ts) | `loadGates`: the import of each declared gate module (`declaredGates`) from the project's pack, with its settings and workflow, and a failing gate for a module that does not load |
| [src/admission.ts](../src/admission.ts) | Pure [admission record](22-flow.md#the-admission-record): the comments of a record, its split into parts, the record that counts, the next comment to write, and the posted comment of an ID. The [admission](3-current-state.md#admission) of an issue from its record (`admission`), the wait without a record (`admissionWait`), the route labels of a new record (`recordLabels`), and the issue text of a record (`recordText`) |
| [test/admission.test.ts](../test/admission.test.ts) | The admission record's comments, parts, and selection with exact comments |
| [test/flow.test.ts](../test/flow.test.ts) | The flow's step and run states with exact facts |
| [test/flow-runner.test.ts](../test/flow-runner.test.ts) | The flow's runner against a small fake GitHub and a fake Decisions API |
| [src/flow-plan.ts](../src/flow-plan.ts) | The pure [write plan](22-flow.md#read-decide-execute) of the flow: `writeStages`, the stage of each action type, and `plannedWrites`, the one order of the writes of a send pass and of a dry run |
| [src/hub-start.ts](../src/hub-start.ts) | The pure start plan of the hub pass: `startPlan`, the planned message or creation from the facts of its start, with `roleMessage` and `roleCreation`, and `startCreation`, the creation of a plan in a directory. `HubCreation` and `HubMessage` |
| [test/hub-start.test.ts](../test/hub-start.test.ts) | The pure start plan of the hub pass from data only: a message, a message in login mode with and without the worktree of the Bash guard, and a creation |
| [test/flow-plan.test.ts](../test/flow-plan.test.ts) | The write stage of each action type, the order of the planned writes, and the shared `mergeSettings` and `recordedAdmission` |
| [test/role-start.test.ts](../test/role-start.test.ts) | The exact creations and messages of role events, their key, and their errors |
| [src/first-message.ts](../src/first-message.ts) | The pure [context](18-event-input.md#the-context) of a role agent's first message and of a message to a living agent: the command, the brief's text, and the role's other facts, one JSON line per item |
| [test/first-message.test.ts](../test/first-message.test.ts) | The exact context of each role's first message and of a message, its brief names, and its errors |
| [src/agent.ts](../src/agent.ts) | The pure rules of [agents started by hand](17-role-prompts.md#agents-started-by-hand): the command line, the brief, the first message, the prompt output, and the workspace and agent creations of a run |
| [src/agent-cli.ts](../src/agent-cli.ts) | The agent CLI: the projects with prompts, the brief file, the role's `maxRuntime` from the project's configuration, and the rendered prompt of a role, with the first message of a brief. For [`run`](17-role-prompts.md#the-run-command), the configuration, the tools, the fetch and the commit of the base, and one Paseo session that creates the workspace, checks out the commit, and creates the agent |
| [test/token-cli.test.ts](../test/token-cli.test.ts) | The token CLI and bin/gh as processes with a cached token and a fake `gh`, also in login mode with a fake host `gh` |
| [test/github-login.test.ts](../test/github-login.test.ts) | Login mode's logins, environment, push rewrites with real git, and token with a fake `gh` |
| [test/gh-guard.test.ts](../test/gh-guard.test.ts) | The gh guard's refusals and permitted commands, and its shell |
| [test/bash-guard.test.ts](../test/bash-guard.test.ts) | The Bash guard's refusals and permitted commands, the hook's answer and settings, and its shell |
| [test/agent.test.ts](../test/agent.test.ts) | The command line of agents started by hand, the brief, the exact first message with and without the run lines, the prompt output, and the exact creations of a run: the keys, the `yada.manual.*` labels, the role limits, the role settings equal to those of `roleCreation`, no secret in a prompt, and the errors |
| [test/agent-cli.test.ts](../test/agent-cli.test.ts) | Deterministic checks for agent cli. |
| [test/judgment.test.ts](../test/judgment.test.ts) | Judgment rules: the answers and their result, the judgment comment and its recognition, the judgment block, and the Architect questions |
| [src/comments.ts](../src/comments.ts) | Pure comment posts: the flow's questions, notices, closure comments, commands, judgment and P2 triage comments, and the comments of its admission records, the comment read before each post, and the login check. A comment on a pull request reads that pull request's comments before its post |
| [src/comment-runner.ts](../src/comment-runner.ts) | `runPosts`: perform the comment reads, the login read, and the posts of the flow, or plan the posts in a dry run. It reads a pull request's comments for a post on it |
| [test/comments.test.ts](../test/comments.test.ts) | Comment post transitions |
| [src/worktree-slug.ts](../src/worktree-slug.ts) | The pure `worktreeSlug`: Paseo's worktree slug of a branch |
| [src/paseo.ts](../src/paseo.ts) | Paseo WebSocket adapter: handshake, creation lookup, agent read, agent listing by label with each agent's state, the listing of every unarchived agent, the workspace listing, a keyed workspace creation and its title, keyed agent creation also in an existing workspace, a keyed message to an agent, the complete timeline read of the user messages and of every entry, the archive of an agent and of a workspace, Paseo's worktree path, and the read-only session of a dry run. An agent's state with its creation time, the time of its newest user message, its model, effort level, and last token use. The stored system prompt of an agent from Paseo's agent storage |
| [test/paseo.test.ts](../test/paseo.test.ts) | Adapter tests against a fake daemon |
| [test/fake-paseo.ts](../test/fake-paseo.ts) | A minimal local WebSocket server that plays the Paseo daemon in tests |
| [test/agent-request.ts](../test/agent-request.ts) | Agent identities for tests: an operation key with its derived agent and message IDs, for one role of one issue |
| [test/lock.test.ts](../test/lock.test.ts) | Real lock contention, release, and reuse of the same lock file |
| [test/startup.test.ts](../test/startup.test.ts) | Transition tests |
| [test/github.test.ts](../test/github.test.ts) | GitHub reader tests with a fake `fetch` |
| [test/state-reads.test.ts](../test/state-reads.test.ts) | The list of the timeline reads in `src/*.ts`, by [design principle](#design-principles) |
| [test/boundary.ts](../test/boundary.ts) | The [layers](#layers): the installed packs, the layer of a path, the code of a module without its comments, its imports with their values, the built-in names, the project functions, the project references of its code, the host locations of a policy, the findings of the one-way rule with their counts, and the check of the exceptions |
| [test/boundary.test.ts](../test/boundary.test.ts) | The one-way rule between the layers: the layer map, a sample tree with each kind of invalid import, a sample pack that uses only the published contracts, nested source, packs that are not installed, a second use and a new value in an excepted file, project references by context, built-in names without `node:`, host locations in a policy, and the repository with its exceptions, without its packs, with each pack alone, and with a new pack of an ordinary name |
| [test/parity-profiles.ts](../test/parity-profiles.ts) | The facts of one issue in five scenarios for three neutral profiles of a project, and their steps and cards. `node test/parity-profiles.ts --write` writes the baselines again |
| [test/parity-baselines.test.ts](../test/parity-baselines.test.ts) | The steps, notices, and markers of each profile against [test/fixtures/parity/baselines.json](../test/fixtures/parity/baselines.json), the project without a pack or an extra gate, and two projects in one process |
| [test/cli.test.ts](../test/cli.test.ts) | Command tests with temporary files and a local fake GitHub server |
| [src/timer.ts](../src/timer.ts) | Pure timer rules: the classification of a pass, the fold of the streak, the busy limit, the failure summary with a failed audit stage, the record line and its parse, the previous records of the last 15 minutes, the pass block, and the pass's arguments |
| [test/timer.test.ts](../test/timer.test.ts) | Classification, fold, record, record window, pass block, budget gate, and the chain rules of a round |
| [src/incident.ts](../src/incident.ts) | Pure incident rules: the markers, the wording, the incident issue and its phase, the next write, the incident file with its read rule, and the stall alert's text and write |
| [test/incident.test.ts](../test/incident.test.ts) | Incident view, writes, and wording, also across stops between writes and restarts |
| [src/timer-runner.ts](../src/timer-runner.ts) | The timer's shell: the record read from the log, the code update, the skipped round, the passes with their token and the guard of their process group, the read of the [host file](11-timer.md#the-host-file), the incident target, the incident reads and writes, the stall alert's write, and the runs of the timer hooks |
| [src/timer-hooks.ts](../src/timer-hooks.ts) | Pure rules of the [timer hooks](11-timer.md#timer-hooks): the hooks of a project from its configuration, the timer event of a record, the due runs with their input and record line, and the runs on `timer-stalled` |
| [test/timer-hooks.test.ts](../test/timer-hooks.test.ts) | The due runs, their order, input, and record lines, the shared wording, the validation of the events, and the shell with a real hook command |
| [src/timer-cli.ts](../src/timer-cli.ts) | A round's entry point: the round lock, the update process, the round process, and the stall alert command |
| [test/timer-runner.test.ts](../test/timer-runner.test.ts) | The shell against temporary log files, temporary clones, real Tracker passes, fake pass scripts, and a small fake GitHub |
| [src/timer-loop.ts](../src/timer-loop.ts) | Pure loop rules: the next round's delay and the chain, the limits, the daily log file names, the expired logs, the silence of a round, and the loop's lines |
| [test/timer-loop.test.ts](../test/timer-loop.test.ts) | Delay, chain, limits, log names, retention, and lines |
| [src/timer-loop-runner.ts](../src/timer-loop-runner.ts) | The loop's shell: the loop, a round in its own process group under the round limit with its output in the log and its silence watch, the stall alert, the log retention, and the code fingerprint |
| [src/timer-loop-cli.ts](../src/timer-loop-cli.ts) | The timer's entry point: the loop lock, the loop's log, its signals, and its rounds |
| [test/timer-loop-runner.test.ts](../test/timer-loop-runner.test.ts) | The loop with a fake clock, sleep, and rounds; real rounds from fake scripts; temporary log directories; and the real loop over one round |
| [src/timer-control.ts](../src/timer-control.ts) | Pure rules of `npm run timer:status` and `npm run timer:stop`: the loop among the processes with a descriptor on the loop lock, the status text, the newest log and its last line, and the stop transition with its recheck, SIGTERM, and 30-second wait |
| [src/timer-control-runner.ts](../src/timer-control-runner.ts) | Their shell: the process table, which is the `/proc` scan and the recheck under a root path on Linux and the `lsof` and `ps` reads with the lock probe on macOS, the log's last line read from its end, the status, and the stop's signal, clock, and polls |
| [src/timer-control-cli.ts](../src/timer-control-cli.ts) | Their entry point: `status` or `stop` in the checkout's root, and the usage lines |
| [test/timer-control.test.ts](../test/timer-control.test.ts) | Identification, status text, log line, and stop transitions with exact inputs and times |
| [test/timer-control-runner.test.ts](../test/timer-control-runner.test.ts) | The shell against a fake `/proc` tree and fake `lsof`, `ps`, and probe answers, with a fake kill and clock, and the commands against a real stub loop in a temporary checkout |
| [src/audit-check-cli.ts](../src/audit-check-cli.ts) | The Auditor's [check command](23-auditor.md#the-check-command): `auditReport` on one `report.json`, with the first fault and status 1, or status 0 |
| [test/audit-check-cli.test.ts](../test/audit-check-cli.test.ts) | The check command as a process: a valid report, the first fault of a report that is not valid, a missing file, and the usage |
| [src/book-check.ts](../src/book-check.ts) | Pure [Book check](12-delivery.md#the-book-check): `book-coverage` against an impact list, `book-code-links`, `book-links`, GitHub's heading anchors, and the report |
| [src/book-check-cli.ts](../src/book-check-cli.ts) | `npm run book:check`: the Book check of the commit at HEAD against a base commit, from git's reads |
| [test/book-check.test.ts](../test/book-check.test.ts) | Book check rules on small trees, and the command in a temporary repository |
| [test/book.test.ts](../test/book.test.ts) | `book-code-links` and `book-links` of this repository's Book, no branch with the `codex` prefix in a Book page, and the example impact list of YADA's Documenter prompt against the Book, in every `npm test` |
| [test/prompts-readme.test.ts](../test/prompts-readme.test.ts) | The prompts README check in every `npm test`: each prompt file under `prompts/` linked from `prompts/README.md`, and each prompt link with a file |
| [test/config-example.test.ts](../test/config-example.test.ts) | The configuration example in chapter 3 against the tracked example configuration in every `npm test` |
| [package.json](../package.json) | Scripts `start`, `test`, opt-in `test:paseo-contract` and `test:github-contract`, `book:check`, `timer`, the loop, and `timer:status` and `timer:stop`. Engine `node >= 24` |

## Environment

| Variable | Use | Default |
| --- | --- | --- |
| `GH_TOKEN` | Bearer token for GitHub GraphQL. `--dispatch` needs write access to the repository's issues and the organization's Projects | Empty. GitHub then answers HTTP 401 |
| `GITHUB_GRAPHQL_URL` | GraphQL endpoint. Without `/graphql`, the root of the REST API. YADA reads from it the [check runs and check suites of a pull request's head](22-flow.md#the-pass), the runs of the [project gate](22-flow.md#gates) workflow, and the [diff of a pull request](23-auditor.md#the-audit-folder). It also writes to it: the [empty commit](22-flow.md#a-queued-check), the dispatch of the AI review workflow, and the [base of a stacked pull request](22-flow.md#the-stack-of-a-sub-issue) | `https://api.github.com/graphql` |
| `YADA_PASEO_URL` | Paseo daemon WebSocket endpoint, used only with `--dispatch` | `ws://127.0.0.1:6767/ws` |
| `YADA_PASEO_WORKTREES` | Paseo's worktrees root, where the worktree of an [issue's workspace](21-hub-mode.md#the-workspace-of-an-issue) lies. A dry run names that worktree with it before Paseo creates it. It must match the daemon's `worktreesRoot`. Used only by a hub-mode `--dispatch` pass | `~/.paseo/worktrees` |
| `YADA_AUDITS` | The audits root, which holds the [records files](23-auditor.md#the-outputs) of the audits and the copies of reports that are not valid. Used only by a hub-mode `--dispatch` pass | `~/.local/state/yada/audits` |
| `YADA_PASEO_HOME` | Paseo's home directory, where YADA reads an agent's [stored system prompt](5-paseo-contract.md#adapter) for the audit folder | `~/.paseo` |
| `YADA_DECISIONS_URL` | Decisions API endpoint, used only with `--dispatch` and dispatch settings. The key comes from the file `dispatch.decisionsKeyFile`, never from the environment | `https://api.openai.com/v1/decisions` |
| `YADA_TIMER_PASS_LIMIT_MS` | The [timer's](11-timer.md#settings) pass limit in milliseconds, a positive integer. Only the timer reads it | 600000 (10 minutes) |

The timer sets `GH_TOKEN` for each pass: the author app's token for a project with [GitHub access](17-role-prompts.md#yadas-own-token), the login's token from the host's `gh` for a project in [login mode](17-role-prompts.md#yadas-own-token-in-login-mode), otherwise from `gh auth token`. It reads `GITHUB_GRAPHQL_URL` for its incident requests like the command.
[src/token-cli.ts](../src/token-cli.ts) and the timer's mint read `XDG_CACHE_HOME` or `HOME` for the token cache. Inside an agent of such a project, the token CLI reads the `YADA_GITHUB_*` variables of its [environment](17-role-prompts.md#the-agents-environment). In login mode, bin/gh and the gh guard read `YADA_GITHUB_LOGIN`, `YADA_GITHUB_REPOSITORIES`, `YADA_ROLE`, `GH_REPO`, and `GH_HOST` ([the login's environment](17-role-prompts.md#the-logins-environment)).

The command reads `projects/` and stores `.yada/` data relative to the current directory.
It reads the prompts and their templates relative to the running source files.

## Testing

Tests run with `node --test`. For a new behavior, write a failing test before implementing the transition.

- **Transitions:** give `start` or `step` a state and an input. Compare the exact returned state and actions, including an empty action list.
- **Lock:** acquire a real operating-system lock, check contention, close it, and acquire it again. Command tests also hold a pass at a controlled HTTP response while competing processes run.
- **Paseo adapter:** the real Node `WebSocket` client talks to a local fake daemon. The tests check the messages sent, the answers accepted, and each failure and its bound.
- **GitHub reader:** a fake `fetch` returns GraphQL pages. The test checks the requests sent and the items or comments returned.
- **Command:** each test spawns the real command in a temporary folder.
  `GITHUB_GRAPHQL_URL` points to a local HTTP server that acts as GitHub, or to an unreachable address. The server keeps its board and comments: a card move changes the card and records the move, and a comment post adds the comment. It can lose the answer of a write that it made. No test reaches the real GitHub.
  `YADA_PASEO_URL` points to an unreachable address or to a [fake daemon](../test/fake-paseo.ts) that keeps receipts, labeled agents, their timelines, message receipts, each created agent's worktree workspace, and the issue workspaces that it creates as git worktrees, with their titles, across runs, answers agent, timeline, and workspace reads, takes or refuses messages, and archives agents and workspaces. [test/agent-request.ts](../test/agent-request.ts) builds the operation keys and derived identities of test agents ([chapter 4](4-agent-requests.md)). No test reaches a real Paseo daemon.
  `YADA_DECISIONS_URL` points to an unreachable address or to a local HTTP server that plays the Decisions API and records each request. The key file holds a dummy key in a temporary directory with mode 600. No test reaches the real Decisions API or uses a real key.
  A dry-run test of an Idle pass runs the real `--dispatch` pass right after the dry run over the same fakes. The dry run wrote nothing, so the facts are the same, and the test compares the dry run's planned archives with that pass's archives.
- **Book:** the [Book check's](12-delivery.md#the-book-check) rules get small trees of paths and Markdown texts, and its command runs in a temporary repository. Every run also checks this repository's own Book for unlinked source files and broken links, and checks that the [configuration example](3-current-state.md#configuration) equals the tracked example configuration.
- **Layers:** the [one-way rule](#layers) gets small trees of paths and texts. Every run also checks the code of this repository against the list of its exceptions, also without its packs and with each pack alone, and the steps of the three profiles against the parity baselines.
- **Prompts README:** the [prompts README check](3-current-state.md#tests) gets small lists of paths and README texts. Every run also checks the files under `prompts/` against `prompts/README.md`.
- **Timer:** the pure rules get exact records, outcomes, and times. The update runs against temporary clones of a bare origin, never the canonical checkout. A round runs the real command against a local fake GitHub, or fake pass scripts for the guard. The record read gets temporary log files, and the incident reads and writes a small fake GitHub that keeps its issues and comments. The loop's rules get exact times. The loop itself runs with a fake clock, sleep, and rounds; a round runs fake scripts, also one that ignores SIGTERM and has a child, under short limits; and one test runs the real loop in a temporary directory that is not a checkout, through one skipped round, and stops it with SIGTERM. No test reads the canonical checkout's logs, gets a real token, or starts a lasting loop.

`npm test` does not check types.
The separate [Paseo contract command](5-paseo-contract.md) checks the installed integration without starting agents. It is not part of the Tracker runtime.

## Conventions

- Node runs the TypeScript source directly by removing the types. Use only erasable syntax: no `enum`, `namespace`, or constructor parameter properties.
- Import local files with the `.ts` extension. Import types with `import type`.
- No npm dependencies. Use Node built-ins: `node:test`, `node:assert/strict`, global `fetch`, and global `WebSocket`. Locking invokes the system `flock` command on Linux and the system `perl` on macOS.
- State, input, action, and transition types are `Readonly`.
- Configuration failure reasons are fixed sentences. Lock acquisition and board-read failure reasons include the underlying error message unchanged.

The [boundary tests](../test/boundary.test.ts) include the scope and discovery of a test in a project folder.

`npm test` runs shared tests in `test/` and installed tests in `projects/*/test/`. A project test can import its own project modules but not modules from another project. The [flow fixture](../test/flow-fixture.ts) lets a downstream test exercise its own gate modules with deterministic service responses.

## Install and update a downstream pack

Keep the generic upstream independent of any deployment. A local checkout or a separate private repository can track the public upstream for reads. A downstream branch contains the shared history plus its own project folder. Never push this branch to a public remote. A public fork is not a private storage location.

1. Start from the tested upstream commit. Record it and run `npm test` before adding a pack. Use Node.js 24 or later. The [example](../projects/example/book/README.md) needs no account to render its roles.
2. Add just `projects/<name>/`. Include `config.json`, `prompts/values.json`, and the project's `book/README.md`. Add optional role blocks, `prompts/templates/`, `gates/`, `hooks/` and `test/` in this directory. A [sample gate](../test/fixtures/packs/example/gates/approval-label.ts) shows the decision interface. Never put credentials in the pack. Keep local paths in the ignored [override](3-current-state.md#the-local-override) and the timer's project list in the [host file](11-timer.md#the-host-file).
3. Run `npm test`. Compare the change to the recorded commit with `git diff --name-only <base> HEAD` after committing the pack locally. Only paths inside that one project folder should differ. Before a live pass, verify access and review a [dry run](22-flow.md#the-dry-run). A dry run still reads the configured services.
4. To update, record the last good downstream commit. In an isolated worktree, merge the reviewed upstream revision or apply a selected generic change. Require `npm test`, the project snapshots, and a same-input dry-run comparison. Check that the updated pack does not override a changed safety rule. Do not update the live checkout as part of the rehearsal.
5. If verification fails, retain the last good revision. Discard the proposed integration by leaving the test worktree unused. If already deployed, use the host's rollback procedure to select the recorded release. Never reset a running checkout. To contribute a fix, export just the generic diff onto a branch made from the clean upstream. Test it without real packs and inspect its complete history before sharing it.

### Initial public history

Build a new tree from an explicit manifest. Allow only the root instructions, README, workflow and rule documents, `.gitignore`, `package.json`, `bin/gh`, generic `src/`, `prompts/`, `book/`, shared tests and their synthetic fixtures, and `projects/example/`. Review every file and its mode. Reject unknown files, links, local overrides and private fixtures. Start an empty Git repository with a neutral author, no inherited Git metadata, remotes, tags or alternate object store. Create one root commit. Check every reachable path, blob and commit for private names, host paths, credentials and internal history. Verify the exported tree and each downstream independently. Never publish a mirror or an orphan branch of a mixed repository.
