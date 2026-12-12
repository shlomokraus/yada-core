# 13. Sub-issues of a plan

In [hub mode](22-flow.md#sub-issues), an approved plan with two or more `ST-n` subtasks becomes native GitHub sub-issues of the issue, the parent. Each subtask is one sub-issue, its child. The subtasks' predecessors in the plan become native blocked-by relations between the children.
The split stage creates the children, one per pass, links each to the parent, puts its card on the board in Planned, and adds its blocked-by relations. Once every child exists with its links, it posts one comment on the parent that lists them. Each child is then an issue of its own on the Worker's [route](22-flow.md#the-route-of-a-sub-issue).
[src/split.ts](../src/split.ts) holds a child's marker, title, and body, finds the children, and holds the split comment and the split stage, which [src/split-runner.ts](../src/split-runner.ts) runs. [test/split.test.ts](../test/split.test.ts) tests them.

## The plan to split

[Hub mode's flow](22-flow.md#sub-issues) runs the split stage for an approved plan with two or more `ST-n` subtasks. Its plan to split has the repository, the parent's number and title, the plan comment's URL and the numeric ID that ends it, `#issuecomment-<ID>`, and `hub: { revision, body }`, the plan's revision and its body as created, and one task per subtask: the ID `ST-n`, the heading's title, as its scope the subtask's text in the plan, no acceptance criteria, and the `ST-k` predecessors of the same plan as its `blocked_by`. The subtask's text, `subtaskText(body, st)` in [src/hub-plan.ts](../src/hub-plan.ts), runs under `## Subtasks` from the `### ST-n` heading to the next heading of level 3 or less, or to the end of the section, without trailing blank lines or the plan's end marker. A heading line in a fenced code block does not count. Its children are these:

- **Identity:** a child is its parent's and its subtask's, for every revision of the plan. A later revision finds the child of each `ST-n` that it keeps, and creates children only for new subtasks.
- **Title:** `<parent title> / ST-n: <heading title>`, from `childTitle`, with the issue's title, cut to 256 characters with `…`. The title is never an identity.
- **Body:** its description, from `hubChildBody(plan, task)`: the marker line `<!-- yada-subtask:v2 {"parent":<n>,"plan":<plan comment ID>,"st":"ST-n"} -->` from `hubSubtaskMarker`, with the JSON keys in this order, then:

```text
<the subtask's text>

Plan: <plan url>, revision <R> of #<parent>.

<the plan's body as created>
```

The marker's `plan` names the plan comment whose description the child holds. The description is never shortened: a body over GitHub's limit fails its write.
An earlier form of the marker names no plan, `<!-- yada-subtask:v2 {"parent":<n>,"st":"ST-n"} -->`. It still reads as its parent and its subtask.
`hubChildOf(body, author, login)` reads either form and gives `{ parent, st }`: the issue's author is `dispatch.agentLogin`, with or without `[bot]`, and its body's first line, without a trailing carriage return, is exactly such a marker. Another author's copy, or an issue with the same title, does not count. `childOf(candidates, plan, task, login)` finds the candidate whose marker names the plan's parent and the task's `ST-n`, the lowest number first, so `linkedChildren(plan, subIssues, login)`, the children among the parent's sub-issues from the [board read](3-current-state.md#reading-the-board), and the stage's listing find a child of an earlier revision. `linkedChildren` gives nothing when the board read does not show every sub-issue of the parent. `childMarker(plan, task)` gives the v2 marker of a new child. For a plan without `hub`, `childMarker` and `childBody` give an earlier form with the marker `yada-subtask:v1`. The flow always gives `hub`. The stage writes one split comment per plan revision. It adds the blocked-by relations of a revision and removes none. The flow [retires, retitles, and describes](22-flow.md#sub-issues) the children of a later revision, and removes each relation between two children of the parent that the newest approved revision does not name. Such a child is an issue of its own on the Worker's [route](22-flow.md#the-route-of-a-sub-issue): its parent posts its first `@worker` on it, with its description as the brief, once it is admitted, its card is in Planned, and each issue that blocks it is closed as completed. A child whose one blocker is a child of the same parent can start earlier, on the head of that blocker's ready pull request, before the blocker merges. It opens its pull request at once on the branch of that pull request, and its own flow moves its branch onto each new head of it. The pull requests of such a stack merge together, the blocker's first, and then the child's pull request gets the base branch ([the stack of a sub-issue](22-flow.md#the-stack-of-a-sub-issue)). Its pull request `ST-n of #<child>` closes it, and its parent closes once every child of the newest approved revision is closed as completed.

## The split stage

`projectSplits({ login, board, items, entries })` and `stepSplits(state, input)` in [src/split.ts](../src/split.ts) are pure and return `{ state, actions }`. The entries are the issues whose [plan needs its sub-issues](22-flow.md#sub-issues), in board order, each with its node ID, its plan, and its children among its sub-issues. `items` are the board read's issues with a card, which give each child's card, its Status, and its blockers. The stage runs after the [close stage](12-delivery.md#the-close-stage) and before the [card moves](8-board.md), under the project lock.

1. **The login.** ReadViewer, once. A token that does not act as `dispatch.agentLogin`, after one trailing `[bot]` is removed, makes every parent Unknown with `GH_TOKEN acts as <login>, not dispatch.agentLogin <agentLogin>.` Then each parent in board order:
2. **The children.** Each task's child among the parent's sub-issues. For a task without one, ListChildren once per pass: `listIssuesCreatedBy` with the token's login, every page of the repository's open and closed issues by that author, with each one's parent. A child found there that is a sub-issue of another issue makes the parent Unknown with `Issue #<c> of task <task_id> is a sub-issue of #<p>, not of #<parent>.` YADA does not move it.
3. **One creation per pass.** The first task in plan order without a child, only when no creation was made, tried, or planned in this pass: ReadRepositoryId once, then CreateChild with its title and body. A creation is sent only on this explicit absence. The new child has no parent, no blockers, and no card.
4. **Each child in plan order**, checked against the board read, the listing, or the creation's answer:
   - not a sub-issue of the parent: AddSubIssue;
   - no card on the board: AddItem;
   - a card without a Status: SetStatus Planned, the [card move](3-current-state.md#reading-the-board) to the Planned option. A board without that option makes the parent Unknown with `The board has no Status option "Planned".` A card with any Status stays as it is;
   - for each task in its `blocked_by` whose child exists: AddBlockedBy, when the child's blockers do not hold that child yet. A child's blockers are known from the board read when it has a card, and they are none for a child that this pass created. A child whose blockers this pass does not know waits for a later pass.
5. **The split comment.** Once every task has a child that is a sub-issue of the parent, with a card with a Status and every blocked-by relation of its task, and nothing was planned: ReadComments of the parent, then AddComment unless a comment asks it. The parent is then Children: every child exists with its links.

| Input | Result |
| --- | --- |
| A read fails: the login, the listing, the repository ID, or the parent's comments | The reader's reason. The listing's and the login's make every parent Unknown, the others their parent. The next parent follows |
| `Written` | The write is `done`. A creation adds its child, and AddItem its card. The next write follows |
| `WriteFailed { reason }` | The write is `failed`. The parent stays Split, and nothing more is written for it in this pass |
| `WritePlanned`, only in a [dry run](6-dispatch.md#the-dry-run) | The write is `planned`. A planned creation or AddItem leaves its child waiting, because what follows needs its answer. Every other planned write counts as made for the next check. No split comment follows a planned write |

An input that does not fit the checkpoint, or that names another parent, throws `The split stage cannot accept <input> at <checkpoint>.`
[src/split-runner.ts](../src/split-runner.ts) performs the reads with `readViewer`, `listIssuesCreatedBy`, `readRepositoryId`, and `readIssueComments`, and the writes with `createIssue`, `addSubIssue`, `addProjectItem`, `moveCard`, `addBlockedBy`, and `addComment`. In a dry run it gives `WritePlanned` instead of each write. Its `runSplits` runs the stage over the parents that the flow gives it.

### The split comment

Its ID is `s-` followed by the first 16 hex digits of the SHA-256 of `["yada.split.v1", repository, parent, plan comment ID]`. `splitComment(comments, login, plan)` finds the earliest comment by `dispatch.agentLogin`, last edited by nobody else, whose first line is the marker `yada-split:v1` with that ID. Its text lists each task with its child and the children of its `blocked_by`:

```text
<!-- yada-split:v1 {"id":"s-…","plan":<plan comment ID>} -->
YADA created the sub-issues of the approved plan <plan comment URL>:

- A: #<child>
- B: #<child>, blocked by A (#<child>)
```

Once it exists, YADA writes no more children, links, cards, or relations for the parent. Each pass reads the native relations as they are.

## GitHub calls

[src/github.ts](../src/github.ts) makes them through GraphQL. Each one fails like the [board read](3-current-state.md#reading-the-board) on an HTTP or GraphQL error. Read-only introspection of GitHub's schema on 2026-10-25 confirmed these names.

- `addSubIssue(connection, parentId, childId)` sends `addSubIssue(input: { issueId, subIssueId })`. It succeeds only when GitHub answers with the same `issue` and `subIssue`, and fails otherwise with `GitHub did not confirm the sub-issue <childId> of <parentId>.`
- `addBlockedBy(connection, issueId, blockingIssueId)` sends `addBlockedBy(input: { issueId, blockingIssueId })`, a native issue dependency. It succeeds only when GitHub answers with the same `issue` and `blockingIssue`, and fails otherwise with `GitHub did not confirm that <blockingIssueId> blocks <issueId>.`
- `removeBlockedBy(connection, issueId, blockingIssueId)` sends `removeBlockedBy(input: { issueId, blockingIssueId })`, for the flow's [Unblock](22-flow.md#sub-issues). It succeeds only when GitHub answers with the same `issue` and `blockingIssue`, and fails otherwise with `GitHub did not confirm that <blockingIssueId> no longer blocks <issueId>.` Read-only introspection on 2026-10-27 confirmed the mutation, its input `{ issueId: ID!, blockingIssueId: ID! }`, and its payload's `issue` and `blockingIssue`.
- `updateIssueBody(connection, id, body)` sends `updateIssue(input: { id, body })`, for the flow's Describe. It succeeds only when GitHub answers with the same issue and that body, and fails otherwise with `GitHub did not confirm the body of issue <id>.` Introspection on 2026-10-27 confirmed `updateIssue` with `id: ID!` and `body: String`.
- `addProjectItem(connection, projectId, contentId)` sends `addProjectV2ItemById(input: { projectId, contentId })` and returns the card's node ID, or fails with `GitHub did not confirm the card of <contentId> on <projectId>.`
- `createIssue`, `readRepositoryId`, and `listIssuesCreatedBy` are those of the [incident issue](11-timer.md#the-incident-issue). The board read gives each issue's sub-issues and blockers ([reading the board](3-current-state.md#reading-the-board)).

The writes need write access to the repository's issues and to the organization's Projects, as the comments and card moves do. The [dry run's](6-dispatch.md#the-dry-run) GitHub guard sends the reads, which are queries, and blocks every write, which is a mutation.
YADA's board runs GitHub's "Auto-add sub-issues to project" workflow, which can add a child's card, without a Status, after its sub-issue link. The next board read shows that card, and the stage only sets its Status.

## Output

The flow reports the stage's result for a parent in its `flow` field ([output](22-flow.md#output)): `{ write: "children", id, result, reason, writes }`. `id` is the split comment's ID. `result` is `failed` when the parent is Unknown or a write failed, `planned` when a write was planned, and `done` otherwise. `reason` is the reason of the parent or of the failed write. `writes` lists the stage's writes in this pass, each `{ write, task, child, blockedBy, itemId, url, result, reason }` with `write` one of `child`, `link`, `item`, `status`, `dependency`, or `comment`, and `result` `done`, `exists` (the split comment), `failed`, or `planned`. It is omitted when the pass wrote nothing.

In a [dry run](6-dispatch.md#the-dry-run), planned writes become effects: `child` with the `task` and the plan comment's ID as `plan`, `child-link`, `child-item`, `child-status` with `itemId`, and `child-dependency` with `blockedBy`, each with the `task` and the `child`, and `split-comment` with `splitId`, after the closes and before the card moves.

## Restart

Nothing about a split is saved. Each pass reads the parent's sub-issues and each child's card and blockers in the board read, lists the issues that the login created when a task has no linked child, and reads the parent's comments before the split comment.

- A creation whose answer is lost: the next pass finds the child by its author and marker in the listing, and creates no second one.
- A sub-issue link, a card, its Status, or a blocked-by relation whose answer is lost: the next pass reads it in the board read or the listing and does not write it again.
- A split comment whose answer is lost: the next pass finds it before its post, and the parent is Children.
- A pass that stops at any point: the next pass reads everything again and makes only what is missing, one creation per pass.
