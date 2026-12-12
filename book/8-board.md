# 8. Board projection

A `--dispatch` pass of [hub mode](21-hub-mode.md) shows each admitted issue's position on the board. The [flow](22-flow.md#the-board) gives each card its column: **In work**, **AI review**, **Stuck** (or **Blocked** on a board without Stuck), **Waiting for domain review**, or **Done** once the issue is closed as completed. The board stage moves the card. It then [archives the card in Done](#the-archive-of-a-done-card) of a closed issue that YADA needs no more.
The column is a projection only: the Tracker never reads it back as evidence of a position. It reads the Status for these decisions:

- The admission of an issue, the "from" value of a move, and the fresh check.
- The cards in Done that the audit and the archive stages use (`src/startup.ts`, `src/board.ts`).
- In hub mode, the hold of a top-level card in Planned (`heldIssue` in `src/hub.ts`, [chapter 21](21-hub-mode.md#the-pass)).
- In hub mode, the [start gate](22-flow.md#the-start-gate) of a subtask, which waits while the card of its sub-issue is not in Planned (`src/flow.ts`).
- In hub mode, the move of a closed sub-issue to Done when its card is not in Done (`src/flow.ts`).
- In hub mode, the move of a child card without a Status to Planned by the split stage (`src/split.ts`).

A default run moves no card.

## Columns

Each position is `{ issue, column, itemId, status }` (`CardPosition` in [src/board.ts](../src/board.ts)): the column that the flow gives the issue's card in this pass, and the card as the board read saw it. The flow's rules for each column are in [chapter 22](22-flow.md#the-board).

No position maps to Planned. The projection never moves a card into Planned, which would admit it. Only the [split stage](13-splits.md#the-split-stage) sets the Status Planned, on the new card of a child that YADA created. A card goes to Done only after GitHub shows its issue closed as completed. A card in Done is no longer admitted, so the Tracker's work on the issue ends there.
A move is due only when the column differs from the Status that the board read saw. A card already in its column is not touched.
Admitted cards in Planned, In work, AI review, Stuck, Blocked, and Waiting for domain review are all [tracked](3-current-state.md#first-step) in the same way. The Tracker's moves do not change the admission, whose time is that of the issue's [admission record](22-flow.md#the-admission-record).
A board without **AI review** uses In work for it, and a board without **Waiting for domain review** uses Stuck for it (`projectColumns` in [src/board.ts](../src/board.ts)). An existing board that has **Blocked** but not **Stuck** uses Blocked for each Stuck projection. If both options exist, Stuck wins. A card already in Blocked remains admitted, and moves back to In work when work resumes. If neither option exists, the due move fails.

## Transitions

`projectColumns({ board, positions })` and `stepColumns(state, input)` in [src/board.ts](../src/board.ts) are pure and return `{ state, actions }`.
`board` is the board metadata from the board read. Each position has the issue's column and its card from the board read: `itemId` and `status`.
The state keeps the due moves not yet finished, in board order, and one result per finished move.

| From | Input | Next checkpoint | Action |
| --- | --- | --- | --- |
| Start | No due move | Done | None |
| Start | A due move to a column that the board has no Status option for | That move fails at once. The next due move, or Done | ReadCard for the next due move |
| Start | Due moves | Check | ReadCard for the first due move |
| Check | `CardRead { card }`, card unchanged | Move | MoveCard with the board's node ID, the card's item ID, the Status field ID, and the target option's ID |
| Check | `CardRead { card }`, card changed or gone | The move is skipped. Check for the next due move, or Done | ReadCard for the next due move |
| Check | `CardReadFailed { reason }` | The move fails. Check for the next due move, or Done | ReadCard for the next due move |
| Move | `CardMoved` | The move is done. Check for the next due move, or Done | ReadCard for the next due move |
| Move | `CardMoveFailed { reason }` | The move fails. Check for the next due move, or Done | ReadCard for the next due move |
| Move | `MovePlanned`, only in a [dry run](6-dispatch.md#the-dry-run) | The move is planned. Check for the next due move, or Done | ReadCard for the next due move |

An input that does not fit the checkpoint, or that names another issue, throws `Board projection cannot accept <input> at <checkpoint>.`

**Fresh check.** Right before each move, the command reads the card again with [`readCard`](3-current-state.md#reading-the-board). The card is unchanged when it is still on the board with the same item ID and the same Status as in the board read. Neither read selects status events, so a board read and a card read give the same card.
Otherwise the move is skipped: an owner's move during the pass, or a replaced card, wins over the projection.
Cards are checked and moved one at a time, so each fresh read comes right before its move. GitHub has no conditional update, so a short window between the read and the move remains.

## The command

The [flow](22-flow.md#the-pass) runs the projection after its posts, its closes, and the split stage, under the project lock, also in a [dry run](6-dispatch.md#the-dry-run). The runner gives `MovePlanned` instead of performing MoveCard, after the same fresh read.
[src/board-runner.ts](../src/board-runner.ts) performs ReadCard with `readCard` and MoveCard with [`moveCard`](3-current-state.md#reading-the-board), with the command's GitHub connection. Its `runColumns` runs the transitions over the positions that the flow gives it.

Each issue with a due move gets a `board` field:

```text
"board": { "from": "Planned", "to": "In work", "result": "moved" }
```

| `result` | Meaning | `reason` |
| --- | --- | --- |
| `moved` | GitHub confirmed the move | None |
| `skipped` | The card changed during the pass | `The card changed during the pass.` |
| `failed` | The move was not made, or its outcome is unknown | `The board has no Status option "<column>".`, the card read's reason, or the move's reason |
| `planned` | Only in a dry run: the move is due and the card is unchanged. The dry run lists it as a `move` effect instead of this field | None |

A `failed` result makes the command [exit with status 1](6-dispatch.md#the-command). A `skipped` result does not change the exit status.

## The cards of a pass

Each `--dispatch` pass of hub mode, Ready or Idle, prints the column of every card of its board read in the top-level field `cards`, in board order (`reportCards` in [src/board.ts](../src/board.ts), called by [src/cli.ts](../src/cli.ts)). The owner asked for it on 2026-12-02: the log shows the board's state as YADA knows it, so a reader of the log needs no board read of its own.

```text
"cards": [
  { "issue": 5701, "column": "Waiting for domain review" },
  { "issue": 5749, "column": "In work" }
]
```

A card whose move GitHub confirmed in this pass (`result` `moved`) has the move's target column. Every other card has the Status that the board read saw, also when its move failed, was skipped, or is only planned in a dry run, and `null` when the card has no Status. A pass of a board read without a card prints no `cards`. The card archive stage runs after this list, so a card that it archives is still listed in its pass.

## Restart

Nothing about a move is saved. Each `--dispatch` pass derives every column again and compares it with the board.
A repeated pass over the same facts moves nothing, because each card is already in its column.
A failed move, or a move whose answer was lost, is due again in the next pass, which checks the card again first.
The Tracker moves a card only when its column changes.

## The archive of a done card

In [hub mode](21-hub-mode.md), YADA archives the card of a closed issue in Done when YADA needs the card no more. The card leaves the board, and stays in the project's archived items. YADA never removes a card from the project: an archived card can come back.
`startCardArchive(facts)` and `stepCardArchive(state, input)` in [src/board.ts](../src/board.ts) are pure and return `{ state, actions }`. [src/board-runner.ts](../src/board-runner.ts) performs the actions with its own Paseo session.

**Conditions.** A card is due when all of these conditions are true:

1. Its Status is Done, and GitHub shows its issue `CLOSED`, with any state reason.
2. The audit of its issue does not wait. `auditWaits` in [src/audit.ts](../src/audit.ts) gives the [audit candidates](23-auditor.md#candidates) that wait. It removes the issues that the audit stage found with the audit comment (`yada-audit:v1`) or without YADA's closure comment (`yada-closure:v1`). A sub-issue is no candidate. An issue not closed as completed, and an issue closed more than 7 days before the pass, are no candidates either. Their audit does not wait. Without the Auditor role or `dispatch.audit`, no audit waits.
3. Its issue has no parent, or the board read has no card of its parent. A sub-issue's card waits for its parent's card: the parent's audit takes the close time of a sub-issue from the sub-issue's card.
4. Paseo's listing of the project's agents, with the label `yada.project` and archived agents included, has no unarchived agent with `yada.issue` = N. An Auditor counts.
5. Paseo's active workspaces include neither the issue's workspace nor its audit workspace.
6. Paseo's active workspaces include no Paseo-owned worktree of `dispatch.checkout` that a listed agent of the issue belongs to.
7. With [`dispatch.doneCardHours`](3-current-state.md#configuration), its issue closed at least that many hours before the pass. A card without a close time waits.

Without a card that passes conditions 1 to 3, the stage contacts no Paseo. The due cards are in board order. A pass archives at most `cardArchiveLimit`, 10, and the others wait for a later pass.

**Transitions.**

| From | Input | Next checkpoint | Action |
| --- | --- | --- | --- |
| Start | No card passes conditions 1 to 3 | Done | None |
| Start | Cards pass conditions 1 to 3 | List | ListProjectAgents with the label `yada.project`, and ListWorkspaces |
| List | Both listings | Check for the first due card, or Done | ReadCard for the first due card |
| List | A failed listing | Done, without results, with the reason `Cannot archive done cards: <reason>` | None |
| Check | `CardRead { card }`: the same item ID, in Done, its issue `CLOSED` | Archive | ArchiveCard with the board's project ID and the card's item ID |
| Check | `CardRead { card }`: another card, another Status, an open issue, or no card | The card is skipped. Check for the next due card, or Done | ReadCard for the next due card |
| Check | `CardReadFailed { reason }` | The card fails. Check for the next due card, or Done | ReadCard for the next due card |
| Archive | `CardArchived` | The card is archived. Check for the next due card, or Done | ReadCard for the next due card |
| Archive | `CardArchiveFailed { reason }` | The card fails. Check for the next due card, or Done | ReadCard for the next due card |
| Archive | `ArchivePlanned`, only in a [dry run](6-dispatch.md#the-dry-run) | The card is planned. Check for the next due card, or Done | ReadCard for the next due card |

An input that does not fit the checkpoint, or that names another issue, throws `Card archive cannot accept <input> at <checkpoint>.`
ReadCard uses [`readCard`](3-current-state.md#reading-the-board). ArchiveCard uses `archiveCard` in [src/github.ts](../src/github.ts), which sends `archiveProjectV2Item(input: { projectId, itemId })`. An answer without the same `item.id` throws `GitHub did not archive card <itemId> on <projectId>.`

**The command.** Each `--dispatch` pass of hub mode, Ready or Idle, runs the stage after the [archive stage](14-archive.md). The Ready pass runs it only when the archive stage ran. The stage lists Paseo again after the archive stage. Thus a due card leaves the board in the pass that archives the last agent and workspace of its issue. When the stage has a result or a reason, the printed state gets the top-level field `cardArchive`:

```json
{ "cardArchive": { "results": [{ "issue": 5, "itemId": "PVTI_5", "result": "archived" }] } }
```

| `result` | Meaning | `reason` |
| --- | --- | --- |
| `archived` | GitHub archived the card | None |
| `skipped` | The card changed during the pass | `The card changed during the pass.` |
| `failed` | The card read or the archive failed, or its outcome is unknown | The read's or the archive's reason |
| `planned` | Only in a dry run. The dry run lists it as a `card-archive` effect `{ kind, issue, itemId }`, after the `archive` effects, instead of this result | None |

A `failed` result makes the pass [exit with status 1](6-dispatch.md#the-command), also when Idle. A `reason`, a failed Paseo listing, does not change the exit status.

**Restart.** The stage saves nothing. Each pass reads the board, the audit facts, and Paseo again. An archived card is no card for the board read and for `readCard`, so a repeated pass archives nothing again. An archive whose answer was lost fails its pass. The next pass does not see the card, and writes nothing.
A reopened issue with an archived card is not admitted. A person restores the card from the project's archived items and moves it to Planned.

## Permissions

`GH_TOKEN` needs write access to the organization's Projects for the move and for the archive of a card. It also needs write access to the repository's issues for the [comments](9-questions.md#permissions). Without it, every due move ends `failed` with GitHub's message and the pass [exits with status 1](6-dispatch.md#the-command).
