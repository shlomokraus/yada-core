# Tracker and issue flow

This document describes the intended workflow.
[The Book of YADA](book/README.md) describes the implemented part: Tracker startup, request preparation, dispatch, the run-end judgment, Decisions API judgments of Product and Architect results, Product to Architect continuation, question and notice comments with the owner's answers, card moves to In work and Stuck, the timer that runs passes about every 60 seconds, and, in a project that configures `dispatch.delivery`, the delivery of a single-task plan through Review, Fixer, the Book check, the owner's merge question, the merge, and Closure, and with `dispatch.delivery.splits` the delivery of a split plan as native sub-issues of the issue. It also describes the archive of retired agents and their Paseo worktrees.

## Design principle: restart at any point

Every design decision must satisfy this rule:
the Tracker can stop at any point, stay stopped for any length of time, and recover on its next run without corrupt state.
Each run must be as stateless and deterministic as possible.

- Each run rebuilds its view from external sources: GitHub, Paseo, and repository files. It does not rely on memory of earlier runs.
- Identities derive from external facts, for example repository, issue, role, and scope revision. Avoid random identities that must be saved to stay stable.
- Before an effect is sent, check with the same identity whether the effect already exists. A repeated run must not create a second agent, comment, or card move.
- Local state is a last resort. If it exists, losing it must not cause a duplicate effect, and each write must be atomic.
- The same external facts must produce the same decisions and actions.

## Design principle: a state machine, not an event processor

YADA acts as a pure state machine wherever possible. Each pass reads the current state and acts on it.

