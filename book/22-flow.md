# 22. Flow

In [hub mode](21-hub-mode.md), YADA also decides what comes next for each admitted issue, using the current facts: it routes a new issue to the Product Manager, the Architect, or the Worker by the labels of its [admission record](#the-admission-record), gates each spec and plan, and posts the command that starts the next role. After the plan's approval it [delivers](#delivery) each subtask of the plan to a merged pull request, a plan with two or more subtasks through its [sub-issues](#sub-issues), each an issue of its own on the Worker's route, and on a route without the Architect it [delivers the Worker's brief](#delivery-without-a-plan) as one, with the [P2 triage](#p2-triage) of each pull request before its merge, then runs the [Book check and the Documenter](#documenter), and closes the issue. Where Coordinator asked Alex, YADA asks the owner a question.
[src/flow.ts](../src/flow.ts) holds the pure `flowStep(facts)`: from one issue's facts to its one next write, or the reason why it has none. [src/flow-runner.ts](../src/flow-runner.ts) reads the facts and makes the writes. Each pass derives everything again from GitHub and Paseo, and nothing is saved.
Project-specific approval rules and gates are optional inputs. They never replace the current-head checks.

## The facts

For each admitted issue, `flowStep` gets:

| Fact | Source |
| --- | --- |
| `admittedAt` | The `at` of the issue's [admission record](#the-admission-record), from the hub pass's `admissions`, or else from the record in `comments`. The pass time for an issue without a record |
| `route` | Whether Product and the Architect run, `{ product, architect }`, from the issue's [first step](3-current-state.md#first-step) by the route labels of its admission record: Product runs when it is the first step, and the Architect when it is the first step, or after Product unless the labels skip it. So `skip-pm` alone gives the Architect, `skip-architect` alone Product and then the Worker, and `bug`, `quickfix`, or `skip-pm` with `skip-architect`, the Worker alone. The issue's `reason` instead when its first step has one, for example labels that are unknown. For an issue without a record, `{ reason }` with `Issue #<n> waits for its admission record.` (`admissionWait`) |
| `events` | The issue's [role events](19-role-events.md#the-events) since its admission, from the hub pass's `readRoleFacts`. None for an issue without a record |
| `runs` | The state of each event's run, from the hub pass's lookup of the event's key, its listing of the project's agents, and the event's result: this pass's creation or message, or a message that a timeline shows (`runState`). An event that the hub pass reports `pending` with a reason, because its [brief's text is unknown](21-hub-mode.md#start-inputs), is `{ failed: <reason> }`. An event that the hub pass reports `pending` with `waits`, such as an event whose [kept branch GitHub refused to push](21-hub-mode.md#a-refused-push), has no reason and is `waiting`. The run of an agent whose [tool call hung](7-run-end.md#a-hung-tool-call), by the hub pass's `hung` reads, is `ended`, unless this pass created its agent or sent its message. For a living agent this holds for its newest event. An event that joins a [round](19-role-events.md#the-key) has the key and the result of its round's first event, so it has the run of that round |
| `facts` | The issue's role facts, for [`roleResult`](20-role-results.md) |
| `comments` | The issue's comments, from the hub pass's [`readIssueFacts`](19-role-events.md#the-read) or its [read cache](21-hub-mode.md#the-read-cache), or from [`readIssueComments`](7-run-end.md#the-comment-read) when that read did not show each editor: YADA's questions, judgments, and commands, and the owner's answers |
| `labels` | The issue's label events with their actors: the `labelChanges` of its card in the [board read](3-current-state.md#reading-the-board), or from `readLabelEvents` when the board read shows more than 100, more than 50 labels, or no card of the issue. The flow also reads them when the card has `agent:spec-approved` or `agent:approved` now, but the newest board event of that label did not add it: GitHub can give a large board read old label events with current labels (#488). `missesGateEvent` in [src/flow-runner.ts](../src/flow-runner.ts) makes this check |
| `issueLabels` | The issue's labels now: the `labels` of its card in the board read, or from the same `readLabelEvents`, also after a missing gate event. `null` when GitHub shows more labels than the read |
| `rule` | [`dispatch.approvalRule`](3-current-state.md#configuration), the owner's standing approval rule and its time |
| `now` | The pass time |
| `judging` | Present only when this pass's Decisions API call for the issue failed: its reason, and whether it is permanent |
| `items` | The [board read's](3-current-state.md#reading-the-board) issues with a card: the issue's sub-issues and the cards of each one |
| `merge` | `requiredChecks` of [`dispatch.delivery`](3-current-state.md#configuration), and its `trustedRequiredChecks`, the app that each named check must come from, and `humanMerge` when [`dispatch.humanMerge`](#the-human-merge) is true, with `humanGates`, the [human gates](#human-gates) of `dispatch.delivery.humanGateChecks`, when it sets them, and `gates`, the [gates](#gates) of `dispatch.delivery.gates` that the shell loaded, when it sets them. The list is never empty: the [configuration](3-current-state.md#configuration) fails without a check. No check without delivery |
| `pulls`, `states`, `filed` | Only when a [delivery](#the-reads) asked for them: the subtask and docs pull requests and the state of each issue that it named, and the repository's issues that the author app created |
| `order` | Only when two or more [Worker starts](#worker-starts) are due: the board's [card order](1-introduction.md#vocabulary), its card node IDs from top to bottom |
| `admitted` | Each admitted issue's admission time and its role events since it, for the [first `@worker`](#worker-starts) of the issue's sub-issues. Also `runs`, the state of each event's run by the rule of the issue's own `runs`, and `facts`, its role facts, for the readiness of a [stack's](#the-stack-of-a-sub-issue) blocker, and for the Stack lines and the notices of the other issues of a stack. An issue without a record has none |
| `hung` | Only when the hub pass found a hung tool call or a waiting permission request of a run's agent. By the run's key, the call `{ command, startedAt }`, or the request `{ permission, command, startedAt }` |
| `baseBranch` | [`dispatch.baseBranch`](3-current-state.md#configuration), for the [drift check](#the-drift-check). `main` when it is absent |
| `changes` | Only when a [drift check](#the-drift-check) asked for them: by base commit, the changes of `origin/<baseBranch>` since that commit, `{ head, files }`, or `{ reason }` |
| `workflowRuns` | Only when a [gate](#gates) asked for them: by workflow file, the `workflow_dispatch` runs of that workflow that the agent login started in the last 30 days, each `{ id, url, title, status, conclusion, createdAt }`, or `{ reason }` when the read failed |
| `threads` | Only when a [gate](#gates) asked for them: by pull request number, its review threads, or `{ reason }` when the read failed |
| `owned` | Only when a sub-issue's [brief](#briefs) is due, for its first `@worker` or a retry on it: for each sub-issue that the step named, its newest description by YADA, or the reason why it is unknown. The command posts its brief only when it is known |

`owner`, `logins`, `agentLogin`, and `answerLogin` are the project's owner, the [logins](19-role-events.md#the-rules) of the role events, `dispatch.agentLogin`, which writes YADA's comments, and `answerLogin` when the project sets it.

`runState(lookup, agents, agentId, now, created, delivered)` gives a run's state. `created` is true when this pass created the event's agent or sent its message: its result is `created` or `sent`. `delivered` is the agent of a [delivered](21-hub-mode.md#living-agents) message, and absent otherwise. A run that is a creation is the derived agent's, `agentId`. A run that is a message is the living agent's, and its state comes from that agent alone:

| State | When |
| --- | --- |
| `running` | This pass created its agent or sent its message, or the agent runs by [`isRunning`](7-run-end.md#whether-an-agent-runs) |
| `waiting` | The lookup answered that Paseo has no creation for the key, and no timeline has its message: the hub pass starts it later. For a delivered message: the agent does not run, and its `updatedAt` is not after its `lastUserMessageAt`, the time of its newest message, so it has not run since |
| `idle` | The agent is idle within its [idle grace](7-run-end.md#idle-grace) of 45 minutes: it may resume. For a delivered message also only after a change since its newest message |
| `ended` | Paseo no longer lists the agent, or the agent is archived, or it neither runs nor is in its idle grace. For a delivered message also only after a change since its newest message |
| `{ failed }` | The creation failed. `failed` is the receipt's reason as the hub pass reports it, `Paseo creation failed: <error>`. Or the start did not happen because the brief's text is unknown: `failed` is that reason, as the hub pass reports it on the `pending` event |
| `unknown` | The lookup failed, the receipt is not a completed creation of the derived agent, its outcome is unknown, or the listing failed |

As for a creation, a run that a message started and that ended or is idle leads to the gate with its role's output when the output appeared after the event, and otherwise to the `failed` question, once the idle grace has passed.

In the flow, an `idle` run whose role's output by [`roleResult`](20-role-results.md) exists after its event counts as ended at once. This holds for every role that the flow reads: the Product Manager, the Architect, the Worker, the Documenter, and the Reviewer and the Fixer of a [pull request](#pull-requests). Only an `idle` run without its output waits through the idle grace, because it may resume. A message that failed or is uncertain in this pass leaves the event `waiting`: the next pass sends it again.

## The step

`flowStep` looks only at the **newest command**: the newest role event of the Product Manager, the Architect, or the Worker, an issue comment that starts with `@pm`, `@architect`, or `@worker` by the owner or the author app. Any command, YADA's or one that the owner posts by hand, moves the flow past the facts before it.

| Facts | Next |
| --- | --- |
| A top-level issue that GitHub shows closed as completed, without a merged pull request of its own | The [closed route](#the-closed-route), before all other rows |
| The issue has no [admission record](#the-admission-record) | For a top-level issue, the [start gate](#the-start-gate) first. Then the next comment of its record, before all rows below |
| A [read](#the-reads) of the issue's pull requests shows an open pull request of a run on an [earlier scope](#earlier-scopes) | Its notice and its close, before all rows below |
| An owner comment names a question ID without the decision marker, and it has no note | The [note](#unmarked-decisions) about the oldest such comment, before all rows below |
| The issue is a [sub-issue of the flow](#sub-issues): its author is `dispatch.agentLogin` and its body's first line is a `yada-subtask:v2` marker | Its [own route](#the-route-of-a-sub-issue), whatever its labels |
| The route has a reason | None: waits with the reason |
| No command since the admission | The [start gate](#the-start-gate), then the command of the route: `@pm`, or `@architect` without Product. A route without both: the [delivery without a plan](#delivery-without-a-plan), with the [delivery gate](#the-delivery-gate-and-the-merge-gate) |
| The newest command is `@worker` | The plan of the newest Architect run goes through the [plan gate](#the-plan-gate) again, and a label that counts leads to the [delivery](#delivery). Without such a plan, a route without the Architect goes on with the [delivery without a plan](#delivery-without-a-plan). Otherwise none: `The Worker command <url> follows no plan of an Architect run.` |
| The newest command is a drift `@architect`, and the issue has `agent:approved`, whose newest event did not add it after that command | `Unlabel`: YADA removes the label ([the drift check](#the-drift-check)), before the rows below |
| Its run is `waiting`, `running`, or `unknown`, or not in `runs` | None: `The <Role> run of <url> has not started yet.`, `… runs.`, or `… has an unknown state.` |
| Its run is `idle` or `ended`, and `roleResult` gives a spec | The [spec gate](#the-spec-gate) |
| Its run is `idle` or `ended`, and `roleResult` gives a plan | The [plan gate](#the-plan-gate) |
| Its creation failed | A [`failed` question](#a-run-without-its-output) with the creation's reason |
| Its run is `idle`, without its output | None: `The <Role> run of <url> is idle without its <spec|plan> and may resume.` |
| Its run is `ended`, without its output | A [`failed` question](#a-run-without-its-output) |

### The closed route

A person can close an issue as completed, or the answer [`done`](#worker-runs) closes it. Then YADA stops its work on the issue. `closedStep` in [src/flow.ts](../src/flow.ts) applies when all of these conditions are true:

- The issue is not a [sub-issue of the flow](#sub-issues).
- Its card in the board read shows it `CLOSED` with the state reason `COMPLETED`.
- The card shows its sub-issues, and none is a sub-issue of the flow of this issue.

In this order:

1. **The reads.** `{ reads: { pulls: [N], states: [N] } }`.
2. **Open again.** When the fresh state does not show the issue closed as completed, the flow of the other rows goes on.
3. **A merged pull request** of its own, a subtask pull request or one of its brief: the flow of the other rows goes on. Its Book check, its Documenter, and its [closure comment](#the-close) follow. This occurs, for example, after a closing keyword.
4. **YADA's closure comment exists** (`closedByYada`): none, `Issue #<n> is closed as completed.`, and the card goes to Done. The [audit stage](23-auditor.md#the-audit-stage) then starts its Auditor.
5. **Otherwise** the closure comment, with the ID `c-` and the first 16 hex digits of the SHA-256 of `["yada.closure.v1.closed", repository, issue]` (`closedClosureId`), through the comment stage (`closedClosureBody` in [src/questions.ts](../src/questions.ts)):

```text
<!-- yada-closure:v1 {"id":"c-…"} -->
YADA stops its work on this issue: GitHub shows it closed as completed, and no pull request of this issue merged.

YADA's open questions on this issue need no answer.
```

The closed route comes before the admission record, so a closed issue gets no new record. It also applies with an open question: the question then needs no answer. It writes no command, question, judgment, or label. An open pull request of the issue stays open: YADA does not review, merge, or close it. The closed route has no Book check and no Documenter, because no pull request of the issue merged.

### The admission record

The admission record is a set of YADA's comments on an issue. It holds the admission time, the route labels, the title, and the text. [src/admission.ts](../src/admission.ts) holds its pure rules. The record gives the issue's [admission](3-current-state.md#admission). Its time is the admission time, and its labels give the route. Its title and text are the issue text of a [brief](#briefs). Only the flow writes records.

The record is a head comment, and for a long text also part comments. Each comment has at most 60,000 characters. Each comment is by `dispatch.agentLogin`, and only that login edited it, as [`trusted`](9-questions.md#posting) requires. A comment has three items:

1. The marker on its first line. The head has `<!-- yada-admission:v1 {"at":…,"labels":…,"title":…,"body":…,"parts":…,"text":…} -->`. Parts 2 to N have `<!-- yada-admission-text:v1 {"body":…,"part":…,"parts":…,"text":…} -->`.
2. The signature `🤖 **YADA**` on its second line.
3. One short sentence.

| Field | Value |
| --- | --- |
| `at` | The pass time, `now` of [the facts](#the-facts) |
| `labels` | The route labels of the issue's current labels, `issueLabels` of the facts, `bug`, `quickfix`, `skip-architect`, and `skip-pm`, sorted (`recordLabels`). `null` when the labels are unknown |
| `title` | The issue's current title, from its role facts |
| `text` | One part of the issue's current body, from its role facts, with CRLF as LF. The head holds part 1 |
| `body` | `sha256:<hex>` of the whole body with LF |
| `part`, `parts` | The number of the part, and the number of parts, N |

The marker's JSON writes `<` and `>` as `\u003c` and `\u003e`, so that no text can end the HTML comment. Each part holds at most 57,000 characters of that JSON, split on whole characters. The split comes from the text alone: two passes with the same text give the same parts.

The record that counts (`admissionRecord`) comes from the earliest trusted head. Its text is part 1, then for each part from 2 to N the earliest trusted part with the same `body` and `parts`. A missing part, or a joined text whose digest is not `body`, gives a reason instead of the text. A head or part whose fields have the wrong types is not a comment of the record.

An admitted issue without a head that counts gets one comment of its record in each pass (`admissionWrite`). The comment is its one write in that pass. The issue gets no command, no start, and no card move: `flowCards` gives no move for an `Admission` step. The order is each missing part from 2 to N, then the head. Parts without a head have no effect. The step reads nothing first. A sub-issue gets its record too. Once any head counts, the issue gets no more comments of the record. The write is the action `Admission`, `{ id, at, body }`, with `id` the head's `head`, or `part-<n>@<body>` for a part. Before it posts a comment of the record, the [comment stage](9-questions.md#posting) reads the issue's comments again. It does not post a comment that the agent login posted already. A text of 130,000 characters gives three comments in three passes: parts 2 and 3, then the head. The parts and the head must have the same digest. An edit between the passes changes the digest, so the next pass writes the parts of the new text.

The admission time is the time of the pass that writes the head. A command before that time is not a role event of the admission, and does not count. The first command after the head is keyed by the head's `at`.

A record that counts holds the issue text of its admission. `recordText(record)` gives `{ title, body }`, or `{ reason }`: the reason of a missing part or of another digest, or `The admission record <url> holds no text.` for a head with `null` for its title or its text.

**Re-admission.** The owner deletes the head of YADA's record. The next pass finds no head that counts. It writes a new record at its pass time, with the issue's labels and text at that time. The issue then starts again at its first step, with new command keys from the new admission time. A move into Planned again admits nothing new: a resume that sets the Status Planned again keeps the record and the command keys. A pull request of a run on the earlier scope does not count ([earlier scopes](#earlier-scopes)).

#### Earlier scopes

An agent of the earlier scope can run on after a re-admission and open a pull request. A pull request is of an earlier scope when its body names an admission, `the text of issue #N at its admission of <time>`, and that time is not the issue's admission time ([`earlierScope`](19-role-events.md#earlier-scopes)). A time without a fraction, such as `08:29:40Z`, matches an admission time in the same second, such as `08:29:40.009Z`. The [Worker prompt](17-role-prompts.md) tells the Worker to link its brief in the body, not to copy this line. A brief of a spec or a plan names a revision, not an admission. Such a pull request is not part of the current scope:

- It gives no [role event](19-role-events.md#earlier-scopes), so no Reviewer or Fixer starts for it.
- After the closed route and the admission record, `flowStep` ignores it (`currentScope` in [src/flow.ts](../src/flow.ts)). It is then not in the role facts or in the [reads](#the-reads) of the issue's pull requests. The pull requests of another admitted issue go by that issue's admission time in `admitted`. Thus it is no subtask pull request and satisfies no predecessor. It is also no [result](20-role-results.md) of the current Worker.
- While a read of the issue's pull requests shows it open, the issue's write is its close (`earlierPull`). The pull request with the lowest number comes first. The action is `Withdraw`, `{ id, body, pullRequest: { number, id, url } }`. First the pass reads the comments of the pull request again and posts the notice on it. When the notice result is `posted` or `exists`, the pass closes the pull request with `closePullRequest` in [src/github.ts](../src/github.ts).
- The notice ID is `n-` and the first 16 hex digits of a SHA-256 (`earlierScopeNoticeId` in [src/questions.ts](../src/questions.ts)). The hash input is `["yada.notice.v1.earlier-scope", repository, issue, pull request number]`. The body has two lines: the marker `<!-- yada-notice:v1 {"id":"n-…","admitted_at":"<admission time>"} -->`, and `YADA closes this PR: a run on the earlier scope of #N opened it. The current scope is the text of issue #N at its admission of <admission time>.`

A pull request that names no admission counts as before. The flow reads no progress comment of a Worker, such as `ST-1 of #N: in review in #M`. Thus a progress comment of the earlier Worker changes nothing. The Worker's blocked comment has its command's `Brief:` line when the command has one ([chapter 17](17-role-prompts.md)). `currentScope` also removes from the role facts each `[paseo-worker:blocked]` comment whose body is of an earlier scope by `earlierScope`. Thus such a comment is no result of the current Worker. A blocked comment that names no admission counts as before.

A spec or a plan is its comment, with the comment's body as created, its creation time, and the revision and `blocked` value of its end marker. The run's key is the [event's key](18-event-input.md#starting-a-role-agent), `roleKey(repository, role, event ID)`.

### Unmarked decisions

Only a comment with the [decision marker](18-event-input.md#decisions) is a decision. A comment that names a question but has no marker reaches no agent. So YADA posts one note on the issue about such a comment (#627). `decisionNote` in [src/flow.ts](../src/flow.ts) finds the comments, after `currentScope`. A comment gets a note when all of these are true:

- Its author is the owner or the author app. In [login mode](#login-mode) it is the login's comment that is no agent text (`ownerText`).
- It is on the issue, or on a pull request of the issue in the role facts that is not merged.
- Its body as created names a question ID: `q-` and 16 hex digits.
- It has no decision marker, and its first line is not an answer, `yada q-… <word>`.
- None of its first three lines starts with `<!-- yada-`, YADA's signature `🤖 **YADA**`, or the signature of a role, `signatures` in [src/role-result.ts](../src/role-result.ts). Thus YADA's comments, its notes too, and the outputs of the roles get no note.
- No decision by the owner or the author app on the issue or on such a pull request comes after it.

The oldest such comment without its note comes first, one in each pass. The action is `Notice` with `stays: true`. The note does not move the card. The comment posts put it on the issue. The rule also applies to the comments from before it. Thus an issue with an old decision without the marker gets the note in its next pass.
The note ID is `decisionNoteId` in [src/questions.ts](../src/questions.ts): `n-` and the first 16 hex digits of the SHA-256 of `["yada.notice.v1.decision", repository, issue, comment URL]`. `decisionNoteBody` writes the note. Its first line is the marker `<!-- yada-notice:v1 {"id":"n-…","comment":"<comment url>"} -->`. Its second line mentions the owner and names the comment and its question IDs. It says that YADA does not give the comment to the agents as a decision. Its third line gives the marker line for a new comment: `<!-- yada-decision:v1 {"replaces":[<the question IDs>]} -->`. The marker line is inside backticks in a sentence. Thus the note itself is no decision. It also says not to edit the old comment, because YADA reads each comment as created.

### The start gate

Before the first command of a top-level issue, `flowStep` checks the issue's **blockers**. The blockers are the issues that natively block it, as its card in the board read shows them (`blockedBy`). A top-level issue is an admitted issue that is not a [sub-issue of the flow](#sub-issues). "No command since the admission" means that the issue has no Product, Architect, or Worker event since its admission. The gate applies before `@pm` or `@architect`.
The gate also applies before the [admission record](#the-admission-record) of a top-level issue without one whose card has no parent (`topLevel` in [src/flow.ts](../src/flow.ts)). Thus a blocked issue gets its record, and its admission time, only when the gate passes. A card with a parent gets its record first, as before. On a route without both, the [delivery gate](#the-delivery-gate-and-the-merge-gate) replaces it before the `@worker` of the [delivery without a plan](#delivery-without-a-plan). `startGate` and `blockerGate` in [src/flow.ts](../src/flow.ts) apply it.
**The early stacked start.** Before the admission record, a stack-ready blocker passes the gate on the Worker route. The issue's current labels must give that route, without Product and the Architect (`workerLabels`, `earlyStart`, and `topStack` in [src/flow.ts](../src/flow.ts)). [The stack of a top-level issue](#the-stack-of-a-top-level-issue) gives the conditions. The step reads the blocker's pull requests first. The issue then gets its record, and the [delivery gate](#the-delivery-gate-and-the-merge-gate) gives its first `@worker`. An issue with Product or the Architect keeps the start gate of plan ahead.

The gate checks in this order:

1. The board read does not show every blocker (`blockedBy` is `null`). The issue waits: `It has more blockers than the board read shows.`
2. A blocker is closed with a state reason other than `COMPLETED`, for example `NOT_PLANNED` or `DUPLICATE`. The first such blocker in GitHub's order without its notice gets one: the `Notice` action, a [blocker notice](9-questions.md#identities-and-markers) to the owner on the issue. Each pass posts one notice at most. When each such blocker has its notice, the issue waits with the column Stuck.
3. A blocker is open and does not pass. An open blocker passes when YADA [follows](#the-delivery-gate-and-the-merge-gate) it and its `plan` or its `code` is true: its plan is approved, or its code merged. This is **plan ahead**: the issue plans while its blocker delivers. The issue waits: `It waits for #<n>, #<m>.` The list has each blocker that is not closed as completed and does not pass, in GitHub's order, by `waitsFor` in [src/split.ts](../src/split.ts).
   A blocker of another repository never passes while it is open. It has its full name, `issueRef` in [src/split.ts](../src/split.ts), for example `It waits for example-org/widget-app#2018.`
4. Each blocker is closed as completed or passes, or the issue has no blocker. The command, or the comment of the record, follows as without the gate.

The wait of step 2 starts with the list of step 3, for example `It waits for #7, #9.`. Then it adds one sentence for each blocker of step 2: `#<b> was closed with state reason <reason>: <notice url>.`, with the full name for a blocker of another repository. `<reason>` is GitHub's `stateReason`, or `none` when GitHub gives none. A notice exists when YADA's [comment that asks](9-questions.md#the-comment-that-asks) finds it.
A notice has no answer. The owner removes the blocked-by relation, reopens the blocker, or moves the issue's card to Done. When the relation is gone, or the blocker is closed as completed, the gate passes, and the command moves the card to In work. After the owner reopens a blocker, the issue waits for it with `It waits for #<b>.`, and its card stays in Stuck.

The gate applies to the blockers of each repository that the board read shows. The [blockers read](3-current-state.md#the-blockers-read) shows those of the repositories in `github.blockerRepositories`.
The gate does not apply after the first command, so a blocker that someone adds later does not stop the work that started. A new plan revision of a blocker also does not stop it. The [delivery gate](#the-delivery-gate-and-the-merge-gate) can still hold the first `@worker`, and the merge gate holds each merge. Thus a planned-ahead issue gets its Product and Architect runs and its gates as other issues. Its delivery waits for the code merge of each open blocker, and the [drift check](#the-drift-check) compares its plan with `origin/<baseBranch>` first. A command that the owner posts by hand is a command since the admission. A sub-issue of the flow keeps the rules of [its route](#the-route-of-a-sub-issue). When the board read has no card of the issue, the gate passes. In hub mode the board read always has it, because the admission comes from the card.
In hub mode, the pass [holds](21-hub-mode.md#the-pass) an issue that the gate holds at step 3 when an open blocker is not followed or is held. The issue must also have no parent, and its card must be in Planned. The pass then reads nothing for it. An example: #7 waits for #8, and the pass holds #8. Then the pass holds #7 too. When each open blocker is followed and not held, the pass does not hold the issue. Its pass reads it, and the gate decides from the progress of its blockers.

### The delivery gate and the merge gate

`blockerGate` in [src/flow.ts](../src/flow.ts) also applies two more gates to the blockers of a top-level issue's card. Their order of checks is that of the [start gate](#the-start-gate). First, a board read without every blocker waits. Then a blocker closed with another reason than completed gets the same blocker notice and the wait in Stuck. Then the open blockers decide. A blocker closed as completed passes each gate. Only the wait for the open blockers differs.

**Blocker progress.** `blockerProgress(facts)` gives the progress of an issue as a blocker: `{ plan, code }`, or the pull request reads that it needs first.

- `plan` is true when `agent:approved` counts for the plan of the issue's newest Architect run.
- `code` is true when each subtask of that plan has a merged pull request on the issue or on its sub-issue of the flow. A sub-issue of the subtask that is closed as completed also counts.
- On a route without the Architect, `code` is true when a pull request of ST-1 or of the brief merged.
- A pull request of an [earlier scope](#earlier-scopes) does not count.
- A [sub-issue of the flow](#sub-issues), or an issue whose route has a reason, has neither.

YADA **follows** a blocker when all of these are true (`followedBlocker`):

- The blocker is open, in the project's repository.
- Its card in the board read has no parent.
- Its card is in Planned, In work, AI review, Stuck, Blocked, or Waiting for domain review.

The pass settles the progress of each followed blocker that is an admitted issue ([the pass](#the-pass)). It gives that progress to each issue that the blocker blocks, in `FlowFacts.blockers`. A blocker without an entry has neither. Examples are a blocker in another repository, a blocker with its card in another column, and a [held](21-hub-mode.md#the-pass) blocker.

**The delivery gate.** `deliveryGate` in [src/flow.ts](../src/flow.ts) applies it at these points:

- In the delivery of an approved plan, before the [split stage](#sub-issues) and before the first `@worker`.
- In the [delivery without a plan](#delivery-without-a-plan), before its `@worker`.

An open blocker passes when its `code` is true. A stack-ready blocker also passes it in two deliveries (`earlyStart`): the delivery without a plan, and the delivery of a plan with one subtask. Then the first `@worker` has the Stack line of [the stack of a top-level issue](#the-stack-of-a-top-level-issue). The [drift check](#the-drift-check) does not apply, because the blocker's code has not merged. A plan with two or more subtasks waits for the code merge. Otherwise the issue waits: `It waits for the code merge of #<n>, #<m>.` The list has each open blocker that does not pass, in GitHub's order. A blocker of another repository has its full name. The gate applies only while the issue has none of these:

- a Worker command since its admission;
- a sub-issue of the flow in the board read;
- a split comment of the plan.

Thus a delivery that started goes on.

**The merge gate.** It holds each `Merge` write of the [merge rule](#the-merge-rule). This includes a subtask pull request, a pull request of a brief, and a docs pull request of the issue. It also includes a pull request of a sub-issue of the flow. For a sub-issue, the gate checks the blockers of its parent's card. Its notice goes on the sub-issue, whose merge it holds. An open blocker never passes the merge gate. This is also true when the code of the blocker merged, and when someone added the blocker after the first command. The pull request waits: `PR <url> waits for the close of #<n>, #<m> as completed.` A blocker closes only after its Book check and its Documenter ([the close](#the-close)). Thus a blocked issue does not merge before the Book pass of its blocker.

With a blocker closed with another reason, the wait first names the open blockers that do not pass, when there is one. Then it adds the sentence of each such blocker, as in the start gate. An example: `It waits for the code merge of #7. #9 was closed with state reason NOT_PLANNED: <notice url>.`

### The drift check

The code of a blocker can change the files that a plan names after the Architect wrote the plan. Thus YADA compares the plan's base with `origin/<baseBranch>` before the delivery starts. `driftCheck` in [src/flow.ts](../src/flow.ts) applies the check in the delivery of an approved plan, after the [delivery gate](#the-delivery-gate-and-the-merge-gate) and before the split stage and the first `@worker`. It applies only when all of these are true:

- The issue is a top-level issue, and its card in the board read shows a blocker, open or closed.
- The delivery did not start. The issue has no Worker command since its admission, no sub-issue of the flow, and no split comment of the plan.
- The key of the command of the plan's run, the newest Architect event, does not start with `architect@drift-`. Thus each approval chain gets one check.

The base is the `commit=` value of the plan's end marker (`endMarkers` in [src/hub-plan.ts](../src/hub-plan.ts)). The step first asks for the read `changes: [base]`. The runner gives `changes[base]` ([the reads](#the-reads)). A changed file counts when its full path occurs in the plan's body between two characters outside `[A-Za-z0-9._/-]` (`namesPath`). The start and the end of the body count as such characters. Thus `src/flow.ts` counts in `` `src/flow.ts` `` and in `(src/flow.ts)`, but `flow.ts` and `src/flow` do not count there.

Without a counted file, the delivery goes on. A counted file, a plan without `commit=`, or changes with a reason give `@architect`. Its key is `architect@drift-r<R>`, with `R` the plan's revision. Its [brief](#briefs) is the brief of the Architect. Its relay starts with `The blockers of #<N> merged their code.` Then it has one of these:

- For counted files: `origin/<baseBranch> moved from <base>, the base of the approved plan revision <R> (<plan url>), to <head>. These files that the plan names changed:`, and then one line `` - `<path>` `` for each counted file, in the order of the read.
- Without `commit=`: `YADA cannot compare the plan with origin/<baseBranch>: its end marker names no base commit.`
- For a reason: `YADA cannot compare the plan with origin/<baseBranch>: <reason>`.

The issue still has `agent:approved` of the old plan. That label would not count for the new plan, and the [plan gate](#the-plan-gate) would wait for its removal. Thus the step is `Unlabel` (`staleApproval`) while all of these are true:

- The newest command is a drift `@architect`.
- The issue has `agent:approved`.
- No event added that label after that command.

The runner removes the label. A label that someone adds after the command stays. The new plan then goes through the plan gate, and its approval starts the delivery without a second check.

### The spec gate

The approval label is `agent:spec-approved`, the next role the Architect, or the Worker on a route without the Architect, and the question `review`, with question ID `questionId(key, "review")`. In this order:

1. **The label counts.** The issue has the label now, and its newest label event added it after the spec's creation, by the owner or the author app (`labelState`, [exception E-2](2-architecture.md#design-principles)). A label that the author app added also counts at any time when YADA recorded a passed judgment of this spec (`approval` in [src/flow.ts](../src/flow.ts)). YADA adds its label only after that judgment, and GitHub can give the spec a creation time after the judgment and the label. For this rule, the judgment has the same operation, point, result URL and digest, and any recognized ruleset. It has at least one answer, and each answer is sure and favorable (`passedJudgment` in [src/judgment.ts](../src/judgment.ts)). A ruleset change does not make YADA's label stale. Next: `@architect` with the key `architect@spec-r<revision>`, with the [relay](#the-relay) of the approval when the author app added the label, and the spec as its [brief](#briefs). An owner's own label needs no relay. In [login mode](#login-mode) YADA's label and the owner's have the same actor, so a label with an `approve` answer or a passed judgment always carries its relay, also when the owner added it. On a route without the Architect, the [delivery without a plan](#delivery-without-a-plan) instead, whose first `@worker` carries that relay.
2. **The labels are unknown**: `issueLabels` is `null`. None: `The labels of issue #<n> are unknown, so the label agent:spec-approved does not count yet.`
3. **The label does not count**, but it is on the issue. Another account added it, or GitHub does not show the event that added it yet. Or the label was added at or before the spec, by the owner, or by the author app without a passed judgment. None: `The label agent:spec-approved does not count for <url>: it was added before it, or by another account, or GitHub does not show the event that added it. Remove it so that YADA can add it.` A label that the issue does not have now is absent, whatever its events show, and the next steps decide.
4. **The owner answered `approve`.** Next: add the label.
5. **The owner answered `retry`.** Next: `@pm` again, with the key `pm@<question ID>`, the answer as its relay, and its [brief](#briefs).
6. **The question is asked**, without a valid answer. None: `Question <id> waits for an answer: <url>`, and the card goes to [Stuck](#the-board).
7. **A recorded judgment passed.** Next: add the label.
8. **The spec has mockups**, a `**Mockups:**` line that names an actual mockup ([`specRequest`](10-judgments.md#the-spec-judgment) gives `null`). Next: the question, without a judgment.
9. **A recorded judgment did not pass.** Next: the question, with the judgment's block, which lists each answer and marks the problems and the uncertain answers.
10. **This pass's call failed.** When the failure is permanent, or `now` is 60 minutes or more after the spec's creation, next: the question with `Judgment: unavailable. <reason>`. Otherwise none, with the failure's reason: a later pass calls again.
11. **Otherwise** the judgment: the [spec judgment's](10-judgments.md#the-spec-judgment) request for the spec.

A judgment is recorded like every [judgment](10-judgments.md#recorded-judgments): a `yada-judgment:v1` comment by the agent login, whose subject is the run's key as `operation_id`, the role `Product` as `point`, the spec's URL, and the `sha256:` digest of the spec's body as created. Its ruleset is `yada.judgment.v3`, and its ID is `judgmentId(key, "yada.judgment.v3")`. `recordedJudgment` accepts only v3 at this gate. A passed judgment approves this verification gate.

### The plan gate

The plan gate is the spec gate with the label `agent:approved`, the question `approval`, and `@architect` for a retry. A label that counts leads to the [delivery](#delivery), with the relay of the approval, instead of one command. It differs in these ways too:

- A plan with `blocked=true` always asks a `failed` question, whatever its labels: `The plan <url> of revision <n> is blocked. YADA does not approve a blocked plan yet: answer its blocking questions in your retry.` Its `retry` posts `@architect` again.
- The Decisions API checks that the Architect wrote a plan, is not blocked, and keeps each requirement and each Done-when item of its brief ([the plan gate's questions](10-judgments.md#the-plan-gate)). It does not grade scope or task quality. The plan's `blocked=true` marker still asks a `failed` question before any judgment.
- The judgment's ruleset is `yada.judgment.v4`, and its ID is `judgmentId(key, "yada.judgment.v4")`. A v3 record of a plan does not count, so YADA judges that plan again, unless YADA asked its question or its label counts.
- The judge gets the brief that the Architect's command names ([briefs](#briefs)): with a counting `agent:spec-approved`, the newest spec's body. Otherwise it gets the issue's title, a blank line, and its text from the [admission record](#the-admission-record). Only the judgment request needs the brief. When its text is unknown, the request waits with the reason of a command's brief: `The text of issue #<n> at its admission of <time> is unknown: <reason>`. A counting label, an answer, an asked question, or a recorded judgment does not wait.
- After a recorded judgment that did not pass, the `@architect` of a `retry` answer holds the [relay](#the-relay), a blank line, and the judgment's block. The Architect so reads each answer, for example `- plan_keeps_brief: no, 0.97 (problem)`. Its key stays `architect@<question ID>`.

### A run without its output

A run that ended without its spec or plan asks a `failed` question with question ID `questionId(key, "failed")` and the statement `The <Role> run of <event url> ended without its <spec|plan>. Its reply: <reply url>.`, or `… It left no reply.`, with the [signed reply](20-role-results.md#the-results) of the role. A run whose agent's [tool call hung](7-run-end.md#a-hung-tool-call) asks the same question, and its statement starts with `Tool call hung: the command \`<command>\` gave no result for <minutes> minutes, so YADA ended the run.`. A run whose agent's [permission request waited](7-run-end.md#a-hung-tool-call) asks the same question. Its statement starts with `Permission request pending: <tool> \`<command>\` waited <minutes> minutes with no answer, so YADA ended the run.`. Without a command, the statement has no command. This holds for every role's `failed` question of that run. A run whose creation failed asks the same question with the statement `The <Role> run of <event url> did not start. Paseo creation failed: <error>`, and a run whose brief's text is unknown with `The <Role> run of <event url> did not start. <reason>`. The question's ID derives from the event's key, so a restart finds it and asks no second one. The hub pass reports that creation as `failed` only in the pass that made it, and later passes as `exists` with the same reason, without a failure ([results](21-hub-mode.md#results)): the question carries it to the owner. A valid `retry` answer posts the role's command again, with the key `<pm|architect>@<question ID>` and the answer as its relay. The hub pass gives that command to the issue's [living agent](21-hub-mode.md#living-agents) of the role as a message, or to a new agent when none lives, for example after an archive over its turn. An asked question without an answer waits, and the card goes to Stuck.

## Delivery

After the plan's approval, YADA takes each subtask of the plan to a merged pull request, and then closes the issue. The Hub's rules start the Reviewer and the Fixer from the pull requests' [events](19-role-events.md#the-rules): YADA writes for them only where Coordinator asked Alex. The delivery is part of `flowStep`, so it makes at most one write per issue and pass, and every write is a fact on GitHub that the next pass reads.

The approved plan is the plan of the [plan gate](#the-plan-gate) whose label counts. [`hubPlan`](17-role-prompts.md#reading-an-architect-plan) reads its subtasks with the issue's number: `### ST-n` with their predecessors `ST-k`, `#M ST-k`, and `#M`. The delivery takes them in ST number order. Before the [split stage](#sub-issues) and the first `@worker`, the [delivery gate](#the-delivery-gate-and-the-merge-gate) applies, and then the [drift check](#the-drift-check). A plan that it cannot read, or whose comment URL does not end with `#issuecomment-<ID>`, asks a `failed` question, ID `questionId(key, "failed")` with the Architect run's key, and the statement `The plan <url> of revision <R> cannot be delivered: <reason>.`, such as `its heading "### ST-4b: Split" cannot be read` or `its URL names no comment ID`. Its `retry` posts `@architect` with the answer.

### The reads

The delivery first asks for its reads, `{ reads: { pulls, states } }`, and the runner calls `flowStep` again with them, and again while a step asks for a read that the runner has not made yet. Each read is made once per pass, also the read that a [brief](#briefs) asks for:

- `pulls`: the subtask and docs pull requests of the issue, of each of its sub-issues of the plan, of each issue M that a `#M ST-k` predecessor names, and of each issue of a sub-issue's [stack](#the-stack-of-a-sub-issue), from `readSubtaskPullRequests` with the issue's pull requests of the hub pass's [branch list](19-role-events.md#the-branch-list). A branch list that the hub pass cannot read fails each of these reads with its reason. The pass reads the pull requests of an issue at most once, also when a parent and its sub-issue both ask for them. A send pass takes them from the issue's [pulls file](21-hub-mode.md#the-read-cache) when three conditions are true. The file has the key of the hub pass's probe. The file is under 10 minutes old. No pull request in the file is open. Otherwise the pass reads them, and with a key it writes the file. A pull request of the issue's branch list that the key does not hold gives a read without a file.
- `states`: the state of the issue and of each issue M that a `#M` predecessor names, `{ id, state, stateReason }` of the issue's item in the board read. For an issue that the board read does not list, the pass reads `readIssueState` ([GitHub calls](12-delivery.md#github-calls)) once. The [close stage](12-delivery.md#the-close-stage) still reads the state again before each close.
- `issues: true`, which the [P2 triage](#p2-triage) asks for: `filed`, the repository's open and closed issues that the author app created, from `listIssuesCreatedBy` with the author app's login.
- `order: true`, which two or more due [Worker starts](#worker-starts) ask for, `{ reads: { pulls: [], states: [], order: true } }`: `order`, the card order that [`readBoard`](3-current-state.md#reading-the-board) gave at the start of the pass. The runner sends no query for it, and each issue that asks for it gets the same order.
- `cards: [M]`, which a plan with two or more subtasks asks for, `{ reads: { pulls: [], states: [], cards: [M] } }`. It asks after the `pulls` read, for each issue M of a `#M ST-k` predecessor that has no merged pull request `ST-k of #M`. It asks only when the board read has no card of M, or a card of M without its sub-issues. The [cheap list](3-current-state.md#reading-the-board) gives such a card when M is not admitted, not a child of an admitted issue, and not an audit candidate. YADA [archives](8-board.md#the-archive-of-a-done-card) the card of a closed M, so the board read can have no card of M. `cards[M]` holds M's sub-issues from one `readSubIssues` of M in [src/github.ts](../src/github.ts), also when M has no card on the board. The predecessor then takes M's sub-issues from that read. A read without them waits, and asks no read again in the pass (#391).
- `changes: [base]`, which the [drift check](#the-drift-check) asks for, `{ reads: { pulls: [], states: [], changes: [base] } }`: `changes[base]`. The runner fetches `origin/<baseBranch>` in `dispatch.checkout` with `fetchOrigin` one time per pass, before the first such read. Then `changedFiles(checkout, base, baseBranch)` in [src/git.ts](../src/git.ts) gives `{ head, files }`: the commit of `origin/<baseBranch>` and the output of `git diff --name-only --no-renames <base> <head>`. A rename thus gives the old path and the new path. A base that the checkout does not have gives `{ reason: "the checkout has no commit <base>." }`. A failed fetch or a failed `git` command fails the issue's reads, and its `flow` is `failed`. The pass reads the changes since a base one time.
- `workflowRuns: [workflow]`, which a [gate](#gates) or [its dispatch](#the-dispatch-of-a-gate) asks for, such as the [project gate](22-flow.md#gates) with `{ reads: { pulls: [], states: [], workflowRuns: ["external-review.yml"] } }`: `workflowRuns[workflow]`, from one `readWorkflowRuns` per workflow and pass in [src/github.ts](../src/github.ts), for each issue that asks. It reads `GET /repos/<owner/repo>/actions/workflows/<workflow>/runs?event=workflow_dispatch&actor=<agentLogin>&created=>=<date 30 days before the pass>&per_page=100&page=<n>` at `GITHUB_GRAPHQL_URL` without `/graphql`, page by page until it has `total_count` runs. Each run gives `{ id, url, title, status, conclusion, createdAt }` from `id`, `html_url`, `display_title`, `status`, `conclusion`, and `created_at`. An HTTP error gives `GitHub returned HTTP <status>.`, and a malformed page `Cannot read the runs of workflow <workflow>.` A failed read gives `workflowRuns[workflow]` its reason, and the issue waits.
- `threads: [pr]`, which a [gate](#gates) asks for, such as the [project gate](22-flow.md#gates), `{ reads: { pulls: [], states: [], threads: [pr] } }`: `threads[pr]`, from one `readReviewThreads(connection, repository, pr)` in [src/github.ts](../src/github.ts) per pull request and pass. Its GraphQL query `ReviewThreads` reads `reviewThreads(first: 100)` of the pull request page by page, each thread with `id isResolved isOutdated path line originalLine` and its first comment's `url body author`, one point per page. The pull request read does not hold them, so that no other read pays for them. Each thread gives `{ id, resolved, outdated, path, line, author, body, url }`, with `originalLine` for a thread without a `line`. A malformed page gives `Cannot read the review threads of pull request <owner/repo>#<number>.` A failed read gives `threads[pr]` its reason, and the issue waits.
- `owned: [c]`, which a sub-issue's first `@worker` and a retry on it ask for, `{ reads: { pulls: [], states: [], owned: [c] } }`: `owned[c]`, from `readIssue` of `c` and `ownedBody(issue, dispatch.agentLogin)` in [src/request.ts](../src/request.ts), the newest body version whose editor is the agent login, with or without `[bot]`, or the body of an issue that nobody edited. A history without such a version, or whose newest one GitHub deleted, becomes `owned` with its reason. A failed read gives the issue no write, and its `flow` is `failed`.

A subtask pull request of issue N is a pull request of the same repository that cross-references N, or that the [branch list](19-role-events.md#the-branch-list) gives for N. Its facts must give it a subtask of N (`pullRequestSubtask` in [src/events.ts](../src/events.ts)). The facts count in this order:

1. **The lead.** The label `agent:subtask` and the lead `ST-<n> of #N` ([`pullRequestLead`](19-role-events.md#the-pull-requests-of-an-issue)) give ST-n.
2. **The closing reference.** The label `agent:subtask` and a closing reference to N: `closingIssuesReferences` holds N.
3. **The branch.** A head branch that starts with `yada/issue-<N>-`, also without a label.

Rules 2 and 3 give ST-n for a head branch `yada/issue-<N>-st-<n>-…` or `yada/issue-<N>-st-<n>`. Otherwise they give `brief`, the pull request of the issue's own brief. A `brief` pull request counts as ST-1 in a [delivery without a plan](#delivery-without-a-plan). On [a sub-issue](#the-route-of-a-sub-issue), it counts as the subtask of the sub-issue. A subtask of a plan on the issue counts only an ST-n. Thus a missing or wrong lead does not lose a finished pull request. For example, PR #134 of #125 had `agent:subtask`, `Closes #125`, and the branch `yada/issue-125-st-5-auditor-outputs`, but no lead. It is ST-5 of #125. A pull request with the label `agent:docs` counts only by its lead. A subtask has a merged pull request when one of its subtask pull requests is MERGED. Its open pull request is its open one with the highest number. The same facts give the same pull request on each pass.
A docs pull request of issue N is a pull request of the same repository that cross-references N or that the branch list gives for N, is labeled `agent:docs`, and whose lead is one of the Documenter's leads for N: `Docs for #N`, `Docs audit for #N`, or `Docs consistency, found while documenting #N`. Its `st` is `docs`. The [Documenter's step](#documenter) delivers it.

### Sub-issues

A plan with one subtask gets no sub-issue. A plan with two or more gets one native sub-issue per subtask, made by the [split stage](13-splits.md#the-split-stage) of chapter 13, before any Worker starts. Its plan to split is `{ hub: { revision, body } }`, with the plan's revision and body as created, and one task per subtask: `ST-n`, the heading's title, the subtask's text as its scope, and as its blocked-by the `ST-k` predecessors in the same plan. The children are [sub-issues of the plan](13-splits.md#the-plan-to-split): title `<issue title> / ST-n: <heading title>`, the description with first line `<!-- yada-subtask:v2 {"parent":N,"plan":<plan comment ID>,"st":"ST-n"} -->`, the subtask's text, the plan's link and revision, and the full plan text, the card in Planned, and the native blocked-by relations of the `ST-k` predecessors. Until the issue has the split comment of that plan, the delivery's write is the split stage, which creates one child per pass and then posts the split comment, as chapter 13 does. The split stage comes before the reads. A stop at any point leaves facts from which the next pass makes what is missing.
A child is identified by its parent and its `ST-n`, not by the plan comment, also under the earlier marker that names no plan. So an approved later revision of the plan keeps the children of the subtasks that it still has: its split stage finds them, creates children only for its new subtasks, adds its new blocked-by relations, and posts its own split comment. Once the split comment of the approved revision exists, these writes come first, one per pass, in this order:

1. **Retire.** An open child of the issue whose `ST-n` the revision no longer has, the lowest number first, gets a comment and its close as not planned. The comment's marker is `<!-- yada-notice:v1 {"id":"n-…","plan":"<plan url>"} -->`, with the ID `n-` and the first 16 hex digits of the SHA-256 of `["yada.notice.v1.retired", repository, issue, child]`, and its text `YADA closes this sub-issue as not planned: the approved plan <plan url> of #<issue> has no ST-n.` (`retiredNoticeBody` in [src/questions.ts](../src/questions.ts)). The [comment posts](9-questions.md#posting) post it on the child, after a fresh read of the child's comments, and once it is posted or exists, the [close stage](12-delivery.md#the-close-stage) closes the child as not planned.
2. **Retitle.** An open child whose title, as the board read shows it, is not the title of its subtask's heading in this revision gets that title, with `updateIssueTitle`. A child without a title in the read keeps its title.
3. **Unblock.** For each open child of the issue, the lowest number first, whose blockers the board read shows all: each blocker that is also a child of the issue, and that this revision does not name as a predecessor of the child's subtask, loses its relation, with `removeBlockedBy`. This also removes a relation that a person added by hand. A relation to any other issue stays, also to an issue of another repository with the number of a child.

**Describe.** An open child whose marker names another plan comment, or none, gets this revision's description, in plan order, with `updateIssueBody`. Only the marker on the first line, as the board read shows it, tells which plan the description holds, so an edit below that line stays and a closed child keeps its description. The describe write comes after every other write of the delivery. These are the close of a child, the closure, and the pull request step, the Worker, and the first `@worker` of each subtask. A child gets its first `@worker` only after its describe write. So a description that GitHub refuses on each pass holds the first `@worker` of that child. It also holds the first `@worker` of each later child in plan order whose description is also stale. The reviews, merges, and closes, and the first `@worker` of each other child, continue. The issue's `flow` is `failed` while the write fails.
A revision with one subtask makes no child, and still finds, retires, retitles, unblocks, and describes the children of earlier revisions.
Each subtask of a plan with two or more subtasks runs on its child, an issue of its own.
The parent posts the child's [first `@worker`](#worker-starts).
The child's own flow does the rest ([the route of a sub-issue](#the-route-of-a-sub-issue)).
The parent gets no `@worker` for such a plan.
After the split comment, a subtask without a child waits with "It has no sub-issue of #N."
For example, a person removed its sub-issue relation.

A subtask continues on the parent when either condition holds:

- The parent has an open or merged pull request `ST-n of #N`.
- A Worker command names the subtask, and its run waits, runs, is idle without output, or has an unknown state.

Its Reviewer, Fixer, merge, and questions stay on the parent.
A new revision starts no second Worker for it.
A plan with one subtask runs on the parent unless its child from an earlier revision already started.

An idle Worker with a role result no longer keeps a subtask on the parent.
`unfinishedWorker` in [src/flow.ts](../src/flow.ts) applies this rule when delivery selects the subtask's location or an earlier Worker command.
After an Architect retry, the approved plan can thus start a ready child without selecting the earlier blocked Worker's retry again.
[test/flow.test.ts](../test/flow.test.ts) checks this sequence and the child's dependency gates.

A child has started once it has a pull request `ST-n of #<c>` or a Worker command since its admission, among its role events in `admitted`.

### Worker starts

**A child's first `@worker`.** The issue posts it on the child, one per issue and pass, when all of these hold:

- the child has not started;
- it is open, admitted (it is in `admitted`), and its card is in Planned. A card that the owner moved out of Planned, or without a column, holds it;
- every issue that natively blocks it, as the board read shows its relations, is closed as completed. A child whose blockers the board read does not show all waits. The `ST-k` predecessors are such relations ([chapter 13](13-splits.md#the-plan-to-split)). The one exception is the [early start](#the-stack-of-a-sub-issue);
- every predecessor in another issue is satisfied: `#M` by issue M closed as completed, and `#M ST-k` by a merged pull request `ST-k of #M` in the same repository, or by M's child of ST-k closed as completed, in M's sub-issues of the board read or of the `cards` read;
- no Worker command on the issue after the plan that names no subtask has a run that waits, runs, is idle, or has an unknown state: that run may take any subtask.
- its marker names the approved plan: the [describe write](#sub-issues) gave it this plan's description.

The command is `@worker`, without a relay, with the key `worker@admission-<the child's admission time>` and the brief `Brief: the description of sub-issue #<c> by YADA.`, which quotes none of the description. An early start adds its Stack line after the brief line. The step first asks for the `owned` read of `c`, and posts the command only when YADA's description of `c` is known. Otherwise the subtask waits with `The description of sub-issue #<c> by YADA is unknown: <reason>`. The brief names that description: the agent gets the child's description of this plan, which the describe write gave it first, in its [first message](18-event-input.md#the-context). It goes on the child's thread, after a fresh read of the child's comments. A child that waits gives its subtask's wait, such as `Its sub-issue #<c> is held: its card is in Backlog.`, `It waits for #<n>.`, `Its sub-issue #<c> is not admitted.`, `Its sub-issue #<c> waits for the description of the approved plan.`, `Its sub-issue #<c> was closed with state reason NOT_PLANNED.`, or `Sub-issue #<c> delivers it.` once it started.

**`@worker ST-n` on the issue.** A plan with one subtask, without a started child, starts its ST-1 on the issue. The newest Worker command after the plan that names it decides, or else an earlier one that names it and whose run has not ended. Without one, it is ready when its predecessors are satisfied, `ST-k` by a merged pull request `ST-k of #N`, `#M ST-k` and `#M` as above, and no Worker command after the plan that names no subtask has a run that has not ended. It gets `@worker ST-1` with the key `worker-ST-1@plan-r<R>`, R the plan's revision. The first Worker command after the plan carries the [relay](#the-relay) of its approval. Later ones carry none, because the label still counts. A Worker command names subtasks right after the command on its first line: `@worker ST-2`.

**The card order.** When the delivery's first write in ST order is a start and two or more starts are due, the card order decides instead: the step asks for the [`order` read](#the-reads), and the due start whose child's card is highest in the order starts. A due start whose child's card the order does not show waits: `Its sub-issue #<c> has no card in the board's card order.` When none of them has a card in the order, the next write in ST order that is no start is the pass's, and otherwise the issue waits. One due start starts without the read. Independent subtasks run in parallel up to the [capacity](21-hub-mode.md#the-pass): each `@worker` is its own role event, and the next pass starts the next ready one.

### Worker runs

On the issue, the newest Worker command that names a subtask without a merged or open pull request, as [Worker starts](#worker-starts) chooses it:

| Its run | Next |
| --- | --- |
| Waits, runs, or has an unknown state | None: `The Worker run of <url> has not started yet.`, `… runs.`, or `… has an unknown state.` |
| Its creation failed | A `failed` question: `The Worker run of <url> did not start. Paseo creation failed: <error>` |
| Ended or idle with a `[paseo-worker:blocked]` comment ([`roleResult`](20-role-results.md)) | A `failed` question: `The Worker run of <url> reported blocked in <comment url>. Your retry runs the Architect again with your answer.` |
| Idle otherwise | None: `The Worker run of <url> is idle without a pull request for ST-n and may resume.` |
| Ended otherwise | A `failed` question: `The Worker run of <url> ended without an open or merged pull request for ST-n. Its reply: <url>.`, or `… It left no reply.` It also offers `done` |

Each question has ID `questionId(key, "failed")` with the Worker run's key. The `retry` of a blocked Worker posts `@architect` with the answer, key `architect@<question ID>`. Every other `retry` posts `@worker ST-n` again with the answer, key `worker@<question ID>`.
The question of a run that ended without a pull request also has a done line: ``- `yada <question ID> done`: close this issue as completed without a pull request, because no change is necessary.`` The answer `done` closes the issue that the question is on as completed, through the [close stage](12-delivery.md#the-close-stage). A Worker can find that no change is necessary, for example because main already has the fix. On the next pass, a top-level issue takes the [closed route](#the-closed-route), and a sub-issue waits as a closed issue does. No other question offers `done`.

### The route of a sub-issue

A child of the flow takes the Worker's route alone, whatever its labels: `childStep` in [src/flow.ts](../src/flow.ts), in this order.

1. **The reads.** `{ reads: { pulls: [c], states: [c] } }`: its own pull requests and its state.
2. **Closed.** It waits as a closed issue does: closed as completed, its card goes to Done.
3. **A merged pull request** of its `ST-n` or of its brief: its close as completed, through the close stage. It has no Book check or Documenter of its own: its parent runs them for the whole plan.
4. **An open pull request** of its `ST-n` or of its brief, the one with the highest number: the [pull request](#pull-requests) path and the [merge rule](#the-merge-rule), with its [P2 triage](#p2-triage). The merge rule lets it close the child, and no other issue.
5. **A Worker command** since its admission: the newest one's run decides, as for a [delivery without a plan](#delivery-without-a-plan). Its questions are asked on the child, and only its card goes to Stuck. The answer `done` closes the child as completed. It gets no closure comment, and its parent counts its subtask as done. Every `retry`, also of a blocked Worker, posts `@worker` on the child with the answer, the key `worker@<question ID>`, and the brief that names its description by YADA, once the `owned` read finds it known.
6. **Otherwise** none: `Issue #<c> waits for its first @worker from #<p>.`

Its Reviewer, Fixer, P2 triage, and merge act on its pull request, and their questions go on the child.
A child with a [stack](#the-stack-of-a-sub-issue) also reads the pull requests of each issue of its stack, for example `{ reads: { pulls: [c, B], states: [c] } }`. When its newest Worker command has a Stack line, the stack comes before its step 4, and its step 5 is the stack.

### The stack of a sub-issue

A dependent child c can start before its blocker B merges (#698). c then opens its pull request at once, on the branch of B's pull request, and that pull request takes the normal review, as each pull request does. The pull requests of a stack merge together: no pull request of the stack merges until each one is ready, and then B's merges first (owner's rule, 2026-11-24). P is B's open subtask pull request with the highest number, and H is its head. `stackStart`, `stackReady`, `stackStep`, `openStack`, `stackedBranch`, `retryBrief`, `restackReview`, `stackMembers`, and `stackHold` in [src/flow.ts](../src/flow.ts) apply these rules.

**Ready.** For a sub-issue, B is ready at H when these conditions are true:

- B has no merged subtask pull request.
- Each check of `requiredChecks` other than `Paseo review` has `success` on H from its app in `trustedRequiredChecks` (`headCheck`).
- With `humanMerge`, a check of `humanGateChecks` waits for a person, so it does not hold the stack: a required human gate counts once it has a result on H, as in the [merge rule](#the-merge-rule). Then each other check run and commit status of H, except the gates and `Paseo review`, must have `success` or be skipped, as merge-check reads them.
- No Worker run of B and no Fixer run of P waits, runs, has an unknown state, or is idle without its output ([`roleResult`](20-role-results.md#the-outputs)).

The runs and the role facts of B come from `admitted`. Without them, B is not ready. In YADA, whose only required check is `Paseo review`, B is ready once its Worker stopped with P.

**The early start.** The parent posts the [first `@worker`](#worker-starts) of c while B is open when these conditions are true:

- c meets each other condition of the first `@worker`.
- The board read shows exactly one native blocker of c, B.
- B is open, in the same repository, and a child of the same parent by its marker.
- B is ready at H.

The command keeps its key and brief, and adds the line `Stack: PR <P url> of #<B> at <H>.` after the brief line. Otherwise c waits as before: `It waits for #<B>.` A child with two blockers, or with a blocker of another parent or repository, waits for the close of each.

**The stack.** c has a stack when its newest Worker command has a Stack line, right after its `Brief:` line (`stackLine`). The [Worker prompt](17-role-prompts.md#stacked-branches) carries the line out. Each command of a Stack line expects c's pull request, with the head branch of P as its base and the line `Stack: on #<P number>` in its body. When c has an open pull request already, the command expects the stacked comment instead.

Without an open or merged pull request of c (`stackStep`):

| Facts | Next |
| --- | --- |
| The pull request of the Stack line is closed without a merge | The closed-stack question, also while the run runs |
| Otherwise | As in [Worker runs](#worker-runs), with the retry's Stack line. A run that ended with only a stacked comment ended without its pull request |

With an open pull request of c, before the [pull request](#pull-requests) path (`openStack`):

| Facts | Next |
| --- | --- |
| The pull request of the Stack line is closed without a merge | The closed-stack question |
| It merged, and c's pull request has a base other than [`baseBranch`](3-current-state.md#configuration) | The write `Retarget`. `retargetPullRequest(connection, repository, { pullRequestId, number, base })` in [src/github.ts](../src/github.ts) sets the base of c's pull request to `baseBranch` with one REST request at `GITHUB_GRAPHQL_URL` without `/graphql`. The request is `PATCH /repos/<owner/repo>/pulls/<number>` with the JSON body `{ base }` and `Content-Type: application/json`. An HTTP error fails with `GitHub returned HTTP <status> for the base <base> of pull request <owner/repo>#<number>: <message>`. An answer without the same node ID, number, and `base.ref` fails with `GitHub did not confirm the base <base> of pull request <owner/repo>#<number>.` GitHub can apply the new base also when the write fails here. The next pass then reads that base and makes no second write. GitHub sets that base itself when it deletes the merged branch. The base comes from `baseRefName` of the pull request read. A read without it waits: `The base branch of PR <url> is unknown.` |
| P is open, and c's newest Worker command came after c's pull request opened, a restack, without its stacked comment | Its run decides. It waits while the run waits, runs, or has an unknown state. While the run idles: `The Worker run of <url> is idle without its stacked comment for PR <url> and may resume.` Otherwise a `failed` question: `The Worker run of <url> ended without its stacked comment for PR <url>.`, with its reply or `It left no reply.`, or the question of a run that did not start or reported blocked. Its `retry` posts `@worker` with the answer, the key `worker@<question ID>`, and the retry's Stack line |
| P is open, no run of c's Worker and no Reviewer or Fixer run of c's pull request has to end first, and B is ready at a head H2 other than the base of c's branch | `@worker` with `Stack: PR <P url> of #<B> at <H2>. Your branch <branch> is on <base>.`, key `worker@stack-<H2>` |
| Otherwise | The [pull request](#pull-requests) path, as for each pull request |

**c's branch** and its base come from c's newest stacked comment. Without one, they can come from the newest Stack line that names a branch, `Your branch <branch> is on <base>.`. That line must be newer than each line that started a new branch. Else the branch is the head branch of c's open pull request (`stackedBranch`). Its base is the head of the newest Stack line that started a new branch, an "at" line without `Your branch`, or else the head of a derived stack. Each command has the brief that names c's description by YADA, and the Stack line after it.
**The retry's Stack line** shows B's state when the answer comes. After B's merge by M, it is `Stack: PR <M url> of #<B> merged. Your branch <branch> is on <base>.` with c's branch. When c has no branch, the retry has no Stack line. Else, when B is ready: `Stack: PR <P url> of #<B> at <H>.`, with ` Your branch <branch> is on <base>.` when c has a branch. Else the retry waits: `Issue #<c> waits for a ready pull request of #<B>.`
**The closed-stack question** is a `failed` question on c. Its operation ID is `stack@<owner/repo>#<P number>`, and its result URL is the URL of the Stack line's pull request. Its statement is `PR <url> of #<B> closed without a merge at head <H>. The Worker of #<c> builds on that head. Your retry starts it again on the next ready pull request of #<B>, or on main after #<B> merges.` Its `retry` posts `@worker` on c with the answer, the key `worker@<question ID>`, and the retry's Stack line.
**The stop.** `stackStop(facts)` in [src/flow.ts](../src/flow.ts) gives c's newest Worker command when it has a Stack line and its run waits, runs, or idles. It also gives the operation ID of the closed-stack question of that line. Once that question exists, or the pass posted or planned it, the flow names the run's agent in its `stopped` list. The [archive stage](14-archive.md#role-agents) then archives the agent, also while it runs, which cancels its run.
**The review of a rebuilt head.** A restack pushes a new head to c's open pull request. Its Worker then posts the stacked comment on c, not `@review` on the pull request. An approval of the old head does not count for the new head. The pull request read gives only the checks of the new head. So `restackReview` in [src/flow.ts](../src/flow.ts) gives YADA's `@review` on the pull request when all these conditions are true. It applies in the [pull request path](#pull-requests), after the base question and before the outcome of the newest run:

- The newest stacked comment on c since the admission came after the pull request opened.
- That comment names the head branch of the pull request and the head that the read gives.
- No review of the Reviewer names that head.
- Each Reviewer or Fixer event of the pull request at or after that comment is for another head. The first rule that applies, in this order, gives the head of an event:
  1. YADA's command with the full head in its key, `review@restack-<head>`: that head.
  2. YADA's command with the first 8 characters of another head in its key, `review@<head>` or `review@adopt-<head>`: another head.
  3. The review of the Reviewer of the event: the head of its verdict. A review that requests changes, which starts the Fixer, is its own review. A Reviewer event has the first review of the Reviewer after it, which ends its round.
  4. Otherwise the head is unknown. Examples are an `@fix` comment and a round without a review. A short key that the head shares, without a verdict, is unknown too.

Its key is `review@restack-<head>`, with the full head, because two heads can have the same first 8 characters. Its relay is `RESTACK: the Worker rebuilt PR <url> at head <H> in <stacked comment url>. Review this head: a review of an earlier head does not count.` Thus each rebuilt head gets one request. A request, a verdict, or a changes request of the old head can come after the stacked comment. It does not hold the request of the new head. A run that is still active holds it until the run ends, as in the [pull request path](#pull-requests). Any other event, such as the request of the head or a round without a verdict, takes the pull request path. Once posted, the request is a Reviewer event, and its run decides. A retarget does not change the head, so the head keeps its request and its review. A push alone gives no request: YADA reads the new head only from the stacked comment. It does not read a started workflow from a push. The hub pass holds the Reviewer until each watched check has a result on the new head ([a queued check](#a-queued-check)). The request starts only the ordinary Reviewer. The [project gate](22-flow.md#gates) of the head follows the Reviewer's approval by its own rules.

**The members.** The stack of a sub-issue is each sub-issue of the same parent that the Stack lines of the newest Worker commands connect with it, directly or through others (`stackMembers`). Its own line comes from its facts, and the line of each other sub-issue from its events and role facts in `admitted`. Thus B's stack holds c, and c's stack holds B. The pull request of an issue of the stack is its merged subtask pull request, else its open one, each the one with the highest number.

**Merge together.** An issue of the stack is done when its sub-issue is closed or its pull request merged. It is ready when YADA's notice on it names its open pull request and that head: a comment of the agent login whose `yada-notice:v1` marker has `pr` and `head`. This is the [notice for a human merge](#the-human-merge), or the stack-ready notice below. Each comes only when the [merge rule](#the-merge-rule) holds at the head: the approved head, the checks except the human gates, and the resolved threads of the AI review. In the merge rule, after the merge gate (`stackHold`):

1. **Its own line.** When the pull request has its own Stack line, the pull request of that line merged. Otherwise none: `PR <url> waits for the merge of PR <url>.`
2. **The other issues.** Each other issue of the stack is done or ready. Otherwise none: `PR <url> at head <H> waits for its stack: <reasons>`, with `#<n> has no open pull request.` or `PR <url> of #<n> is not ready at head <H>.` for each such issue.

Both waits move the card to Waiting for domain review. With `humanMerge`, they come after the notice and hold only the merge of [`mergeWhenClean`](#the-merge-of-a-clean-pull-request). Thus each pull request of the stack gets its notice as soon as it is ready, and the domain owners review the stack in one pass. Their approvals still decide each merge: YADA merges a pull request only when GitHub shows it CLEAN. Without `humanMerge`, a held pull request first gets its stack-ready notice, while another issue of its stack is not done. Its ID is `n-` and the first 16 hex digits of the SHA-256 of `["yada.notice.v1.stack-ready", repository, issue, pull request number, H, …]`, with one `stack:<issue>#<pull request number>` per other issue of the stack, or `stack:<issue>#-` without a pull request (`stackReadyNoticeId` in [src/questions.ts](../src/questions.ts)). `stackReadyNoticeBody` writes it:

```text
<!-- yada-notice:v1 {"id":"n-…","pr":"<pull request url>","head":"<H>"} -->
PR <pull request url> at head <H> is ready: the Reviewer approved this head in <review url>, and each required check passed. YADA merges it when each pull request of its stack is ready.

<the stack paragraph>
```

The **stack paragraph** is `It is part of a stack: <items>. YADA merges no pull request of the stack until each one is ready. Then it merges them in order, each one after the pull request that it builds on. Review them together.` Each item is `PR <url> of #<n>`, with ` (merged)` after a merge, or `#<n> (no pull request yet)`.
Thus B merges first, once each other pull request of its stack is ready. Then each pull request that builds on B gets its base, and merges once GitHub shows it clean. A push to a pull request of the stack gives a new head, a new review, and on approval a new notice, so the stack waits for it again.

### The stack of a top-level issue

A top-level issue N can also start before its blocker B merges, when B is another top-level issue (owner's rule, 2026-12-01: work must keep flowing). N then builds on B's open pull request as a stack. From there the rules of [the stack of a sub-issue](#the-stack-of-a-sub-issue) apply to N, with the differences below. `stackReady`, `topStack`, `earlyStart`, `pullStack`, `openPull`, `openStack`, `mergedRestack`, `ownBrief`, and `mergeStep` in [src/flow.ts](../src/flow.ts) apply these rules.

**Stack-ready.** B is stack-ready at H when these conditions are true (`stackReady` with `top`):

- B has no merged pull request of its brief or of ST-1.
- P is B's open pull request of its brief or of ST-1 with the highest number, and H is its head.
- No Worker run of B waits, runs, has an unknown state, or is idle without its output, by B's runs and role facts in `admitted`.

The checks of P do not decide it: the AI review, the human gates, and CI are later steps of B. A Fixer run of P does not hold it either: a new head of P restacks N.

**The early start.** N gets its first `@worker` while B is open when these conditions are true (`topStack`):

- The board read shows exactly one native blocker of N, B.
- B is open, in the same repository, and admitted.
- B is stack-ready at H.

The [start gate](#the-start-gate) before the admission record, and the [delivery gate](#the-delivery-gate-and-the-merge-gate) before the first `@worker`, then pass. The command keeps its key and brief, and adds the line `Stack: PR <P url> of #<B> at <H>.` after the brief line. With two or more blockers, or a blocker that is not stack-ready, N waits as before.
Each later command of the stack has N's own brief (`ownBrief`). On a route without the Architect, it is the approved spec or the admitted issue text. With a plan, it is ST-1 of the approved plan, with `@worker ST-1`.

**The derived stack.** An open pull request C of N can have a derived stack (`pullStack`). Then the newest Worker command of N has no Stack line, and C's base, `baseRefName`, is not `baseBranch`. That base is the head branch of a pull request P of another issue M of the same repository. P is open or merged. M is a native blocker of N in the board read, or an admitted issue whose role facts show P. The step reads the pull requests of these issues first. YADA then reads the stack as the line `Stack: PR <P url> of #<M> at <P head>.`. YADA's own Stack line wins when both exist. Thus a stack that a person or an agent made outside YADA's commands gets the same rules.

**The merge.** While P has not merged, the merge of C waits, before its review counts (`mergeStep`). Each rebuilt head of C still gets its one [review request](#the-stack-of-a-sub-issue), also while P is open. An approval does not merge C before P merged, and each other gate of the merge rule stays. The wait is `PR <C url> is stacked on PR <P url> of #<M>, which has not merged.` After P merged, the [merge gate](#the-delivery-gate-and-the-merge-gate) still holds C until B is closed as completed.

**After P merged.** A squash merge leaves P's commits on C's branch. YADA brings C to one branch on `baseBranch` with only N's own commits, without a person:

| Facts | Next |
| --- | --- |
| A stack of YADA's own Stack line, and C's base is not `baseBranch` | The write `Retarget`, as for a sub-issue |
| C's branch is on a head of P: the last head of P, or a head or base that a Stack line for P names | `@worker` with `Stack: PR <P url> of #<M> merged. Your branch <branch> is on <base>.`, key `worker@stack-merged-<P number>` (`mergedRestack`). Its Worker runs `git rebase --onto origin/<baseBranch> <base>` and pushes with `--force-with-lease` |
| That command's run has not ended, or ended without its stacked comment | Its run decides, as for the restack of a sub-issue |
| Otherwise | The [pull request](#pull-requests) path |

A derived stack exists only while C's base is P's branch. So for a derived stack the restack comes first. Its merged line then keeps the stack in YADA's own Stack line, and the `Retarget` follows. When GitHub retargets C itself, after it deletes P's branch, the derived stack is gone, and C takes the pull request path.

### Pull requests

YADA finds the pull request of a subtask by its lead, else by `agent:subtask` and its closing reference, else by its branch ([the reads](#the-reads)). A pull request that YADA finds by rule 2 or 3 gets the same review, fix, and merge as a pull request with its lead. YADA asks no question and starts no second Worker for it.
For a subtask with an open pull request, and for an open [docs pull request](#documenter), while a Reviewer or Fixer run of any [role event](19-role-events.md#the-events) of that pull request waits, runs, is idle without its output, or has an unknown state, the delivery waits: `The <Role> run of <url> runs.`, `… has not started yet.`, `… is idle and may resume.`, or `… has an unknown state.` An idle run whose output exists after its event has ended at once: for the Reviewer a review of the reviewer app with a `paseo-review:v1`, `paseo-conflict:v1`, `paseo-closes:v1`, or `paseo-checks:v1` end marker, and for the Fixer its `@review` comment with `[paseo-fix:ready]`, or its `[paseo-fix:blocked]` comment ([`roleResult`](20-role-results.md#the-outputs)). Then the newest Reviewer or Fixer event of the pull request decides:

| Its run | Next |
| --- | --- |
| Its creation failed | A `failed` question: `The <Role> run of <url> did not start. Paseo creation failed: <error>` |
| A Reviewer's approval with [gaps](20-role-results.md#the-outputs) | A `failed` question: `The Reviewer approved PR <url> in <review url>, but <causes>. Your retry runs the Reviewer again with your answer.`, with `its map has a row that is not "present", "after merge", or "approved scope change"` and `it names a verification limit`, in this order, joined by `and` |
| A Reviewer's other `manual` verdict | A `failed` question: `The Reviewer asks for your decision on PR <url> in <review url>. Your retry runs the Reviewer again with your answer.` |
| A Fixer's `[paseo-fix:blocked]` comment | A `failed` question of the Fixer: `The Fixer run of <url> reported blocked in <comment url>. Your retry runs the Fixer again with your answer.` |
| A Reviewer without its review, or a Fixer without its comment | A `failed` question: `The <Role> run of <url> ended without its review.`, or `… its comment.`, with its reply or `It left no reply.` |
| Otherwise | The [merge rule](#the-merge-rule) |

Each question has ID `questionId(key, "failed")` with the run's key, and is asked on the issue. The `retry` of the Fixer's question posts `@fix` on the pull request with the answer, key `fix@<question ID>`. The `@fix` comment is a [Fixer event](19-role-events.md#the-rules), so its run decides next. The `retry` of each other question posts `@review` on the pull request with the answer, key `review@<question ID>`.
Before the table, after the wait for the runs, three steps apply (`adoptStep`, `pullStep`, and `restackReview` in [src/flow.ts](../src/flow.ts)):

1. **Adoption.** Sometimes an open pull request of the brief or of ST-1 opened before the admission, by its role facts. When it has no Reviewer or Fixer event since the admission, and no review of the Reviewer of its head, it gets YADA's `@review`. The key is `review@adopt-<first 8 characters of the head>`. Events before the admission do not count, so no other event starts its Reviewer.
2. **A base that no stack explains.** Sometimes the base of an open pull request of the issue's delivery is not `baseBranch`. When the pull request has no Stack line and no [derived stack](#the-stack-of-a-top-level-issue), it gets a `failed` question: `PR <url> targets <base>, not <baseBranch>, and is not on a stack that YADA knows. Retarget it, or your retry runs the Reviewer again with your answer.` Its operation ID is `base@<owner/repo>#<number>:<event>`, with the node ID of the newest Reviewer or Fixer event of the pull request, or `none`. Its `retry` posts `@review` on the pull request. A read without the base, and a docs pull request, do not get it.
3. **A rebuilt head.** A restacked pull request gets YADA's `@review` of its new head, as [the stack of a sub-issue](#the-stack-of-a-sub-issue) says.

A Reviewer that waits for a [queued check](#a-queued-check), or that ended without its review while its head has one, follows that section instead.

### A queued check

GitHub can put the run of a required check in its queue and not start it. Then the check suite of its app on the head stays `queued` with no check run. The Reviewer then waits for a result that does not come, for example. YADA finds this state with the `checks: read` permission alone, and it does not call the Actions API.
`queuedCheck(pr, merge)` in [src/flow.ts](../src/flow.ts) gives the queued check of a pull request's head H, or none. It examines each watched check, `watchedChecks(merge)`: each check of `requiredChecks` whose app `trustedRequiredChecks` names, other than `Paseo review`. A watched check is queued when two conditions are true. H has no check run of it from its app. A check suite of that app on H has the status `queued` and 0 check runs. Its time is the creation time of the oldest such suite. A pull request from another repository has no queued check, because YADA cannot push to its branch.

- **The hold.** The hub pass starts no Reviewer for a head with a queued check ([start inputs](21-hub-mode.md#start-inputs)). Its event stays `pending` with the wait `<check> for head <H> is queued since <time>.` Without a queued check, the hub pass also starts no Reviewer until each watched check has a result on H (#606). `unfinishedCheck(checks, merge)` in [src/flow.ts](../src/flow.ts) gives the first watched check without a result. It examines the newest check run of the check from its app on H. A check has no result when it has no such run, when that run is not completed, and when that run has `cancelled: true`. Thus an old cancelled attempt does not count when a new attempt has not ended. A success and a terminal failure are results. The merge rule still needs a success. The event stays `pending` with the wait `<check> for head <H> has no result yet.` Only a queued check starts the empty commit.
- **A conflict.** GitHub starts no `pull_request` workflow for a pull request with a merge conflict. So a watched check never gets a run on its head. The [start inputs](21-hub-mode.md#start-inputs) read the merge state of the pull request with its head. When GitHub shows it as DIRTY, the hub pass does not hold the Reviewer and reads no check of the head (`firstInputs` in [src/hub-runner.ts](../src/hub-runner.ts), #743). The Reviewer starts, and its conflict gate hands the pull request to the Fixer. Each other state, also UNKNOWN while GitHub computes it, keeps the hold.
- **The empty commit.** The newest Reviewer or Fixer event of the pull request can be that held Reviewer. Then the delivery waits with the same text for 15 minutes after that time (`queuedLimitMs`). After them, it pushes one empty commit on the branch of the pull request: the write `rerun`. Its message is `ci: run <check> again` (`rerunMessage`). GitHub runs the check again on the new head, and the held Reviewer starts on that head when the check has a result. YADA pushes only when the first line of H's commit message is not that message, so it pushes one time for each head.
- **A queued empty commit.** When H is such an empty commit and its check also stays in the queue for more than 15 minutes, YADA pushes no second commit. It asks a `failed` question with the operation ID `rerun@<owner/repo>#<number>@<H>`, one for each head: `<check> for head <H> is queued since <time>. YADA ran it again with an empty commit, and it did not start. The Reviewer run of <url> waits for its result.` Its retry line says `push one empty commit "ci: run <check> again" on the branch of PR <url>, which runs <check> again. The Reviewer then reviews the new head.` A `retry` answer pushes that commit.
- **A Reviewer without its review.** The newest Reviewer run can end without its review while H has a queued check of any age. Then its `failed` question names the cause. It does not offer a plain retry, because a new Reviewer would wait for the same run. Its statement is `<check> for head <H> is queued since <time>. The Reviewer run of <url> ended without its review.`, with its reply or `It left no reply.` Its ID is that of the question of a [Reviewer without its review](#pull-requests). Its retry line says `push one empty commit "ci: run <check> again" on the branch of PR <url>, which runs <check> again, and then run Reviewer again. Lines after the first line go to the new run.` A `retry` answer pushes the empty commit. After that push, H is an empty commit with that message and a commit time at or after the answer. The answer then posts `@review` on the pull request, with the answer and the key `review@<question ID>`. When the check has a run on the new head, the question of a Reviewer without its review has the same ID, so the same answer posts that `@review`.

The runner makes the `rerun` write with `pushEmptyCommit` after the login check of [the pass](#the-pass). A dry run plans it. `pushEmptyCommit(connection, repository, { branch, head, message })` in [src/github.ts](../src/github.ts) uses the REST API at `GITHUB_GRAPHQL_URL` without `/graphql`, with the `contents: write` permission. It sends three calls: `GET /repos/<owner/repo>/git/commits/<H>` for the tree of H, `POST /repos/<owner/repo>/git/commits` with the message, that tree, and the parent H, and `PATCH /repos/<owner/repo>/git/refs/heads/<branch>` with the new commit and `force: false`. GitHub moves the branch only as a fast-forward, so a branch that moved past H keeps its commits, and the write fails. An HTTP error fails with `GitHub returned HTTP <status> for the branch <branch> of <owner/repo>: <message>`. A push of a GitHub App starts the repository's pull-request workflows again. A stop after the new commit and before the branch moves leaves a commit that no branch holds, and the next pass pushes again.

### The merge rule

The merge rule. On this pass's read of the pull request, at its head H, in this order:

1. **The approval.** The newest submitted review of the reviewer app, in [login mode](#login-mode) the newest one that the Reviewer signed, has the end marker of a review round, `paseo-review:v1`, with `verdict=approved` and `head=H`, and no [gap](20-role-results.md#the-outputs) ([`reviewVerdict`](20-role-results.md#the-outputs)). Otherwise none: `PR <url> has no approving review of its head <H>.`
2. **The P2 triage.** When the reviews of the reviewer app have P2 advisories, the [P2 triage](#p2-triage) of H comes first: its writes are the issue's, until the pull request has the triage comment of H.
3. **The checks.** The check `Paseo review` from the reviewer app, whose app slug is its login without `[bot]`, and each check of `requiredChecks`, from its app in `trustedRequiredChecks` when it names one. Every project has the same rule, with its own list.
4. **A conflict, a failed check, or another issue.** GitHub shows the pull request's `mergeStateStatus` as DIRTY, a check failed, or its `closingIssuesReferences` name an issue other than the issue: `@review` on the pull request, once per head, key `review@<first 8 digits of H>`, with one line per cause, `PR <url> conflicts with its base at head <H>.`, `Check <name> failed on <H>.`, and `PR <url> would close <owner/repo#n, …>. Name each other issue in its body with "Refs #N", not with a closing keyword.` The Reviewer's conflict gate, closing gate, and checks gate then hand it to the Fixer. For a closing keyword, the Fixer changes it to `Refs` in the body, and the head stays H. When YADA's comment with that key is on the pull request already, the Reviewer approved H again after it, and the cause stays: a `failed` question, so that the flow does not wait without end, and the card goes to Stuck. Its statement is `The Reviewer approved head <H> of PR <url> in <review url> after YADA's @review in <comment url>, but <causes>. Your retry runs the Reviewer again with your answer.`, with `it still conflicts with its base`, `check <name> still fails`, and `it would still close <owner/repo#n, …>`, joined by `and`. Its ID is `questionId(key, "failed")` with the key of the newest Reviewer run of the pull request, so a retry whose run ends the same way asks again. Its `retry` posts `@review` on the pull request with the answer, key `review@<question ID>`.
5. **A pending check.** None: `Check <name> is pending on <H>.`, or `Check <name> has no result on <H>.`
6. **CLEAN.** Otherwise none: `GitHub shows PR <url> as <status>, not CLEAN.` With [`humanMerge`](#the-human-merge), the states CLEAN, BLOCKED, HAS_HOOKS, UNSTABLE, and BEHIND pass, because GitHub shows BLOCKED while a branch rule waits for a person's approving review. Otherwise none: `GitHub shows PR <url> as <status>, which a human cannot merge yet.`
7. **The merge gate.** Each blocker of the top-level issue is closed as completed ([the merge gate](#the-delivery-gate-and-the-merge-gate)). Otherwise none: `PR <url> waits for the close of #<n> as completed.`, or the blocker notice.
8. **The stack** of a [stacked](#the-stack-of-a-sub-issue) sub-issue: its own line and the other issues of its stack, as "Merge together" says. With `humanMerge` it comes after the notice.
9. **The gates** of the project, when it has some ([gates](#gates)): the step of the first gate that does not pass.
10. **The merge** of H, without a merge question: the owner's decision for hub mode. With [`humanMerge`](#the-human-merge), the notice for a human merge instead, with the passes of the gates.

The runner sends `mergePullRequest` with `expectedHeadOid` H ([GitHub calls](12-delivery.md#github-calls)), so GitHub merges only that head. A refusal is `failed` with `GitHub refused to merge PR <url> at head <H>: <message>`, and an unknown outcome `failed` with its reason. The refusal `Merge already in progress` is not a failure: it is `pending` with the reason `merge in progress`, and the pass is healthy. The next pass reads the pull request again: MERGED goes on, and an open one at H is merged again.

### Gates

A gate is an optional condition of a merge that a project adds. Examples are the [project gate](22-flow.md#gates), its [project gate](22-flow.md#gates), and a gate of the project's [pack](2-architecture.md#layers). A gate is not the [merge gate](#the-delivery-gate-and-the-merge-gate) of the blockers. The core keeps the rules that make a head ready: steps 1 to 8 of the [merge rule](#the-merge-rule). They include the approval of the Reviewer at the current head H and the checks of H. Only then do the gates decide, as step 9. A gate cannot approve a head, and it cannot merge. No gate runs for a head that the merge rule holds before step 9.

**The declared gates.** `declaredGates` in [src/startup.ts](../src/startup.ts) returns the entries of `dispatch.delivery.gates` in order. [src/gate-runner.ts](../src/gate-runner.ts) loads each module from the selected project. A module can export a pure `validSettings(list, humanMerge)` function. It receives the complete ordered list and whether human merge is enabled. If present, it must return `true`. An exception or any other result makes the gate fail closed.

**The order.** Each gate runs only after the gate before it passed. A project without a gate has the same step as before. A gate that passes without an approval, a sentence, a paragraph, or an ID part does not change the step. Before the first gate, `gateSteps` compares the loaded gates with the declared gates, by name, order, and count. When they are not the same, the step waits: `The gates of the project are not all loaded on head <H> of PR <url>: it declares <names>, and the pass loaded <names>. YADA posts no notice and merges nothing.` An empty list is `none`.

**The contract.** [src/gate.ts](../src/gate.ts) holds the types of the contract. It is a published contract, so a pack can import its types ([layers](2-architecture.md#layers)). A gate is `{ name, settings?, decide }`. The function `decide(input)` reads only its input and does no input or output. The input `GateInput` holds:

- `repository`, `issue`, and `baseBranch`, which is `main` when the project does not set it.
- `pr`, the number, the URL, and the head H of the pull request, and `read`, this pass's read of the pull request with its title, body, labels, comments, and reviews.
- `review`, the URL of the Reviewer's approval of H.
- `commands`, YADA's own command comments on the pull request, oldest first, each with its command key, its URL, and its time.
- `open`, the [human gates](#human-gates) of H that did not pass.
- `settings`, the gate's settings.
- `runs` and `threads`, the results of the reads that the gate declared: the runs of each workflow, and the review threads of the pull request, or `{ reason }` when a read failed.

The result is one of these. `gateResult` in [src/gate.ts](../src/gate.ts) checks its shape:

| Result | The step |
| --- | --- |
| `{ reads: [{ runs: "<workflow file>" } or { threads: true }] }` | The reads `workflowRuns` and `threads` ([the reads](#the-reads)) that the facts do not have yet. Then the step of the gate again |
| `{ waits, column? }` | The wait, with the column `In work` or `Stuck` when the gate gives one |
| `{ propose: { fix: { key, lines } } }` | A `@fix` on the pull request with the command key, which starts with `fix@`, and the relay lines |
| `{ propose: { dispatch: { inputs } } }` | The [dispatch](#the-dispatch-of-a-gate) of the gate's declared workflow on `baseBranch`, with the inputs as strings, for H |
| `{ ask: { kind, operationId, role, resultUrl, reason, retryEffect }, retry }` | The question of the kind `failed` or `rounds` for the owner, one time. The `retry` answer gives the step of the `retry` effect, a `fix` or a `dispatch` |
| `{ passes: { approval?, sentence?, paragraphs?, id? } }` | The next gate. After the last gate, the notice or the merge |

**The notice.** With [`humanMerge`](#the-human-merge), the passes of the gates go into the notice, in the order of the gates. Each `approval` follows the Reviewer's approval in the first sentence. Each `sentence` follows the first sentence. Each paragraph ends the notice after a blank line. Each part of `id` goes into the notice ID after H. Without `humanMerge`, YADA merges after the gates passed.

**Fail closed.** A gate does not pass when it throws or gives a result of another shape. It also does not pass when it declares only reads that the facts already have. The step waits: `The gate <name> failed on head <H> of PR <url>: <detail>. YADA posts no notice and merges nothing.` The detail is the error message, `it gave an unknown result.`, `it asked again for a read that it has.`, `it proposed a dispatch without a declared workflow.`, or `it proposed the label input <input>, which YADA sets.`

**A gate of a pack.** `dispatch.delivery.gates` names each gate of the pack. A gate has a `name`, a `module`, optional `settings`, and an optional `workflow` with its `file` and its `labelInput`. The module is a path under `gates/` in `projects/<project>/` that ends in `.ts`. In each `--dispatch` pass, `hubFlow` in [src/flow-runner.ts](../src/flow-runner.ts) gives the declared gates to `loadGates` in [src/gate-runner.ts](../src/gate-runner.ts), which imports each module and takes its function `decide`. This one loader serves each project, so a project without a gate imports no pack file. A module that does not load gives a gate that throws `its module <module> did not load: <error>`. A module without the function `decide` gives a gate that throws `its module <module> has no decide function`. Thus each merge that such a gate holds waits. [test/fixtures/packs/example/gates/approval-label.ts](../test/fixtures/packs/example/gates/approval-label.ts) is an example gate. It passes when the pull request has the label of its settings, and [test/gates.test.ts](../test/gates.test.ts) loads it without an edit of the core.

**The trust boundary.** A gate module runs in YADA's process, and its import is no isolation. The boundary rule `gate-io` ([layers](2-architecture.md#layers)) checks each file under `projects/*/gates/` and each file of its pack that it imports. They import no node built-in that does input or output, and they use no global of input or output, such as `fetch` or `process`. They load no code at run time. A gate gets no GitHub connection, so it cannot merge, post, or notify. The rules of the pack's [hooks](#hooks) are different: a hook does input and output.

**The effects.** The core makes an action from a gate's result. Only the runner makes its write: the command post, the dispatch, or the question post. A [hook](#hooks) is not a gate. It runs after the notice. Its run or its failure does not change the step of a gate or a merge.

#### The dispatch of a gate

A gate that proposes a dispatch must declare its workflow, and YADA sets the existing label input to `<dispatch ID> yada@<H>`. The head label stays at the end. The workflow must copy the full input into its run name as separate words. `gateDispatch` in [src/flow.ts](../src/flow.ts) reads the runs of the workflow first. A failed read waits: `The runs of workflow <file> are unknown: <reason>`.

Each dispatch has a record on the issue. `dispatchRecordBody` in [src/questions.ts](../src/questions.ts) writes it, with the marker `yada-dispatch:v1` and an ID derived from the project, repository, issue, gate, declared workflow, pull request number, full head, and attempt. The runner posts the record first. It sends the dispatch only after the record is on the issue. A failed post sends no dispatch: `The record <id> of the dispatch could not be posted: <error>`.

Only the newest record needs an acknowledgement. A run acknowledges it when its name contains the exact dispatch ID and head label together, and its creation time is between the record time and the time of this pass. An old head label alone is not an acknowledgement. Neither a late run nor a retry answer for an earlier attempt can authorize the next attempt. If either clock is unknown or the pass time precedes the record, YADA waits without writing. Otherwise:

- **For 10 minutes after the record**, the step waits in In work: `The dispatch of workflow <file> for head <H> of PR <url> (attempt <n>) has no run yet: <record url>`.
- **After 10 minutes**, a `failed` question with the operation ID `dispatch@<dispatch ID>`: `The dispatch of workflow <file> for head <H> of PR <url> (attempt <n>) shows no run after 10 minutes: <record url>. GitHub's answer to the dispatch is unknown, so YADA does not dispatch again without your answer.` Its `retry` answer sends attempt n + 1.

Thus a stop at any point sends no second dispatch without a person's answer. A stop before the record post sends nothing. A stop after the record and before the dispatch leaves a record without a run. A dispatch that GitHub did not acknowledge does the same. Then the owner decides.

### The human merge

A project with `dispatch.humanMerge` ([configuration](3-current-state.md#configuration)) merges by hand: YADA calls `mergePullRequest` for it only with [`mergeWhenClean`](#the-merge-of-a-clean-pull-request). When the merge rule holds at head H, the step of `humanMerge` in [src/flow.ts](../src/flow.ts) is:

1. **The notice exists.** YADA's notice of this pull request and head is on the issue: the run of a [hook](#hooks) without its run record, or else the [stack's](#the-stack-of-a-sub-issue) wait when it holds the merge, or else none, `PR <url> at head <H> waits for a human review and merge: <notice url>`. The card goes to Waiting for domain review.
2. **Otherwise** the notice, the action `Notice`, which the [comment posts](9-questions.md#posting) put on the issue after a fresh read of its comments. Its ID is `n-` and the first 16 hex digits of the SHA-256 of `["yada.notice.v1.merge-ready", repository, issue, pull request number, H]` (`mergeReadyNoticeId` in [src/questions.ts](../src/questions.ts)). `mergeReadyNoticeBody` writes it:

```text
<!-- yada-notice:v1 {"id":"n-…","pr":"<pull request url>","head":"<H>"} -->
@<owner> PR <pull request url> at head <H> is ready for a human review and merge: the Reviewer approved this head in <review url>, and each required check passed. YADA does not merge it. A new push starts a new review, and its approval gets a new notice.
```

With [human gates](#human-gates) that did not pass, the end of its first sentence is `and each check passed except the human gates <check>, <check>.` instead.

With [gates](#gates), the notice comes only after each gate passed. Their identity parts follow the head in the digest in declaration order. With no parts the original notice ID remains the same.

With a [stack](#the-stack-of-a-sub-issue), the ID also has one `stack:<issue>#<pull request number>` per other issue of the stack at the end, or `stack:<issue>#-` without a pull request, and the notice ends with the stack paragraph after a blank line. A merge does not change these parts, so the notice of a pull request stays found after the merge of the pull request under it. A notice without a stack keeps its ID.

The notice moves the card to Waiting for domain review, not to Stuck (owner's rule, 2026-11-24): the agents approved the head, and the domain owners decide. Stuck stays for questions and failures. A new head or a review that asks for changes moves the card back to AI review, or to In work on a board without that option, because the run of the Reviewer or the Fixer runs. The issue is a sub-issue's when the pull request is the sub-issue's.
A push after the notice gives a new head. The merge rule then waits for an approving review of that head, as for any push, and the new approval gets its own notice. A person merges with a merge commit or a squash. The next pass reads the pull request MERGED and goes on as after YADA's merge: the close of a sub-issue, the Book check, the Documenter, the closure comment, the close as completed, and the card in Done. None of them reads who merged, or the merge commit: the closure comment names the head of the pull request, and a [Documenter's start](21-hub-mode.md#start-inputs) checks that the base holds the merge commit that GitHub gives, also for a squash. GitHub merges the head that the person sees, so a head that the person pushed and merged without a new review is merged as it is. A pull request that a person closes without a merge is a closed pull request, as before: its subtask has no open or merged pull request, and the Worker's run decides.

#### The merge of a clean pull request

`dispatch.delivery.mergeWhenClean` ([configuration](3-current-state.md#configuration)), only with `humanMerge`, lets YADA merge after the people approved. Its value is the method, `merge` or `squash`.

1. **The notice exists, and the head is clean.** GitHub shows the pull request CLEAN at H, no [human gate](#human-gates) of H failed or is pending, and its [stack](#the-stack-of-a-sub-issue) does not hold it: the action `Merge` of H with the method. A human gate whose newest run on H concluded cancelled (`cancelled` of `HeadCheck` in [src/github.ts](../src/github.ts)) does not hold the merge. When H has such a gate run, GitHub shows UNSTABLE, and YADA also merges at UNSTABLE. Each other check of H passed before the notice, so that cancelled run is the only context of H that did not pass. `mergePullRequest` in [src/github.ts](../src/github.ts) merges only at H, as for [YADA's own merge](#the-merge-rule). The merge moves no card. The next pass reads the pull request MERGED and goes on to the close.
2. **The notice exists.** Otherwise the run of a [hook](#hooks) without its run record, or else the wait in Waiting for domain review, as without the setting.

A cancelled run is not evidence of approval. Evaluate the required gates for the current head.

CLEAN is GitHub's own answer that each rule of the base branch holds: its required checks, its required approvals, and its resolved conversations. YADA adds no approval of its own, so a person's approval still decides. The [merge gate](#the-delivery-gate-and-the-merge-gate) comes before the step, as for each merge, and the stack's hold before its merge. The notice always comes first, also for a head that is CLEAN at once: the notice is the record of the request for a review. Its second sentence is then `YADA merges it when GitHub shows it clean: each check passed, and each approval that the branch needs is given.`, and its first sentence says `is ready for a human review:`. A person can still merge by hand before YADA does.

#### Human gates

Some checks require a human action. Name them in the project policy so the notice can distinguish them from failing technical checks.

- **A required check.** Each check of `requiredChecks` still needs a context on H, from its app. A required check that is a human gate passes when that context failed or is pending. Without a context it has no result, and the rule waits.
- **Every other check.** Each check run of H from the [REST read](#the-pass), from any app, and each commit status of H, whose name is not a human gate, counts one by one, as `merge-check` counts them. A run that concluded skipped or neutral passes (`skipped` of `HeadCheck` in [src/github.ts](../src/github.ts)). A cancelled run fails. Each failed check goes to the Reviewer with its `@review`, and a pending one waits, as for a required check.

The head read already contains the check runs and statuses. A project can add instructions to its Reviewer for interpreting a failing human gate.

#### Gate modules

Declare ordered entries in `dispatch.delivery.gates`. The [loader](../src/gate-runner.ts) resolves each module in the selected pack. The module implements the [gate contract](../src/gate.ts). It can validate settings against the list and human-merge policy with `validSettings`. A module that cannot load or fails validation holds the merge. Project modules are trusted code, not a sandbox. The pure decision uses supplied facts; the runner performs reads and writes. Put workflow names, retry policy, thread classification, and installation-specific messages in the pack. Test current-head approval, dry-run output and replay after an interrupted dispatch.

### Hooks

A hook is a command of the project that YADA runs when an issue reaches a named state. It is for a side effect of the project, such as an announcement. A hook cannot change YADA's decision: YADA reads only whether its command exited with 0. A rule that must change the decision belongs in the flow, or in a [gate](#gates). A hook command of a project is in its [pack](2-architecture.md#layers), and it imports only node built-ins, the files of its pack, and the types of the published contracts. `dispatch.hooks` ([configuration](3-current-state.md#configuration)) lists the hooks. A project without hooks behaves as before.

**The events.** A hook has one of four events: `review-ready`, and the three events of the timer, `timer-failing`, `timer-recovered`, and `timer-stalled`. The timer runs the hooks of its events ([chapter 11](11-timer.md#timer-hooks)). The flow runs only the hooks on `review-ready`, and the rest of this section is about them. `review-ready` holds for a pull request and its head H when the [notice of the human merge](#the-human-merge) for H exists. So it exists only with `dispatch.humanMerge`. YADA does not derive it from a board column: a board without the column Waiting for domain review shows such a card in Stuck.

**The step.** When the notice of H exists, the step of `humanMerge` in [src/flow.ts](../src/flow.ts) is, in this order:

1. **A due merge.** The [stack](#the-stack-of-a-sub-issue) does not hold the merge, and the [merge of a clean pull request](#the-merge-of-a-clean-pull-request) is due: the action `Merge`. A hook never delays a merge. A merged pull request gets no hook run after the merge.
2. **A hook without its run record.** Take the hooks of `dispatch.hooks` with `on` equal to `review-ready`, in list order. The first one without a run record for the pull request and H gives the action `Hook` (`reviewReadyHook` in [src/flow.ts](../src/flow.ts)).
3. **A stack hold.** The hold of the stack, as before.
4. **The wait** in Waiting for domain review, as before.

The card of an issue whose step is a `Hook` action is in Waiting for domain review (`flowCards`). The runner gives the flow the hooks and the project's name in `hooks` of `MergeSettings`. Thus the step stays a pure function of the facts and the settings.

**The run record.** One record per hook, pull request, and head: a comment of YADA on the issue. Its ID is `h-` and the first 16 hex digits of the SHA-256 of `["yada.hook.v1", name, event, repository, issue, pull request number, H]` (`hookRunId` in [src/questions.ts](../src/questions.ts)). `hookRecordBody` writes it:

```text
<!-- yada-hook:v1 {"id":"h-…","hook":"<name>","on":"review-ready","pr":"<pull request url>","head":"<H>"} -->
The hook <name> ran for PR <pull request url> at head <H> (review-ready).
```

The record is the only memory of a run. A pass finds it with `askingComment` by the type `hook` and the ID, as for a notice. There is no local state.

**The input.** The `Hook` action carries the hook's name, `run`, `timeoutSeconds`, the body of the run record, and the input text. YADA writes the input to the command's standard input as one JSON object, in this key order, and closes it:

```json
{ "version": 1, "id": "h-…", "hook": "<name>", "event": "review-ready", "project": "<project name>", "repository": "<owner>/<name>",
  "issue": { "number": 12, "url": "<issue url>" },
  "pullRequest": { "number": 34, "url": "<pull request url>", "title": "<title>", "head": "<H>", "branch": "<head branch or null>", "base": "<base branch or null>" },
  "notice": "<notice url>", "gates": ["<human gate>"], "earlier": ["<head>"] }
```

`gates` names each [human gate](#human-gates) of H that did not pass, in the order of `humanGateChecks`, as the notice names them. `earlier` names each other head of the pull request that has a run record of this hook, oldest first (`earlierHookHeads` in [src/questions.ts](../src/questions.ts)). It lets a hook act one time per pull request instead of one time per head. No value from GitHub goes into the arguments or the environment of the command.

**The run.** The runner ([the pass](#the-pass)) starts `run[0]` with the other items as its arguments, without a shell, in YADA's root directory. Thus a relative path in `run` names a file of the YADA source. The argument `{settings}` in a tracked `run` is the path of the hook's settings file on the host, from the [local override](3-current-state.md#the-local-override). It is only the value after `--settings`, behind the program and the script. The command gets the environment of the pass. `runHookCommand` in [src/hook-runner.ts](../src/hook-runner.ts) runs it in a process group of its own. It keeps at most the last 4,000 characters of each output stream. After `timeoutSeconds` it sends SIGTERM to the group, and SIGKILL 2 seconds later, before the pass continues. The hooks of one pass run one after the other.

- **Exit status 0 within the timeout.** The [comment posts](9-questions.md#posting) post the run record. The issue's `flow` is the result of that post, with `write: "hook"`.
- **Anything else.** Another exit status, a start error, or the timeout leaves no record. The `flow` is `{ write: "hook", id, result: "failed", reason }`. `hookFailure` writes the reason: `The hook <name> exited with status <n>`, `ended by signal <signal>`, `did not end within <s> seconds`, or `could not start: <error>`. When the command wrote to its standard error, `: ` and the last non-empty line follow, cut to 300 characters. The failed write makes the pass [exit with status 1](6-dispatch.md#the-command).
- **A dry run** does not start the command: the `flow` is `{ write: "hook", id, result: "planned" }`.

**The restart rule.** A run can fail, or the post of its record can fail. Then the next pass sees the notice without a record and runs the command again with the same input. So a hook command must be safe to run again with the same input. The input's `id` is the same in each run, and a command can keep it to act one time.

### Login mode

In login mode one ordinary login is the owner, YADA, and every role ([chapter 19](19-role-events.md#login-mode)). The flow reads the same facts, and these rules change:

- The role events and the role results also read the signatures and YADA's command marker ([chapter 19](19-role-events.md#login-mode), [chapter 20](20-role-results.md#login-mode)).
- An answer and a decision are the login's comments that no agent signed.
- A label with an `approve` answer or a passed judgment carries its relay, also when the owner added it ([the spec gate](#the-spec-gate)). YADA's own label and the owner's label are both the login's, so each still counts after the output by the rule of `labelState`.
- The merge rule reads the Reviewer's signed review and only `requiredChecks`. The Reviewer posts its verdict as a review of type COMMENT, by the [login variant](17-role-prompts.md#the-login-variant) of its prompt.
- With `dispatch.humanMerge`, a person merges after [the notice](#the-human-merge).

YADA cannot tell an agent's write from the owner's when the agent writes as the owner does: unsigned text, YADA's markers, an approval label, or a merge. The prompts of the login variant forbid these writes. [test/single-login.test.ts](../test/single-login.test.ts) checks these rules.

### P2 triage

Before the merge of an approved head H, YADA triages the P2 advisories of the pull request: each advisory becomes a backlog issue or is skipped. A subtask pull request and a [docs pull request](#documenter) get it alike.
The advisories are [`p2Items`](10-judgments.md#the-p2-triage) of the bodies of every submitted review of the reviewer app on the pull request, oldest first. A repeated advisory counts once. Without an advisory, the pull request has no triage. Otherwise, one write per pass, in this order:

1. **The triage comment.** A comment of the author app on the pull request, in the role facts, whose first line is `<!-- yada-p2-triage:v1 {"head":"<H>"} -->`: the merge rule goes on. A triage comment of another head, or by another account, does not count, so each approved head gets its own.
2. **The read.** Without `filed`, the step asks for it, `{ reads: { pulls: [], states: [], issues: true } }`.
3. **The judgment.** One per pull request and set of advisories, recorded on the pull request: the request `p2TriageRequest` of the pull request's title and body and the review bodies, with the subject `p2@<owner/repo>#<number>:<16 hex digits>`, the point `Reviewer`, the pull request's URL, and the `sha256:` digest of the JSON array of the advisories, whose first 16 hex digits end the operation. Its comment's [title](10-judgments.md#the-judgment-comment) is `the P2 advisories of PR <url>`. A failed call waits with its reason, and a later pass calls again. A permanent failure counts as answers that do not count.
4. **The backlog issues.** [`p2Filings`](10-judgments.md#the-p2-triage) of the advisories and the answers: a sure `skip` is skipped, and every other advisory, also one whose answer does not count, becomes an issue of its kind, `bug` or `enhancement`. In advisory order, the first such advisory without an issue gets one: an issue of `filed` by the agent login, with or without `[bot]`, open or closed, with a line equal to its marker `<!-- yada-p2:v1 {"pr":<number>,"advisory":"<hash>"} -->`, where the hash is the first 16 hex digits of the SHA-256 of the advisory's text. One issue per pass.
5. **The triage comment** of H, on the pull request, once each advisory has its issue or is skipped.

A backlog issue is created in the issue's repository with `createLabeledIssue`, with the labels `agent:backlog` and its kind. Its title is `[agent-review] <advisory>`, the advisory cut to 119 characters and `…` when it is longer than 120. Its body follows the sections that the configured bug template uses, the `bug_template` of the project [values](17-role-prompts.md): YADA's signature on the first line, and its marker on the last. The review is the oldest review with the advisory, and the kind reads `a bug` or `an enhancement`: The example below shows the issue body.

```text
🤖 **YADA**

## Observed behavior

The retry has no upper bound.

## Expected behavior

The advisory is resolved, as the review describes.

## Steps to reproduce

The review <review url> of PR <pull request url> gives the evidence.

## Impact and severity

P2 minor: a P2 advisory of the Reviewer that YADA filed as a bug for the backlog.

## Found in

PR <pull request url>, review <review url>.

<!-- yada-p2:v1 {"pr":10,"advisory":"0123456789abcdef"} -->
```

The triage comment lists each advisory in order, with its issue, also an issue of an advisory that the judgment skips, or `skipped`. After a permanent failure, its second line ends with ` without a judgment: <reason>` instead of the judgment's URL:

```text
<!-- yada-p2-triage:v1 {"head":"<H>"} -->
YADA triaged the P2 advisories of PR <pull request url> at head <H>: <judgment url>.

- #31: The README still names the old flag.
- skipped: Rename the helper for clarity.
- #32: The retry has no upper bound.
```

### The close

As soon as a subtask on the issue has a merged pull request and its child is open, the child closes as completed, through the [close stage](12-delivery.md#the-close-stage), which reads its state right before the close. A subtask on its child is done once the child is closed as completed, and a subtask on the issue once its pull request merged. A child closed with another reason holds the issue open, and its card In work. Once every subtask is done:

1. An issue closed with another reason waits: `Issue #<n> was closed with state reason <reason>. YADA leaves it closed.`
2. With its closure comment, the close of the issue as completed through the close stage. An issue closed as completed waits: `Issue #<n> is closed as completed.`, and its card goes to Done. The [audit stage](23-auditor.md#the-audit-stage) then starts its Auditor.
3. The [Book check and the Documenter](#documenter): until they end, their write or their wait is the issue's.
4. Without its closure comment, the comment: the marker `<!-- yada-closure:v1 {"id":"c-…","plan":"<plan url>"} -->` with the [closure ID](9-questions.md#identities-and-markers) of a plan, `splitClosureId(repository, issue, plan comment ID)`, then a blank line after the first sentence, and one line per subtask (`planClosureBody` in [src/questions.ts](../src/questions.ts)). A plan without sub-issues says `YADA closes this issue: every subtask of the approved plan <plan url> has a merged pull request.`, with `- ST-n: PR <url> merged at head <sha>.` A plan with sub-issues says `YADA closes this issue: every sub-issue of the approved plan <plan url> is closed as completed.`, with `- ST-n: #<child>, PR <url> merged at head <sha>.`, or `- ST-n: #<child>, closed as completed without a merged pull request.`

A closing keyword in a merged pull request, such as `Closes #<n>`, makes GitHub close the issue as completed at the merge. That issue still gets the Book check, the Documenter, and its closure comment, but no close. An issue closed as completed without a merged pull request of its own takes the [closed route](#the-closed-route) instead. The Auditor audits only an issue with YADA's closure comment, and the issue's workspace [waits](23-auditor.md#the-archive-of-an-auditor) for that comment and the audit.

### Documenter

This step applies once every subtask is done, while the issue has no closure comment and is open or closed as completed. Then the Book check and the Documenter come before the closure. Their waits start with `Docs: `.

**The Book check.** Without a Documenter command after the plan, an issue comment created after it that starts with `@documenter`, by the owner or the author app, the [Book check](10-judgments.md#the-book-check) decides, in this order:

1. **A recorded Book check.** `bookNoChange` of its answers, a sure yes: none of this step, and the closure follows. Otherwise, a sure no or an answer that does not count: `@documenter`.
2. **This pass's call failed.** A permanent failure: `@documenter`. Otherwise none, with the failure's reason: a later pass calls again.
3. **Otherwise** the judgment: `bookCheckRequest` of the title and body of each merged subtask pull request in ST order, on the issue or on its child, from the `pulls` read, recorded on the issue. Its subject is `book@<the Architect run's key>`, the point `Documenter`, the plan's URL, and the `sha256:` digest of the JSON array of `[number, head]` of those pull requests. Its title is `the merged pull requests of the approved plan <plan url> for the Book check`.

`@documenter` has the key `documenter@plan-r<R>`, R the plan's revision, and a relay of two lines: the merged pull requests, `Every subtask of the approved plan <plan url> has a merged pull request: PR <url>, ….`, or `Every sub-issue of the approved plan <plan url> is closed as completed: PR <url>, ….` with sub-issues, and `YADA's Book check found a change to the Book's map: <judgment url>.` for a sure no, `YADA's Book check could not decide whether the Book's map changes: <judgment url>.` for an answer that does not count, or `YADA's Book check is unavailable: <reason>` for a permanent failure. The Documenter's prompt reads a command without a mode as a feature pass, and the relay as its notes:

```text
@documenter
🤖 **YADA**

Every subtask of the approved plan <plan url> has a merged pull request: PR <url>, PR <url>.
YADA's Book check found a change to the Book's map: <judgment url>.

<!-- yada-command:v1 {"key":"documenter@plan-r2"} -->
```

**The Documenter's run.** With a Documenter command after the plan, the newest one decides. The hub pass starts a fresh Documenter agent for each such [role event](19-role-events.md): only the Product Manager and the Architect have [living agents](21-hub-mode.md#living-agents). In this order:

1. **Its open docs pull requests**, lowest number first, go through the same [pull request](#pull-requests) path as a subtask pull request: its Reviewer and Fixer runs, their questions, the [merge rule](#the-merge-rule) with its [P2 triage](#p2-triage), and the merge, also while the Documenter still runs. The first write is the issue's.
2. **Waits.** While an open docs pull request waits, or the run has not started, runs, or has an unknown state: none, `Docs: ` and the waits, such as `Docs: The Documenter run of <url> runs.`
3. **Its creation failed.** A `failed` question: `The Documenter run of <url> did not start. Paseo creation failed: <error>`
4. **Its [result](20-role-results.md)** is its report, a comment signed `📚 **Documenter**`, or one of its docs pull requests, merged or closed by now: none of this step, and the closure follows. A docs pull request without `agent:docs` is not one.
5. **Idle otherwise.** None: `Docs: The Documenter run of <url> is idle without a report and may resume.`
6. **Ended otherwise.** A `failed` question: `The Documenter run of <url> ended without a report or a docs pull request labeled agent:docs.`

Each question has ID `questionId(key, "failed")` with the Documenter run's key, and is asked on the issue. Its `retry` posts `@documenter` again with the answer, key `documenter@<question ID>`.

### The board

The board stage of [chapter 8](8-board.md), `projectColumns` and `stepColumns`, moves the cards after the flow's writes, each after a fresh card read. The board's order is Planned, In work, AI review, Stuck, Waiting for domain review, and Done. While the agents work on a pull request of the issue, its card is in AI review. After the ready notice, the card is in Waiting for domain review. After the merge and the close, it is in Done. The issue's card goes to:

- **In work** when its step posts a command, dispatches the [project gate](22-flow.md#gates) or waits for its run, or a run of one of its events waits, runs, or is idle, and while it is open with sub-issues of the flow, from the split until its close;
- **AI review** instead of In work while a pull request of the issue itself is open (`flowCards` in [src/flow.ts](../src/flow.ts)). The implementation is then done, and the checks, the Reviewer, the Fixer, and the [project gate](22-flow.md#gates) work on the pull request. The owner asked for it on 2026-11-24: In work then means that an agent still builds. A pass that did not read the issue's pull requests keeps a card that is in AI review there. On a board without AI review, the card goes to In work (`projectColumns` in [src/board.ts](../src/board.ts)). An issue in AI review is admitted like one In work;
- **Stuck** when its step asks a question or waits for an answer, or when the [start gate](#the-start-gate) posts a blocker notice or waits after one. On a board without Stuck, the card goes to Blocked;
- **Waiting for domain review** when the [human merge](#the-human-merge) posts its notice or waits after it, when a pull request of a [stack](#the-stack-of-a-sub-issue) gets its stack-ready notice, and when it waits for its stack. The flow gives this column (`FlowColumn` in [src/flow.ts](../src/flow.ts)) to the board stage. On a board without that option, the card goes to Stuck. A card there stays admitted, so YADA still merges its pull request once the owners approve. A new head or a review that asks for changes starts a run of the Reviewer or the Fixer, so the card goes back to AI review;
- **Done** when its step waits on the issue closed as completed;
- nowhere otherwise: the card stays. The card also stays after a comment of the admission record or the note about an [unmarked decision](#unmarked-decisions).

The card of a sub-issue that gets its first `@worker` goes to In work, and the card of each sub-issue of the flow that is closed as completed goes to Done. A sub-issue's own step moves its own card the same way, so a question on it moves only its card to Stuck. These moves are not the issue's write. Each card moves at most once per pass: the first move that names it counts. A card's move follows its step, so with parallel subtasks on the issue it shows the first write or the waits of the pass.

## Delivery without a plan

On a route without the Architect, the Worker builds its [brief](#briefs) as one pull request, as for a plan with one subtask ST-1, without sub-issues. The brief is the approved spec, the spec of the newest Product run when `agent:spec-approved` counts for it, or else the admitted issue text. Its tag names it in keys and IDs: `spec-r<R>` for the spec of revision R, or `admission-<admission time>` for the issue text. Its URL is the spec's comment, or the issue. `deliverBrief` in [src/flow.ts](../src/flow.ts), in this order:

1. **The reads.** `{ reads: { pulls: [N], states: [N] } }`, as for a plan: the pull requests come before any `@worker`.
2. **A merged pull request** of ST-1 or of the brief: [the close](#the-close) of a plan, with the Book check and the Documenter of the brief. A closed issue waits or goes on as there. The closure comment has the marker `<!-- yada-closure:v1 {"id":"c-…","brief":"<brief url>"} -->`, with the ID `c-` and the first 16 hex digits of the SHA-256 of `["yada.closure.v1.brief", repository, issue, tag]` (`briefClosureId`), then `YADA closes this issue: the pull request of its brief <brief url> merged.`, a blank line, and `- ST-1: PR <url> merged at head <sha>.` (`briefClosureBody` in [src/questions.ts](../src/questions.ts)).
3. **An open pull request** of ST-1 or of the brief, the one with the highest number: the [pull request](#pull-requests) path and the [merge rule](#the-merge-rule), with its [P2 triage](#p2-triage).
4. **A Worker command** after the spec's creation, or after the admission for the issue text: the newest one's run decides, as in [Worker runs](#worker-runs) for ST-1. Only a blocked Worker differs: its question says `The Worker run of <url> reported blocked in <comment url>. Your retry runs the Worker again with your answer.` Every `retry` posts `@worker` with the answer and the brief, key `worker@<question ID>`.
5. **The delivery gate**, while the issue has no Worker command since its admission ([the delivery gate](#the-delivery-gate-and-the-merge-gate)).
6. **Otherwise** `@worker`, which names no subtask, with the key `worker@<tag>`, the brief, and the relay of the spec gate when the gate has one.

So an open or merged pull request of the brief continues the delivery, and no second `@worker` follows, also after a re-admission. A pull request of an [earlier scope](#earlier-scopes) does not count. Its waits name no subtask. The Book check has the subject `book@<owner/repo>#<N>:<tag>`, the brief's URL, and the title `the merged pull request of the brief <brief url> for the Book check`. A Documenter command after the spec, or after the admission, counts. `@documenter` has the key `documenter@<tag>`, and its relay's first line is `The pull request of the brief <brief url> merged: PR <url>.` A readmission of an issue with the issue text as its brief changes its tag: the Book check runs again, and the closure comment gets a new ID.

## Commands

A command comment has, in this order:

1. the command, `@pm`, `@architect`, `@worker`, `@review`, `@fix`, or `@documenter`, as the first line, so that the Hub's `startsWith` matches it, or for `@fix` YADA's own [rule](19-role-events.md#the-rules), with the subtask that a Worker's command names: `@worker ST-2`;
2. the signature `🤖 **YADA**`;
3. a blank line and the relay, when it has one;
4. a blank line and the [brief](#briefs), when it has one;
5. a blank line and the marker `<!-- yada-command:v1 {"key":"<key>"} -->` as the last line.

The key names the fact that the command follows:

| Key | Fact |
| --- | --- |
| `pm@admission-<admission time>`, `architect@admission-<admission time>` | The admission, for the route |
| `architect@spec-r<revision>` | The approval of the spec of that revision |
| `architect@drift-r<revision>` | The [drift check](#the-drift-check) of the approved plan of that revision |
| `worker-ST-n@plan-r<revision>` | The start of subtask ST-n of the approved plan of that revision, on the issue |
| `worker@admission-<the sub-issue's admission time>` | The first `@worker` of a [sub-issue](#worker-starts), on the sub-issue |
| `worker@spec-r<revision>`, `worker@admission-<admission time>` | The start of a [delivery without a plan](#delivery-without-a-plan) of that brief |
| `documenter@plan-r<revision>` | The [Book check](#documenter) of the approved plan of that revision, which did not find the Book's map unchanged |
| `documenter@spec-r<revision>`, `documenter@admission-<admission time>` | The same Book check of a brief without a plan |
| `pm@<question ID>`, `architect@<question ID>`, `worker@<question ID>`, `review@<question ID>`, `fix@<question ID>`, `documenter@<question ID>` | The `retry` answer to that question |
| `review@<first 8 digits of the head>` | A conflict or a failed check of a subtask pull request at that head |

`@review` and `@fix` go on the pull request: their fresh read reads the pull request's comments with `readPullRequestComments`, and the post's subject is the pull request. A sub-issue's first `@worker` goes on the sub-issue: its fresh read reads the sub-issue's comments.

The configuration check makes `dispatch.agentLogin` with `[bot]` equal to the author app's login in hub mode ([configuration](3-current-state.md#configuration)), so YADA's commands are role events and its labels count.

**Already posted.** YADA posts a command only for the facts after the newest command, so a command that anyone posted, YADA or the owner by hand, is never posted again for the same fact. YADA's own command is a role event once it is posted: the author app writes it, as `dispatch.agentLogin`. The [comment posts](9-questions.md#posting) also read the issue's comments again right before the post, and a comment by the agent login whose last line is the marker of the same key exists: it is not posted again.

The route of an issue without a command, with no relay, and the issue text as its brief:

```text
@pm
🤖 **YADA**

Brief: the text of issue #1 at its admission of 2026-10-26T09:00:00Z.

<!-- yada-command:v1 {"key":"pm@admission-2026-10-26T09:00:00Z"} -->
```

## Briefs

YADA's `@pm`, `@architect`, `@worker ST-n`, and `@worker` carry a brief: the work that the command gives its role. The command names its brief in one line and quotes none of its text, so the thread holds the issue's text once, also after each retry. YADA gives the brief's text to the agent in the [context](18-event-input.md#the-context) of its first message or its message. The brief is one of:

| Command | Brief |
| --- | --- |
| `@pm` | `Brief: the text of issue #<N> at its admission of <admission time>.`: the title and the text of the issue's admission record |
| `@architect` | `Brief: the approved spec revision <R>, <spec url>.` when the label `agent:spec-approved` counts for the spec of the issue's newest Product run, as in the [spec gate](#the-spec-gate). Otherwise the issue text, as for `@pm` |
| `@worker ST-n` | `Brief: ST-<n> of the approved plan revision <R>, <plan url>.` |
| `@worker` | On a route without the Architect: the approved spec, as for `@architect`, or else the issue text ([delivery without a plan](#delivery-without-a-plan)) |
| `@worker` on a sub-issue | `Brief: the description of sub-issue #<c> by YADA.`: its subtask's text, the plan's link and revision, and the full plan. The description is the newest body version by the agent login at or before the command, so another account's edit never becomes the brief. The first one follows the describe write of the approved plan, which the parent makes first. The first one and a retry need the `owned` read, which finds that description known |

A retry's command carries its role's brief after the relay of the answer. `@review` and `@documenter` carry no brief. The [role prompts](17-role-prompts.md#briefs-in-the-prompts) work from the brief of the command that started their run, and the Reviewer from the brief of the issue's newest `@worker`. A sub-issue's Worker reads nothing from the parent.

The issue text at the admission is the title and the text of the issue's [admission record](#the-admission-record). A later edit does not change it, and YADA reads no edit history for it. The step posts the command only for a known text. When `recordText` gives a reason, the issue waits with `The text of issue #<N> at its admission of <admission time> is unknown: <reason>`.

## The relay

The relay records on the issue the owner's decision that the command follows, word for word, with its date and time, and brings an answer's lines after the first to the new run. The roles work from their [brief](#briefs). The Product Manager and the Architect take a quoted answer as the owner's decision and do not check its author ([role prompts](17-role-prompts.md#the-generic-prompts)). The relay quotes the decision as a blockquote, each line after `> `, an empty line as `>`, without trailing whitespace at its end.

After a judgment that passed, the relay quotes `dispatch.approvalRule`. When the rule has a `url`, the link follows its time in brackets, as an answer's link does:

```text
@architect
🤖 **YADA**

YADA added the label agent:spec-approved for spec revision 3 (<spec url>): the Decisions API approved it in <judgment url>, under widget-owner's standing decision of 2026-10-20T09:00:00Z:

> <the rule's words, line by line>

Brief: the approved spec revision 3, <spec url>.

<!-- yada-command:v1 {"key":"architect@spec-r3"} -->
```

After an `approve` answer, it quotes the answer comment instead:

```text
@worker ST-1
🤖 **YADA**

YADA added the label agent:approved for plan revision 2 (<plan url>) on widget-owner's answer of 2026-10-26T10:00:00Z (<answer url>):

> yada q-0123456789abcdef approve
> <the answer's further lines>

Brief: ST-1 of the approved plan revision 2, <plan url>.

<!-- yada-command:v1 {"key":"worker-ST-1@plan-r2"} -->
```

A `retry` answer is quoted the same way, so that its lines after the first reach the new run:

```text
@pm
🤖 **YADA**

widget-owner answered question q-0123456789abcdef with retry on 2026-10-26T10:00:00Z (<answer url>):

> yada q-0123456789abcdef retry
> <the answer's further lines>

Brief: the text of issue #1 at its admission of 2026-10-26T09:00:00Z.

<!-- yada-command:v1 {"key":"pm@q-0123456789abcdef"} -->
```

A `retry` of the plan's `approval` question can follow a recorded judgment that did not pass. Its relay then ends with a blank line and the judgment's block ([the plan gate](#the-plan-gate)).

A relay can quote a decision that the owner later replaces with a [decision comment](18-event-input.md#decisions). This is possible also while a pull request is open. Each later first message gets the new decision.

The name in the relay is the login of the answer's author, or the project's `owner` for the rule. The relay of an approval names the answer when the owner answered `approve`, and the rule when a recorded judgment of the output passed. The ruleset of that judgment can be any recognized ruleset. A label that the author app added without either gets a command without a relay. Of the Worker commands after a plan, only the first carries the relay.

## Questions

The flow asks `review`, `approval`, and `failed` [questions](9-questions.md#kinds) with `questionBody`, always on the issue whose step asks them: a sub-issue's own questions go on the sub-issue. A flow question has no scope revision: its marker has no `scope_revision`, and its text no `Scope revision:` line. Its approve line says `add agent:spec-approved and start the Architect.` for `review`, `… and start the Worker.` on a route without the Architect, and `add agent:approved and start the Worker.` for `approval`. Its retry line says `run <Role> again. Lines after the first line go to the new run.`, with the role that the retry runs: the Architect for a plan that cannot be delivered and for a blocked Worker of a plan, the Worker for a Worker run without a pull request and for a blocked Worker without a plan or on a sub-issue, the Reviewer for the questions of a pull request, and the Documenter for a Documenter run without its report or docs pull request.
Answers follow the [answer rules](9-questions.md#answers): an unedited comment after the question, by `answerLogin` when the project sets it, whose first line is `yada <id> approve` or `yada <id> retry`. In [login mode](#login-mode) an agent's signed comment is no answer (`answerable` in [src/flow.ts](../src/flow.ts)). On the question of a [Worker run without a pull request](#worker-runs), `yada <id> done` is valid too.

## The pass

After the [hub pass](21-hub-mode.md#the-pass) has made or planned its start, `hubFlow` in [src/flow-runner.ts](../src/flow-runner.ts) runs under the same project lock. The [audit stage](23-auditor.md#the-audit-stage) and the archive stage follow it:

1. **Facts.** For each admitted issue in board order, the role facts, the lookups, the agents, and the events' results of the hub pass, the issue's `comments` and `labels` of [the facts](#the-facts), its admission from the hub pass's `admissions`, or else from the [admission record](#the-admission-record) in its comments, `roleEvents` again since the admission time, the board read's issues with a card, and `admitted`, each admitted issue's admission time, role events, the state of each event's run, and role facts, before the step of any issue. An issue without a record has the pass time as `admittedAt`, no events, and the route `{ reason: admissionWait }`. Its step is the next comment of its record. An issue without role facts, such as a [held](21-hub-mode.md#the-pass) issue, or whose comment has no known first version, gets no write, with the hub's reason, and no card move. A failed comment or label read gets no write either, and its `flow` is `failed`.
2. **Steps.** `flowStep` for each issue. A step that asks for [reads](#the-reads) gets them, and `flowStep` runs again with them, until it asks for no read that the pass has not made. A failed read gets no write, and its `flow` is `failed`. The pass takes each admitted issue after the admitted issues among its followed blockers, and otherwise in board order (`settleOrder` in [src/flow-runner.ts](../src/flow-runner.ts)). A cycle keeps the board order. After the step of a followed blocker, the pass gets its [progress](#the-delivery-gate-and-the-merge-gate). It makes the pull request reads that `blockerProgress` asks for, each read one time per pass. A failed read gives no progress. The reports and the writes keep the board order.
3. **Labels, the call, titles, descriptions, relations, backlog issues, merges, and empty commits.** These are the immediate writes of the [write plan](#read-decide-execute). They go in board order. The first issue whose step is a judgment gets the one Decisions API call of the pass. Each later one is `queued` with `The Decisions API judges one result per pass. This result waits for a later pass.` Before the first label, call, backlog issue, merge, or empty commit, YADA reads the token's login once: a token of another login than `dispatch.agentLogin` adds no label, calls nothing, creates no issue, merges nothing, and pushes nothing, and the write is `failed` with `GH_TOKEN acts as <login>, not dispatch.agentLogin <agentLogin>.` A label is added with `addLabel`, and a stale `agent:approved` is removed with `removeLabel`. A call goes through the [Decisions API adapter](10-judgments.md#the-decisions-api-adapter) with the URL `YADA_DECISIONS_URL`, the key file `dispatch.decisionsKeyFile`, and the protected roots `dispatch.checkout`, the YADA source, and the working directory. Its answers become a judgment comment, `judgmentBody` with the step's title, posted below, on the pull request for the [P2 triage](#p2-triage). A call that fails, or an answer without an answers list, gives `flowStep` the failure: the owner's question, or nothing with the failure's reason. A new title goes through `updateIssueTitle`, a new description through `updateIssueBody`, a relation's removal through `removeBlockedBy`, a backlog issue through `createLabeledIssue`, a merge through `mergePullRequest` at its head, the empty commit of a [queued check](#a-queued-check) through `pushEmptyCommit` on its head, and the run of the [project gate](22-flow.md#gates) through `dispatchWorkflow`. The command of a [hook](#hooks) runs here too, one after the other, without the login check. A run that exits with 0 gives its run record to the comment posts.
4. **Comments.** The [comment posts](9-questions.md#posting) post the comments of the [admission records](#the-admission-record), the commands, the questions, the judgment comments, the P2 triage comments, the closure comments, the comments of retired children, the blocker notices, the notes about unmarked decisions, the notices of a human merge, the run records of [hooks](#hooks), and the notices on pull requests of an [earlier scope](#earlier-scopes), each after a fresh read of the comments of the issue, of the pull request for `@review`, the P2 triage's judgment, the triage comment, and an earlier scope's notice, or of the child for a child's first `@worker` and a retired child's comment, with the login check once before the first post.
5. **Closes.** The pass closes each pull request of an earlier scope with `closePullRequest` when its notice result is `posted` or `exists`. Then the [close stage](12-delivery.md#the-close-stage), `runCloses`, closes the sub-issues and issues as completed, and a retired child as not planned once its comment is posted or exists, each after a fresh read of its state.
6. **Sub-issues.** The [split stage](13-splits.md#the-split-stage), `runSplits`, makes the sub-issues, their links, cards, and relations, and the split comment, one creation per pass.
7. **Cards.** The [board stage](8-board.md), `runColumns`, makes the card moves of [the board](#the-board), each card at most once.

So each issue gets at most one write per pass, besides its card moves, and the pass makes at most one Decisions API call.

The flow state also names, for each admitted issue whose facts it read, the roles whose approval counts, `approvedRoles(facts)`: `Product` when `agent:spec-approved` counts for the spec of the newest Product run, and `Architect` when `agent:approved` counts for the plan of the newest Architect run, by `labelState` as in the gates. The [archive stage](21-hub-mode.md#run-limits-and-archives) then archives their living agents.
It also names the `hung` agents of [hung runs](7-run-end.md#a-hung-tool-call) and the `stopped` agents of [closed stacks](#the-stack-of-a-sub-issue), whose runs the archive stage ends.

`readLabelEvents(connection, repository, number)` in [src/github.ts](../src/github.ts) reads every page of the issue's labeled and unlabeled events, 100 per page, in GitHub's order, each as `{ label, added, actor, createdAt }`, and the issue's first 100 labels from the first page. It returns `{ events, labels }`, with `labels` `null` when the issue has more. An app's actor has `[bot]`, and a deleted account is `null`. An incomplete or malformed page fails the read with `Cannot read the label events of issue <owner/repo>#<n>.` `addLabel(connection, repository, issueId, label)` reads the label's node ID and adds it with `addLabelsToLabelable`. It fails with `Repository <owner/repo> has no label <label>.` or `GitHub did not confirm the label <label> on <issueId>.` `removeLabel(connection, repository, issueId, label)` reads the label's node ID and removes it with `removeLabelsFromLabelable`. It fails with `GitHub did not confirm the removal of the label <label> from <issueId>.`
`readSubtaskPullRequests(connection, repository, number, branched, watched)` reads the issue's cross-reference events, 10 per page (#391). Then it reads each pull request of `branched` that no cross-reference gave, by its number, with the query `SubtaskPullRequest`, in ascending number. `branched` holds the issue's pull requests of the [branch list](19-role-events.md#the-branch-list), and is empty by default. `watched` holds the [watched checks](#a-queued-check) with their apps, and is empty by default. The flow gives it from `dispatch.delivery`. The read returns each [subtask or docs pull request](#the-reads) once as `{ id, number, url, title, body, st, state, head, mergeState, closes, checks }`, with `st` the subtask's number, or `docs`, and `title` and `body` its texts, for the Book check: `state` OPEN, CLOSED, or MERGED, `head` its `headRefOid`, `mergeState` GitHub's `mergeStateStatus`, `closes` its `closingIssuesReferences` as `owner/repo#n`, and `checks`, for an open pull request, the checks of its head commit, its last commit, as `{ name, app, result, at }`: each check run with its app's slug and start time, or a commit status without an app with its creation time. A closed or merged pull request has no checks. The read also gives `branch`, the head branch, or null for a pull request from another repository (`isCrossRepository`). It gives `message` and `committedAt`, the message and the commit time of the head commit. A watched check of an open pull request can have no check run from its app on the head. Then the read also gives `suites`, the head's check suites as `{ app, status, runs, at }`. These are each suite's app slug, status, `latest_check_runs_count`, and creation time, from `GET /repos/<owner/repo>/commits/<head>/check-suites?per_page=100&page=<n>`, page by page by the rules of the check runs. The `checks: read` permission is enough. `readHeadChecks(connection, repository, head, watched)` gives the same `{ checks, suites }` of one head, the check runs and, only while a watched check has no run of its app, the suites. It fails with `Cannot read the checks of <head> in <owner/repo>.` on an incomplete or malformed page. The check runs come from the REST API, `GET /repos/<owner/repo>/commits/<head>/check-runs?per_page=100&page=<n>` at `GITHUB_GRAPHQL_URL` without `/graphql`, with the same `Authorization` header, page by page until it has `total_count` runs: GitHub's GraphQL API gives an app's token a check run of another GitHub App without its app, so the author app's token would not see that the reviewer app made `Paseo review`. The commit statuses come from the GraphQL `statusCheckRollup`, whose check runs the read skips. The read takes the first 100 contexts of the `statusCheckRollup` with the pull request. When the head has more, the query `CommitContexts` reads the next pages, 100 per page, at most 30 pages.
`createLabeledIssue(connection, repository, title, body, labels)` reads the repository's ID with `readRepositoryId` and each label's node ID, and creates the issue with its labels in one `createIssue` mutation. It returns `{ id, number, url }`, and fails with `Repository <owner/repo> has no label <label>.`, before the mutation, or `GitHub did not confirm the new issue in <owner/repo>.` `listIssuesCreatedBy` is the [timer's](11-timer.md) read of a login's issues.

### Output

Each issue of the printed state gets a `flow` field:

```json
{ "issue": 1, "checkpoint": "Hub", "events": [], "flow": { "write": "command", "id": "pm@admission-2026-10-26T09:00:00Z", "result": "posted", "url": "https://github.test/example/widget/issues/1#comment" } }
```

| Field | Value |
| --- | --- |
| `write` | `admission` for a comment of the [admission record](#the-admission-record), `command`, `label`, `question`, `judgment`, `children` for the split stage, `merge`, `rerun` for the empty commit of a [queued check](#a-queued-check), `dispatch` for the run of the [project gate](22-flow.md#gates), `close`, also for a pull request of an [earlier scope](#earlier-scopes), `closure`, `notice` for a retired child's comment or an earlier scope's notice whose close did not follow in this pass, `retitle`, `describe`, `unblock`, `issue` for a backlog issue, `notice` also for a [blocker notice](#the-start-gate), the note about an [unmarked decision](#unmarked-decisions), and the notice of a [human merge](#the-human-merge), `triage` for a P2 triage comment, `hook` for the run of a [hook](#hooks) and its run record, or `null` for an issue without a write in this pass |
| `id` | The ID of a comment of the admission record, the command's key, the label, the question's ID, the judgment's ID, the split comment's ID, the pull request's URL, also of a closed pull request of an earlier scope, of a pull request that gets an empty commit, and of a pull request whose head gets the AI review, the closed, retitled, or described issue as `#n`, the child that a removed relation blocked as `#n`, the closure comment's ID, the retired child's notice ID, the earlier scope's notice ID, the blocker notice's ID, the note's ID of an unmarked decision, the notice ID of a human merge, a backlog issue's `#<pull request>/p2-<hash>`, the head of a triage comment, or the ID of a hook's run record |
| `kind` | The question's kind |
| `result` | `posted`, `exists`, `added`, `removed` for a label that the [drift check](#the-drift-check) removed, `planned`, `queued`, `failed`, `done` for a split stage without a failure, for a new title, for an empty commit, and for a dispatch, `merged`, `pending` for a [merge that GitHub already has in progress](#the-merge-rule), `created` for a backlog issue, or the close stage's `closed`, `exists`, or `skipped`. Absent for an issue that waits |
| `url` | The comment, for a post, or the new backlog issue |
| `reason` | Why the issue waits, or why the write is `queued`, `pending`, `skipped`, or `failed` |
| `writes` | The split stage's writes of this pass ([output](13-splits.md#output)) |

The printed issue also gets a `board` field when its card moved: the board stage's [result](8-board.md). The printed state also gets the column of every card of the board read, after the moves of the pass: [the cards of a pass](8-board.md#the-cards-of-a-pass). A `failed` result, or a failed card move, makes the command [exit with status 1](6-dispatch.md#the-command). Waiting for the owner does not change the exit status of a hub-mode pass.

## Read, decide, execute

A pass has three phases. The same facts, clock, and project settings give the same actions in the same order. This is true for a dry run and for a send pass.

1. **Read.** The [steps](#the-pass) of the issues come from the reads of the pass. `flowStep` is pure. When it asks for a read, the runner makes the read and gives the result to `flowStep` again. The planner reads no time, network, file, or environment.
2. **Decide.** `plannedWrites` in [src/flow-plan.ts](../src/flow-plan.ts) puts the actions of the steps in one order. `writeStages` gives the stage of each action type:

   | Stage | Action types |
   | --- | --- |
   | `immediate` | `Judge`, `Label`, `Unlabel`, `Retitle`, `Describe`, `Unblock`, `File`, `Hook`, `Merge`, `Rerun`, `Retarget`, `Dispatch` |
   | `post` | `Admission`, `Command`, `Question`, `Closure`, `Notice`, `Retire`, `Withdraw`, `Triage` |
   | `close` | `Close` |
   | `split` | `Split` |

   The plan holds the stages in this order. In each stage, the issues keep the order of the pass. So the deferred writes (`post`, `close`, and `split`) come after each immediate write, also after the immediate write of a later issue. The card moves of the board stage come last.
3. **Execute.** `hubFlow` makes the writes in the order of the plan. The [comment posts](9-questions.md#posting) keep the order of the issues. Some comments come from the result of an immediate write. These are the judgment comment of a Decisions API call and the run record of a hook. A dry run plans the writes in the same order, and `flowEffects` in [src/dry-run.ts](../src/dry-run.ts) lists them with `plannedWrites`. A dry run does not know the result of a write, so it lists the call and the hook, but not their comments. It also lists no close of a pull request of an earlier scope, because that close needs the result of its notice.

**Shared facts.** The hub pass and the flow get two facts from the same pure function. `recordedAdmission` in [src/admission.ts](../src/admission.ts) gives the admission of an issue from YADA's record in its comments. `mergeSettings` in [src/flow.ts](../src/flow.ts) gives the merge settings of the project: the required and trusted checks. With `dispatch.humanMerge` they also hold the human gates, the AI review, the merge of a clean pull request, and the hooks. The hub pass uses the checks of these settings to hold a Reviewer for a [queued check](#a-queued-check).

**Cached facts and fresh facts.** A pass can take the subtask pull requests of an issue from its pulls file in the [read cache](21-hub-mode.md#the-read-cache). It uses the file only for an equal change key and a file under 60 minutes old. No pull request in the file can be open. An absent file, a file that is not valid JSON, an old file, or a file with another key gives a fresh read. The step is the same as with a valid file. A dry run uses no file. Each write takes its facts from a fresh read, never from the cache or from an earlier plan:

| Write | The fresh fact |
| --- | --- |
| A merge | The head of the pass's read of the open pull request. GitHub merges only at that head (`expectedHeadOid`) |
| An empty commit | The head of the pass's read. GitHub moves the branch only as a fast-forward from that head |
| A comment post | A fresh read of the comments just before the post. A comment with the same ID exists: `exists`, and no second post |
| A close | A fresh read of the state of the issue |
| A card move | A fresh read of the card |
| A label or a Decisions API call | A fresh read of the login of the token |

The pass reads an open pull request again in each pass. Thus the same head with new checks or a new approval gives a new step. A new head gives a merge at the new head only after its own approval. [test/flow-runner.test.ts](../test/flow-runner.test.ts) has the tests of these rules, with the names that start with `YF-06`.

## The dry run

`--dispatch --dry-run` makes the same reads and plans each write: a label, the call, a backlog issue, a merge, each post, each close, the split stage's writes, and each card move are `planned`, and the [dry-run report](6-dispatch.md#the-dry-run) lists them as effects after the role creation, in a real pass's order, the order of the [write plan](#read-decide-execute): the `decisions` call, the `label` writes and the `unlabel` effects `{ issue, label }` of the [drift check](#the-drift-check), the `retitle` and `describe` effects `{ issue, issueId }` and the `unblock` effects `{ issue, issueId, blockerId }`, each with the child as `issue`, the `issue` effects `{ issue, id }` of backlog issues, and the `hook` effects `{ issue, id, hook }` of [hooks](#hooks), whose commands do not start, the `merge` effects `{ issue, pullRequestId, head }` and the `rerun` effects `{ issue, pullRequestId, head, branch }` of empty commits, and the `dispatch` effects `{ issue, workflow, pullRequest, head }` of the [project gate](22-flow.md#gates), all of these immediate effects together in board order, the `admission` posts `{ issue, id, at }` of the [admission records](#the-admission-record), the `question`, `command`, `closure`, retired children's, blockers', unmarked decisions', human merges', and earlier scopes' `notice`, and `triage` posts, `{ issue, pullRequest, head }` for a triage comment, the `close` effects, the split stage's effects of [chapter 13](13-splits.md#output), and the `move` effects. A planned card move leaves its printed issue. A dry run makes no call, so it never plans a judgment comment. A [held](21-hub-mode.md#the-pass) issue plans no effect.

## Restart

Every write is a fact on GitHub that the next pass reads, so a pass can stop at any point:

| Stop | The next pass |
| --- | --- |
| Before a write | Derives the same write again |
| After a part of the admission record, before its head | Finds the part, and posts the next missing part or the head |
| After the head of the admission record, before the first command | Finds the record: its time is the admission time, and the first command follows, keyed by that time |
| After a move of the card into Planned again | Finds the same record: no second record, and no second command for the same keys |
| After the owner deleted the head of the record | Finds no head that counts, and posts a new record at its pass time. The issue starts again at its first step with new keys |
| After the judgment comment, before the label | Finds the recorded judgment and adds the label |
| After the label, before the command | Finds the label, which counts, and posts the command with its relay |
| After the command, before its agent starts | Finds the command as the newest event: it waits, and the hub pass starts its agent or sends it to the living agent |
| After a message, before its agent's run changed anything | Finds the message in the agent's timeline, and waits until the agent ran and stopped |
| After a post whose answer was lost | Finds the comment in its reads, and its fresh read before a post finds the marker |
| After a question | Finds it asked, and waits for its answer |
| During or after a [hook's](#hooks) command, before its run record | Finds the notice without the record, and runs the command again with the same input. A hook command must be safe to run again |
| After the empty commit of a [queued check](#a-queued-check), before the held Reviewer starts | Reads the new head, whose commit message is the empty commit's. It pushes no second commit. The hub pass starts the Reviewer once the check has a result |
| After a blocker notice, before its card moves to Stuck | Finds the notice, posts no second notice, and moves the card to Stuck with the wait |
| After a blocker's last relation is gone or it closed as completed | The issue is not held, and its next pass reads it: the gate passes, and the first command follows |
| After the approval of each open, followed blocker's plan, before the record of the blocked issue | Settles the progress of the blockers again. The start gate passes, and the record follows |
| After the record of a planned-ahead issue, before its first command | Finds the record, and settles the blockers' progress again. The start gate passes, and the command follows |
| After a blocker's new plan revision, before its approval | A blocked issue without its first command waits again. One with a command goes on |
| After the last code merge of a followed blocker, before its close | Settles the progress of the blocker again from its pull requests. The delivery gate passes. The merge gate still holds |
| After the delivery gate passed, before the drift check's read | Asks for the changes since the plan's base again, after one fetch in the pass |
| After a failed fetch or `git` command of the drift check | The issue gets no write in the pass. The next pass fetches and reads again |
| After a drift `@architect`, before the removal of `agent:approved` | Finds the drift command as the newest command and the label before it, and removes the label |
| After the removal of `agent:approved`, before the drift run's plan | Finds no label, and waits for the Architect run |
| After the approval of the drift run's plan | Finds the drift command as the command of the plan's run: no second check, and the delivery starts |
| After a child's creation, before its link, card, or relations | Finds the child by its marker among the parent's sub-issues or the issues that the login created, and the split stage adds what is missing |
| After `@worker ST-n`, before its agent starts | Finds the command that names ST-n: ST-n waits, and other ready subtasks go on |
| After a sub-issue's first `@worker`, before its agent starts | Finds the command among the sub-issue's role events: the sub-issue started, and the issue posts no second `@worker`. The comment stage's fresh read of the sub-issue's comments finds it by its marker too |
| After a sub-issue's question, before its card moves | Finds the question on the sub-issue, and moves only its card to Stuck |
| After a sub-issue's merge, before its close | The sub-issue's flow reads the pull request MERGED, and closes it as completed |
| After a failed board read, which also gives the card order | The run ends in [BoardReadFailed](3-current-state.md#reading-the-board) and starts no subtask. The next pass reads the board and the order again |
| After the spec's label on a route without the Architect, before `@worker` | Finds the label, which counts, and posts `@worker` with the relay and the spec as its brief |
| After `@worker` without a plan, before its agent starts | Finds the command after the brief: it waits, and posts no second `@worker` |
| After a re-admission of an issue whose brief has an open or merged pull request | Reads the pull request first, and goes on with its review, its merge, or the Book check, without `@worker`. A pull request of an [earlier scope](#earlier-scopes) does not count |
| After the note about an [unmarked decision](#unmarked-decisions) | Finds the note by its ID, posts no second note, and goes on with the next comment without a note or the next row of the step |
| After the notice on a pull request of an earlier scope, before its close | The comment stage's fresh read finds the notice, `exists`, and the pass closes the pull request |
| After the notice of a [human merge](#the-human-merge), before its card moves | Finds the notice of the head, posts no second notice, and moves the card to Waiting for domain review with the wait |
| After the notice of a pull request of a [stack](#the-stack-of-a-sub-issue), before the other ones are ready | Finds the notice, and waits for the stack. Each other pull request reads that notice on its own pass |
| After the merge of B's pull request, before the retarget of c's | Reads the merge and the base of c's pull request, and retargets it once |
| After the retarget, before c's merge | Reads the base branch, and merges c's pull request once GitHub shows it clean |
| After a restack command, before its stacked comment | Its run decides: a wait, or a question once it ended without the stacked comment |
| After a restack's stacked comment, before YADA's `@review` of the rebuilt head | Finds the stacked comment of the head without a later Reviewer or Fixer event for that head, and posts the `@review` with the same key. The fresh read before the post finds a request whose answer was lost |
| After YADA's `@review` of a rebuilt head | Finds the request as a Reviewer event after the stacked comment: its run decides, and no second request follows |
| After the retarget of a pull request whose head did not change | Finds the head's request and review: no new request |
| After a request or a verdict of the old head that came after the stacked comment of a new head | Finds no event for the new head once the old run ended, and posts the request of the new head with its own key |
| After a push on a pull request with a notice | Reads the new head, which has no approving review: the Reviewer of the push decides, and its approval gets the notice of the new head |
| After a person's merge | Reads the pull request MERGED, and goes on as after YADA's merge |
| After a merge whose answer was lost | Reads the pull request MERGED, and goes on: the child's close, or the closure comment |
| After the last sub-issue's close | Finds every sub-issue closed as completed, and goes on with the Book check |
| After the merge, before the child's close | Closes the child |
| After a retired child's comment, before its close | Its fresh read finds the comment, and the close stage closes the child as not planned |
| After a child's new description or a removed relation | Reads the new marker or the relations in the board read, and goes on with the next child or step |
| After a new revision, before its split comment | Finds the children of the kept subtasks by their parent and `ST-n`, and the split stage makes only what is missing |
| After the P2 triage's judgment, before its first backlog issue | Finds the judgment on the pull request, and files the first issue |
| After a backlog issue, before the next one or the triage comment | Finds the issue by its marker among the author app's issues, and files the next one or posts the triage comment |
| After the triage comment, before the merge | Finds the triage comment of the head, and goes on with the merge rule |
| After the Book check, before `@documenter` | Finds the recorded judgment, and posts `@documenter`, or the closure comment for no change |
| After `@documenter`, before its agent starts | Finds the command after the plan: it waits, and the hub pass starts its agent |
| After a docs pull request's merge, before the closure | Reads it MERGED, and posts the closure comment once the Documenter's run ended |
| After the closure comment, before the close | Finds the comment, and closes the issue |
| After GitHub closed the issue at the merge, before the closure comment | Reads the issue closed as completed without its closure comment, and goes on with the Book check and the closure comment |
| After the close, before the move to Done | Reads the issue closed as completed, and moves the card to Done |
| After the answer `done`, before the close | Finds the answer, and closes the issue |
| After a close by `done` or by a person, before the closure comment of the [closed route](#the-closed-route) | Reads the issue closed as completed without a merged pull request of its own, and posts the closure comment. It posts no admission record |
| After the closure comment of the closed route, before the move to Done | Finds the comment, and moves the card to Done |

## What the flow does not do yet

The flow does not:

- fix a P2 advisory in its pull request: each advisory becomes a backlog issue or is skipped;
- approve part of a blocked plan;
- remove an approval label that does not count, such as the label of an earlier plan after a retry of the Architect: the owner removes it. Only a drift `@architect` removes the label of the old plan ([the drift check](#the-drift-check));
- ask the owner about a sub-issue closed with another reason than completed: its issue waits, open and In work;
- end the work on a parent with sub-issues of the flow that a person closes as completed: the [closed route](#the-closed-route) does not apply to it, and its delivery goes on;
- restart a running Worker when a new revision changes its sub-issue's description: a later `@worker` on it names the new description.

[Flow facts](../test/flow-facts.ts) build deterministic issue and pull request inputs. [Plan approval cases](../test/plan-approval.ts) check the approval threshold, question, retry, and judgment version against the same facts.