- The current state is the board column of each card, the state of each issue, pull request and agent, and YADA's records.
- A pass can use a cache of this state, for example the [read cache](book/21-hub-mode.md#the-read-cache). It uses the cache only when a change key shows no change.
- A decision does not need to know how the state came to be. Do not read GitHub timeline events (status, label, rename or close events) to find a past state. These events can be late or missing (#313, #327).
- Sometimes YADA needs a fact from the past, for example the brief text at the admission. Then YADA writes the fact as its own record when it first sees it. Later passes read that record.
- An exception needs a written reason in the plan, and a test for a late event and for a missing event.

## 0. Tracker startup

The Tracker is a state machine that manages the state machines of admitted issues, the sub-issues of a split among them.
Its first state is **Startup**. An issue's first step remains **Planned**.

Startup selects a project by name, acquires its pass lock, loads that project's configuration, and reads its board.
Each project has its own folder, `projects/<name>/`. Its configuration identifies the GitHub repository, its board, its owner, and optional further admitters.
Startup ends in **Ready** with the admitted unfinished issues, in **Idle** when there are none, or in a failure state with a reason.
After Ready, each admitted issue advances through its own state machine. Startup never selects a different project after an error.
Selecting a project or reaching Ready does not itself authorize an agent start.

[The Book of YADA](book/3-current-state.md) describes the implemented command, configuration fields, transitions, and failure reasons.

### Testing the state machine

Define the initial state, supplied facts, rule answers, and time for each scenario.
Run one transition or a sequence with controlled inputs. Compare the resulting state and actions with the expected result.
Also assert which actions must not occur.
Fake GitHub, Paseo, and Decisions API responses allow repeatable tests without real side effects.
Separate adapter tests must later check that real services satisfy those assumptions.

Each transition is a pure function that returns the next state and the actions to perform. An input is the result of an earlier action.
Expected failures become states with a reason. Invalid state/input combinations throw as programming errors.
[The Book of YADA](book/2-architecture.md#testing) describes the current test suites.

## 1. Admission and state

The Project has four columns: **Planned, In work, Stuck, Done**. A board can add **Waiting for domain review** for a pull request that the agents approved and that waits for the domain owners. Stuck stays for questions and failures.
The configured owner, or a configured admitter, puts an issue into Planned to admit its current scope.
The Tracker reads the repository's issues on this board and each card's Status. It reads no Status change events.
An issue is admitted when its card is in Planned, In work, AI review, Stuck, Blocked, or Waiting for domain review. The Tracker does not read who moved the card, or when. The owner's statement of the board writers in the configuration names the logins that can write the board.
The configured owner and admitters control admission. Each project must explicitly authorize any bot that can admit work.
The Tracker records that admission in YADA's admission record, a set of its comments on the issue. The record holds the time of the pass that writes it, and the issue's route labels, title, and text at that time ([Book chapter 22](book/22-flow.md#the-admission-record)). A later scope change does not silently expand that authority.
It needs no separate lead-agent go command for routine work within the admitted scope.
The sub-issues of an approved split, its children, inherit the parent's authority for their own declared scope: the Tracker creates them and moves each new card into Planned as `dispatch.agentLogin`, which admits it, and admits a child only while its parent is admitted and its admitted text is still the approved task.

With no unfinished admitted issues, the Tracker does nothing.
Otherwise, it collects current state and evaluates each issue's current checkpoint.

Keep three fields separate:

- **Step:** Product, Architect, Worker, Review, Fixer, Documenter, Merge, Completion, or Closure.
- **Checkpoint:** the specific question inside that step, such as start observed or output complete.
- **Process state:** Idle, Working, Stuck, or Finished.

Planned is the entry step. A child of a split starts at Worker.
Failed means human intervention is necessary. It leaves the current step Stuck, not Finished.
Normal waiting for an agent, a check, a dependency, or capacity does not mean Stuck.
The board displays state. A board column alone never proves completion.

## 2. Main flow

```mermaid
flowchart TD
    Q[Issue in Planned] --> P{Requires Product?}
    P -->|Yes| PM[Product agent]
    PM --> PC{Spec and required artifacts complete?}
    PC -->|No| H[Stuck: request human intervention]
    PC -->|Yes| M{Mockups present?}
    M -->|Yes| MH[Wait for human review]
    MH -->|Approved| A{Requires Architect?}
    M -->|No| A
    P -->|No| A
    A -->|Yes| AR[Architect agent]
    AR --> AC{Plan, task declaration, and artifacts complete?}
    AC -->|No| H
    AC -->|Yes| AH[Wait for human approval]
    AH -->|Approved| S{Single task or split?}
    A -->|No: standalone| W[Worker]
    S -->|Single| W
    S -->|Split| C[Create subissues, dependency links, and board items]
    C --> MS[Monitor subtasks: each subissue starts once every issue that blocks it is closed as completed]
    MS -->|Each subissue, in parallel where allowed| W
    MS -->|Every subissue closed as completed| D[Completion checks]
    W --> WO{Worker output ready?}
    WO -->|No| H
    WO -->|Yes| R[Reviewer]
    R --> RV{Valid current-head verdict?}
    RV -->|Changes required| F[Fixer]
    F -->|Valid updated output| R
    RV -->|Approved, no Book check| DC[Documenter on the same PR]
    DC -->|Book changes committed| R
    DC -->|Book current| G
    RV -->|Approved with a Book check| G[Merge gate, owner's merge question, and merge]
    RV -->|Missing or invalid result| H
    G --> D
    D --> CL[Close issue and observe completed closure]
    CL --> Z[Done: Finished]
```

Every agent box uses the checkpoints below. The diagram omits their repeated wait and failure branches.
[Chapter 12 of the Book](book/12-delivery.md) describes the implemented part after a single-task approval, in a project that configures `dispatch.delivery`: Worker, Reviewer, Fixer with its round limit, Documenter with the Book check, the merge gate with the owner's merge question, YADA's merge of the exact head, and closure after any merge. [Chapter 13](book/13-splits.md) describes the split path with `dispatch.delivery.splits`: each child runs that chain on its own sub-issue, and the parent's closure follows once every child is closed as completed. Completion checks beyond the merges are not implemented.
Missing evidence means unknown, not No. Read again or request intervention according to the applicable rule.
Rejected approvals leave the issue at that checkpoint until an explicit response defines recovery or revision.

## 3. Shared agent checkpoints

The Tracker uses the same sequence for Product, Architect, Worker, Reviewer, Fixer, and Documenter.

| Checkpoint | State to inspect | Next action |
| --- | --- | --- |
| Ready to start? | Current scope, prerequisite results, approvals, capacity, existing operations | Wait or start the derived request |
| Start observed? | Request ID, Paseo agent ID, run identity, elapsed time | Observe the same request until Started, Failed, or Timeout |
| Run ended? | Current Paseo state and correlated end evidence | If ended, check output. Otherwise inspect progress |
| Running normally? | Activity, errors, last progress, configured time budget | Wait on normal progress. Raise human intervention for a stuck or failed run |
| Output valid? | Result receipt, required artifacts, current issue revision and PR head | Continue, route review findings to Fixer, or request human intervention |

An accepted start request does not prove that the agent started.
A running agent is not necessarily making progress.
A stopped agent does not prove successful completion.
An agent's result receipt must match the operation and scope revision.
The Tracker also checks Paseo state. A receipt alone does not prove that the agent stopped.

## 4. Start and check

```text
Derive the operation key from current facts
  → Look up the key in Paseo; a receipt means observe, never resend
  → Only on explicit absence, send one start request
  → Observe the matching agent
       Started → monitor the run
       Failed  → Stuck, ask human
       Timeout → keep the operation uncertain; the next pass looks up the same key
```

One pass lock prevents overlapping Tracker passes.
The next pass derives the same key and resumes observation of the same operation. No local request state is necessary.
Do not hold a process open for the entire agent run.

Timeout does not mean that nothing started.
Keep the capacity reservation until evidence establishes the actual outcome.
Retry only when the adapter can prove no effect or safely reuse the same idempotent request.
A new request ID cannot bypass an unresolved earlier start.

## 5. Multiple tasks

Architect declares **single** or **split**.
A split includes stable task keys, scope, acceptance criteria, and dependency edges (`blocked_by`) in the plan's task manifest.
Human approval covers the exact plan and task set: only the approval of a question that named the valid manifest's sub-issues creates them.

Each task becomes a native GitHub sub-issue of the issue, its child:

1. The Tracker creates one child per pass, with a marker that names the parent, the plan comment, and the task, and links it to the parent. It adds the child's card to the board in Planned and a native blocked-by relation for each `blocked_by` edge. Each write is checked against GitHub first.
2. Once every child exists with its links, the parent gets one comment that lists them, and its card is In work while the children are open.
3. A child goes straight to Worker: its plan is the parent's task. Its chain is the single path of §2 on the child, with its own PR, merge question, closure, close, and Done.
4. A child is ready when every issue that natively blocks it is closed as completed. The native graph is the source of truth; a mismatch with the manifest is reported but does not block. A child that is not ready waits; waiting is not Stuck.
5. Ready children start like any issue: in board order, within the configured capacity, one start per pass and one agent per issue.
6. A child that needs a human pauses only itself and the children that it blocks. A child closed as not planned stops the parent's completion and asks the owner once.
7. When every child is closed as completed, the parent gets one closure comment that lists each child with its PR, the close, and Done.

Every value derives from GitHub and the approved plan on each pass, so a restart finds every child, link, and chain again.
Check for cycles before approval: a manifest with a cycle, an unknown blocker, or a repeated key is not offered as a split.
Run each shared completion requirement once, at its declared owner. One issue-level check must not run once per task or block its own prerequisite tasks.

## 6. Review through completion

| Step | Continue when | Normal wait or return | Human intervention |
| --- | --- | --- | --- |
| Review | A valid verdict covers the current PR head | Required changes go to Fixer | Missing or invalid output, failed or stuck Reviewer |
| Fixer | The same PR contains the required corrections and valid output | Return to Review for the new head | Failed run, missing output, or correction outside scope |
| Book check | An approved head has a valid Documenter result: an impact list and the Book checks passed, with Book changes only under `book/` | Book changes return to Review for the new head | Failed run, missing output, or a change outside `book/` |
| Merge | Current-head approval, passing required checks, no active fix, and configured merge authority | Pending checks wait. A changed head returns to Review. In-scope corrections go to Fixer | Conflicting authority, unsupported recovery, or failed required action |
| Completion | All configured task or parent requirements pass | Pending jobs wait. Required documentation PRs use the review-fix-merge loop | Failed delivery checks, missing artifacts, or required acceptance |
| Closure | Completion still passes and GitHub records completed issue closure | Observe the saved close request | Closure failure or a conflict with the required result |

Implemented, with `dispatch.delivery` ([Book chapter 12](book/12-delivery.md)): Review, Fixer, Book check, Merge, and Closure. Required changes go to Fixer, and every Fixer result returns to Review, until `dispatch.delivery.reviewRounds` verdicts that require changes ask the owner whether a Fixer runs once more. An approving verdict on a head without a Book check starts the Documenter on the same PR, and its Book changes return to Review. An approving verdict on a head with a Book check reaches Merge: a failed required check or a conflict goes to Fixer, a pending check, an unknown mergeability, or a draft waits, and otherwise the owner gets one merge question for that head. The merge authority is always the owner: the Tracker merges the exact head only after the owner's approval, after a fresh preflight, with a merge commit. A push starts a new Review, and any merge, also a person's, leads to Closure. Completion has no checks beyond these yet.

The Tracker performs routine merge and closure actions itself under the configured rules.
It does not hand those actions to a lead agent.
Merge uses the exact reviewed head and a fresh preflight.
An accepted merge or close request is not proof that the operation happened.
Prevent PR closing keywords from closing an issue before its completion requirements pass.
No production deployment is implicit in this initial design.

## 7. One Tracker pass

1. Acquire the pass lock.
2. Collect current GitHub and Paseo evidence, including every required page.
3. Reconcile existing operations, found by their derived keys, before planning new actions.
4. Build the state for the current checkpoint.
5. Send the applicable rule questions and state to the Decisions API.
6. Check answers and evidence. Select continue, wait, or human intervention.
7. Check authority, current revisions, dependencies, and capacity again before an external action.
8. Derive the action identity. Confirm through the same identity that the effect does not exist yet, then send it.
9. Apply the board projection. Release the lock. The next pass reads the actual effect again.

A later pass observes the actual effect. A Node.js loop on the host starts a pass of each project about every 60 seconds (#16); [chapter 11 of the Book](book/11-timer.md) describes it. Event-driven wake-ups are not implemented.

## 8. State sources

| Source | Gather | Do not infer |
| --- | --- | --- |
| GitHub Project | Admitted items, Status, item identity | Completion from a column alone |
| GitHub issues | Content, labels, comments, native hierarchy and dependencies, closure reason | Approval from untrusted prose |
| GitHub PRs | Current head, reviews, checks, merge state and target | Current approval from an older head |
| Paseo | Correlated agent/run identity, live state, progress, errors, end evidence | Absence from a partial agent list |
| Derived values | Admitted scope and its revision, operation keys, prompts, base commit. Recomputed on every pass from the sources above | Anything that the sources do not support |

Every fact includes its source, observation time, and whether collection was complete.
Keep step, checkpoint, process state, current rule version, and next action beside the evidence.
Pending human questions are issue comments with stable IDs. A restart finds them again, so each logical question is sent once.
An authenticated answer must refer to the exact question, scope, and artifact revision.
After a valid answer, the next pass continues without a separate coordinator.

## 9. Paseo adapter contract (design only)

The installed interface is documented in [the Book of YADA](book/5-paseo-contract.md).
The following contract is proposed for the dispatch slices. The Tracker implements `readCreation` and `createAgent`, lists agents by label with their state, and implements `readAgent` without the timeline ([Book chapter 5](book/5-paseo-contract.md#adapter)).

Use the modern session protocol with three bounded operations:

| Adapter operation | Protocol / result |
| --- | --- |
| `createAgent(dispatch)` | `agent.create.request`; return the complete creation receipt and response error, without reducing uncertainty to a generic failure |
| `readCreation(operationId)` | `creation.subscribe.request`, `kind: "agent"`, `subscribe: false`; distinguish a receipt, explicit null, transport failure, and malformed data |
| `readAgent(agentId, cursor?)` | Fetch the exact agent and its timeline; retain active turn, pending permissions, errors, pagination, epoch, gap/reset information, and observation time |

A small transport must validate response schemas and match response `requestId` values.
The public SDK alone does not expose the independent creation lookup needed on restart.
Implement only these required wire calls, or expose that lookup through the client before relying on it; do not call private methods as if they were public contracts.
Require the server's `creationLifecycle` feature before sending. Do not allow legacy fallback.
Bound connect and response time per pass. A deadline or disconnect after sending means an unknown outcome, not a cancelled operation.

### Deterministic dispatch

The Tracker stores no dispatch state of its own. [Section 10](#10-dispatch-decisions) defines how each run derives the request again.
Map the derived operation key to `idempotencyKey`. Derive the agent UUID and the initial-message ID from the same key.
Use `config.systemPrompt` for the role instructions and `initialPrompt` for the task.
Transport request IDs may change between calls.

### Recovery and launch prerequisites

Before planning a start, look up the creation receipt for the derived key on the configured daemon. Then read the known agent by exact ID.
A receipt means the operation exists: observe it and never send it again.
Only an explicit null from the lookup permits a send. A lookup error, a timeout, or malformed data is not absence: wait for the next run.
Keep uncertain operations and their capacity reservations until evidence resolves them.
A partial agent list, an idle status, or a disconnected client alone does not authorize a new identity.
Key conflicts require intervention, not a new key.

Before a first send, verify current admission, scope, prerequisites, complete evidence, and capacity.
The capacity policy is a configured number of active or uncertain operations per project, one by default, with at most one running agent per issue, a child of a split included ([chapter 6 of the Book](book/6-dispatch.md#capacity)). A pass still sends at most one start.
No dispatch is allowed while executable context or recovery is incomplete.

Creation `completed` records creation/start acknowledgement only.
Advancing a role requires both correlated end evidence and validated role output/artifacts.
The durable recovery of missed terminal events remains unresolved in the installed contract; do not infer success from `idle` or a role receipt alone.

## 10. Dispatch decisions

The owner selected these answers on 2026-10-23 (#3). Slices #4, #5, and #6 implement them.

### End evidence

A role run has ended when both of these are true:

- The issue has a `yada-result:v1` comment with the same `operation_id` and `scope_revision` as the derived request. The [common role contract](prompts/legacy/common.md) defines this receipt. Only a comment by the project's configured agent login (`dispatch.agentLogin`; the configured app login) counts, and only when no other account edited it last.
- A read of the exact Paseo agent shows that it is not running: no open turn, no pending permission, and a status of `idle`, `error`, or `closed`. A `running` or `initializing` status without an open turn counts as running until Paseo has recorded no activity (`updatedAt`) for fifteen minutes. Only a status left over from a crash grows that stale, because Paseo updates the time on every timeline event. The owner selected this rule on 2026-10-23: a normal run end is detected at once, and a crashed run is detected after the timeout. An `idle` agent whose issue has no receipt for the operation still counts as running for 45 minutes after its `updatedAt`, because Claude Code ends a turn while a background job runs and resumes when the job finishes (#25, [chapter 7 of the Book](book/7-run-end.md#judgment)).

One of these alone does not end the run. A receipt from an agent that is still running means wait. One exception (#13): when a revision message to the same agent continues it with a later operation, that message ends the earlier operation, even while the agent runs. [Chapter 6 of the Book](book/6-dispatch.md) describes the rule.
An agent that is not running and has no receipt means human intervention.
The Tracker does not rely on live Paseo end events, because a restart can miss them.

### Known gaps after slice B

- **Shared author:** accounts that use the same app token share a GitHub identity. Do not treat the name in a comment body as proof of authorship.
- **Rule changes apply to history:** each pass derives every issue's position again from all of its comments, so a change to the chain, answer, or judgment rules also applies to the comments of issues already in progress. On 2026-10-24, accepting answers from any author made the lead's earlier test `retry` on #12, which the old rule ignored, the first valid answer. It started a duplicate Product run. Before landing such a change, run `GH_TOKEN=$(gh auth token) npm start -- yada --dispatch --dry-run` in a checkout of main and in a worktree with the change, close together in time, and compare the two outputs, for example with `diff`. Each difference names the issue and the identity of a write that the change adds, removes, or alters. The dry run reads like a real pass and writes nothing ([chapter 6 of the Book](book/6-dispatch.md#the-dry-run)).
- **Architect single/split:** RULES.md requires an explicit single/split declaration, but the receipt contract has no field for it. Architect is Completed with a `plan` artifact. The Architect judgment asks the Decisions API which mode the plan declares (`plan_mode`), records the answer once, and the approval question shows `Mode: single`, `Mode: split`, or `Mode: not declared`. The mode informs the owner and gates nothing, so the owner can approve a plan whose mode is not declared. In a project that configures `dispatch.delivery`, the approval question of a `Mode: single` plan says that YADA starts the Worker, and only the approval of such a question starts it ([Book chapter 12](book/12-delivery.md#activation)). With `dispatch.delivery.splits`, the approval question of a `Mode: split` plan with a valid task manifest names its sub-issues, and only the approval of such a question creates and delivers them ([Book chapter 13](book/13-splits.md#the-approval)). Every other approval, also of a question asked before that wording, of a plan whose mode is not declared, or of a plan approved before Architect results were judged, ends at Approved.

### Judgments

The owner selected these answers on 2026-10-23 (#11). [Chapter 10 of the Book](book/10-judgments.md) describes the implementation: Product and Architect results.

- The Decisions API (`POST https://api.openai.com/v1/decisions`, model `gpt-6-luna`) judges completed Product and Architect results with fixed questions. Only answers with a top probability of 0.9 or more count. A refusal or a missing answer is unknown, never No.
- A model answer is not deterministic, so YADA records each judgment once as an issue comment, identified by the operation and the ruleset version. Later passes use the record and never ask again. YADA acts only on a recorded judgment.
- A judgment informs the owner and never approves anything. The owner still reviews or approves through the existing questions.
- The owner decided on 2026-10-24 (#15) that a legacy-chain judgment names what fails. When a recorded answer is not sure and favorable, a follow-up choice question asks which item of the specification or plan fails, with the artifact's own item IDs and `none` as options. It is a second recorded step of the same judgment: a later pass makes the follow-up call and records it in its own comment, so a pass still makes at most one call, and the owner's question comes one pass later. The question and a retry name the item. The follow-up never changes the judgment's result. Ruleset `yada.judgment.v2` applies it in the legacy chain. Earlier v1 records can still count. Hub mode uses verification questions under v3 for its spec gate and under v4 for its plan gate, and uses no item follow-ups for these gates.
- The owner decided on 2026-10-25 (#21), after a live experiment, that an uncertain Product judgment does not always need the owner. When its follow-up names an item, YADA asks the same Product agent for one automatic revision, with a message generated from the judgment, and judges the revision again. When the follow-up names no item, Architect starts, and its approval question shows the skipped judgment. Problems, mockups, an unavailable judgment, a revision's result that still names an item, and any review question already asked go to the owner as before. Architect judgments are unchanged.
- API failures keep no local back-off state: the next pass tries again, and after 60 minutes, or at once for a request that the API refuses, the owner gets the question with the judgment unavailable.
- The key comes from a file outside the repository that only the Tracker's user can read. It never appears in output, comments, or errors.

### Execution context

Paseo creates an isolated worktree for each run with `worktree: { mode: "branch-off", newBranch, base }`.
`base` is the last commit of the configured base branch at or before the admission time. Every run derives the same commit.
The project configuration supplies the local checkout of the target repository (`config.cwd`) and, for each role, the provider, model, and mode.
The Tracker does not create worktrees itself.

### Human channel

The Tracker asks each logical question once, as an issue comment with a marker and a stable question ID.
When `answerLogin` is set, only that login can answer. Otherwise a comment with the question ID and a valid option can come from any author.
Edited comments and labels do not count.
After a valid answer, the next pass continues.
The Tracker posts its questions as `dispatch.agentLogin`, so `GH_TOKEN` needs write access to the repository's issues, and to the organization's Projects for [board writes](#board-writes). [Chapter 9 of the Book](book/9-questions.md) describes the implemented channel.

### Board writes

The Tracker moves a card to **In work** when it sends a dispatch, and to **Stuck** when it needs human intervention.
The Tracker itself never moves an issue's card into Planned: its moves go to In work and Stuck, and to Done. Only the owner and the admitters move cards into Planned, as the owner's statement of the board writers says. The one exception is the new card of a child that the Tracker created for an approved split: it sets that card's Status to Planned as `dispatch.agentLogin`, so the child is admitted under its parent's approval ([Book chapter 13](book/13-splits.md#admission-of-a-child)).
It moves a card to Done only in a project that configures `dispatch.delivery`, after a merge of the issue's pull request, its closure comment, and GitHub showing the issue closed as completed ([Book chapter 12](book/12-delivery.md#the-close-stage)).

### Stateless requests

The owner selected this answer on 2026-10-23 under the [restart principle](#design-principle-restart-at-any-point).
The Tracker keeps no saved request records. Each run derives every request again from external facts:

- **Admitted scope:** the issue title and text of YADA's admission record. The record is a fact on GitHub, so each run reads it again, and a later edit does not change it.
- **Labels:** the route labels of the same record, the issue's labels at the pass that wrote it. They select the first step. Unknown labels in the record make the request fail.
- **Scope revision:** the SHA-256 digest of that scope, as today.
- **Operation key:** a digest of repository, issue number, role, and scope revision. The same facts always give the same key.
- **Prompts:** the role prompt files in this repository at run time.

Paseo creation receipts and GitHub are the only durable records. The only local files are the locks, which the operating system releases when a process ends, and the timer's logs. The [timer](book/11-timer.md) keeps a failure streak in the records of its log; losing them can delay an incident report but never repeat one.
If Paseo loses its receipt storage while a creation is uncertain, the Tracker cannot detect it. This risk is accepted.
Each created agent carries the Paseo labels `yada.project`, `yada.issue`, and `yada.key`. A complete label listing (`fetch_agent_history_request`, archived agents included) finds earlier agents, including agents on superseded scope or on issues that left the admitted set.
Only running agents and uncertain creations hold the project's capacity (#5). A listed agent runs by the same rule as an exact read: it has an open turn or a pending permission, or its status is `running` or `initializing` and Paseo's `updatedAt` is less than fifteen minutes before the pass time. An agent that has ended no longer holds the capacity, whatever its receipt says. A failed agent read holds it.
Accepted risks, of the same kind as lost receipt storage:
- A creation is invisible when its key can no longer be derived and Paseo has not yet registered its agent. One creation per pass and the project lock keep this window small.
- The listing omits agents whose workspace record is missing, and deleted agents.
The Tracker does not fetch. The base commit comes from the checkout's `origin/<branch>` as last fetched. The [timer](book/11-timer.md) fetches YADA's canonical checkout before each round. The board reader's page limits count as "not admitted", which is the safe direction.

### Re-admission

The owner can edit an issue and delete the head of YADA's admission record. The next pass writes a new record, which admits the issue text at that time.

- An edit without a new record changes nothing, because the admitted scope comes from the record. The same holds for a label change: the first step comes from the labels of the record.
- A move into Planned again admits nothing new: the record and the operation keys stay.
- If the new scope revision equals the earlier one, the operation key is the same and nothing restarts.
- If it differs, the key differs. If the earlier operation has no receipt, it is never sent.
- If an agent runs or ran on the earlier scope, the Tracker lets that run end and does not use its result: its receipt names the earlier scope revision. Then it starts the new operation.
- A pull request of a run on the earlier scope is part of that result. Its body names the earlier admission: `the text of issue #N at its admission of <time>`. It does not count: it starts no Reviewer, it is no subtask pull request, and it is no result of the new run. A `[paseo-worker:blocked]` comment of such a run names the earlier admission in its `Brief:` line, and it is no result of the new run either. While it is open, YADA posts a notice on it and closes it ([chapter 22 of the Book](book/22-flow.md#earlier-scopes)).

The earlier run holds a slot of the project's capacity, and its issue, until it ends: an issue starts no operation while one of its agents runs, at any capacity ([chapter 6 of the Book](book/6-dispatch.md#capacity)).
