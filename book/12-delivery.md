# 12. The Book check and the close stage

This chapter holds two parts that the [flow](22-flow.md) of hub mode and the tests use: the Book check of the Book against the code, and the close stage with the GitHub calls that close an issue or a pull request and merge a pull request.
The flow decides when it merges and closes ([the merge rule](22-flow.md#the-merge-rule), [the closes](22-flow.md#the-close)). This chapter gives the stage and the calls that carry out these writes.
[src/book-check.ts](../src/book-check.ts) holds the Book check, and [src/book-check-cli.ts](../src/book-check-cli.ts) its command. [src/close.ts](../src/close.ts) is the close stage, and [src/close-runner.ts](../src/close-runner.ts) runs it. [test/book-check.test.ts](../test/book-check.test.ts), [test/book.test.ts](../test/book.test.ts), and [test/close.test.ts](../test/close.test.ts) test them.

## The Book check

The Book reflects the code at a head R, against a base commit B, when three checks pass. [src/book-check.ts](../src/book-check.ts) holds them as pure functions of the tree at R: its tracked paths and the text of its Markdown files.

| Check | Rule | Problems |
| --- | --- | --- |
| `book-coverage` (BK-1) | Every path that changes from B to R outside `book/`, as `git diff --name-only --no-renames` lists them, has a row in the [impact list](#the-impact-list), and every row holds | `<path> changed and is not in the impact list.`, `The impact row of <path> (<disposition>) names no existing Book section.`, `The impact row of <path> (no Book impact) gives no reason.`, `The impact row of <path> has the disposition <d>, not updated, already current, or no Book impact.`, `The impact list has no table with the header \| Path \| Disposition \| Book section or reason \|.`, `No impact list was given.` |
| `book-code-links` (BK-2) | Every tracked file under `src/`, `test/`, `projects/`, and `prompts/`, and `package.json`, is the target of a link in a Markdown file under `book/`, with or without an anchor | `<path> is not linked from the Book.` |
| `book-links` (BK-3) | Every relative link in a Markdown file under `book/` resolves from its directory to a tracked file, or to a directory with one, and its anchor, into a Markdown file, to one of its headings | `<chapter> links to <target>: <path> does not exist.`, `<chapter> links to <target>: <path> has no heading #<anchor>.`, `<chapter> links to <target>: it leaves the repository.` |

A link is an inline link or image, `[text](target)`, or a link definition, `[label]: target`, outside code spans and fenced code blocks. A target with a scheme, such as `https:` or `mailto:`, or that starts with `//`, is external and not checked. An anchor into a file that is not Markdown, such as a line anchor, is not checked either.
A heading's anchor is GitHub's: the heading's text, with the content of code spans and the text of links, in lowercase, without any character other than letters, digits, `_`, `-`, and spaces, and with each space as a hyphen. A repeated anchor gets `-1`, `-2`, and so on.

### The impact list

The impact list is a Markdown table with the header `| Path | Disposition | Book section or reason |`, and one row for each path that changes outside `book/`. The first such table counts, up to its first line that is not a row. A path or a disposition may stand in backticks.

| Disposition | Third cell |
| --- | --- |
| `updated` | A link to the Book section that the change updates, written from the repository's root, such as `[The Book check](book/12-delivery.md#the-book-check)` |
| `already current` | A link, in the same form, to the Book section that already states it |
| `no Book impact` | The reason |

A link names an existing Book section when its path is a tracked Markdown file under `book/` at R and its anchor, if any, one of its headings.
YADA's Documenter prompt shows this format with an example, apart from the impact table of its pull request ([chapter 17](17-role-prompts.md#project-values-and-blocks)).

### The command

`npm run book:check -- <base commit> <impact list file>`, [src/book-check-cli.ts](../src/book-check-cli.ts), runs the three checks on the commit at HEAD of the current directory's repository, against the base commit. It reads the tracked paths and the Markdown files at HEAD, not the working tree, the changed paths from `git diff`, and the impact list from the file. It prints one line per check, `<check>: passed` or `<check>: failed`, each failed check followed by its problems as lines `- <problem>`, and exits with status 0 only when all three pass:

```text
book-coverage: failed
- src/close.ts changed and is not in the impact list.
book-code-links: passed
book-links: passed
```

An impact list file that cannot be read fails `book-coverage` with `Cannot read the impact list <file>.` Another number of arguments prints `Usage: npm run book:check -- <base commit> <impact list file>` on stderr, and a failed git read `Cannot read the change from <base> to HEAD: <git's first error line>`, both with status 1.

### In every test run

[test/book.test.ts](../test/book.test.ts) runs `book-code-links` and `book-links` on this repository in every `npm test`, over the working tree: every file that git tracks or would add. It also checks that no Book page names a branch with the `codex` prefix. It checks that the example impact list of YADA's Documenter prompt passes `book-coverage` against the Book. A change that adds a source file without a link from the Book, or a link that does not resolve, fails `npm test`.
[test/book-check.test.ts](../test/book-check.test.ts) tests the checks on small trees and the command in a temporary repository.

## The close stage

`projectCloses({ issues })` and `stepCloses(state, input)` in [src/close.ts](../src/close.ts) are pure and return `{ state, actions }`. Its issues are the issues that the flow closes, each with its number, its node ID, and for a [retired sub-issue](22-flow.md#sub-issues) the reason NOT_PLANNED. The stage takes them in the given order, one at a time.

| From | Input | Next | Action |
| --- | --- | --- | --- |
| Start | No issue | Done | None |
| Start | Issues | Check | ReadIssueState for the first issue |
| Check | `IssueStateRead`, OPEN | Close | CloseIssue with the issue's node ID, and the reason NOT_PLANNED when the issue has it |
| Check | `IssueStateRead`, CLOSED with the issue's reason: COMPLETED, or NOT_PLANNED for a retired sub-issue | `exists`. The next issue, or Done | ReadIssueState for the next issue |
| Check | `IssueStateRead`, CLOSED with another reason | `skipped`: `The issue was closed with state reason <reason> during the pass.` | ReadIssueState for the next issue |
| Check | `IssueStateReadFailed { reason }` | `failed` | ReadIssueState for the next issue |
| Close | `IssueClosed` | `closed` | ReadIssueState for the next issue |
| Close | `IssueCloseFailed { reason }` | `failed` | ReadIssueState for the next issue |
| Close | `ClosePlanned`, only in a [dry run](6-dispatch.md#the-dry-run) | `planned` | ReadIssueState for the next issue |

An input that does not fit the checkpoint, or that names another issue, throws `The close stage cannot accept <input> at <checkpoint>.`
[src/close-runner.ts](../src/close-runner.ts) performs ReadIssueState with `readIssueState`, and CloseIssue with `closeIssueAsCompleted`, or with `closeIssueAsNotPlanned` for the reason NOT_PLANNED. Its `runCloses` runs the stage over the issues that the flow gives it ([the closes](22-flow.md#the-close)). In a dry run it gives `ClosePlanned` instead of performing CloseIssue.

| `close.result` | Meaning |
| --- | --- |
| `closed` | GitHub confirmed the close |
| `exists` | GitHub already shows the issue closed with that reason |
| `skipped` | Someone closed it with another reason during the pass. `reason` says which |
| `failed` | The read or the close failed, or its outcome is unknown. `reason` is the failure's reason |
| `planned` | Only in a dry run. The dry run lists it as a `close` effect instead |

## GitHub calls

[src/github.ts](../src/github.ts) makes these calls through GraphQL. Each one fails like the [board read](3-current-state.md#reading-the-board) on an HTTP or GraphQL error.

- `readIssueState(connection, repository, number)` returns `{ id, state, stateReason }`: OPEN or CLOSED, and GitHub's reason, such as COMPLETED or NOT_PLANNED, or null. A malformed answer fails with `Cannot read the state of issue <owner/repo>#<n>.`
- `closeIssueAsCompleted(connection, issueId)` sends `closeIssue(input: { issueId, stateReason: COMPLETED })`. It succeeds only when GitHub answers with the same issue, closed as completed, and fails otherwise with `GitHub did not confirm the close of issue <issueId> as completed.`
- `closeIssueAsNotPlanned(connection, issueId)` closes the issue with the state reason NOT_PLANNED in the same way, and fails otherwise with `GitHub did not confirm the close of issue <issueId> as not planned.`
- `closePullRequest(connection, pullRequestId)` sends `closePullRequest(input: { pullRequestId })`, for a pull request of an [earlier scope](22-flow.md#earlier-scopes). It succeeds only when GitHub answers with the same pull request, CLOSED, and fails otherwise with `GitHub did not confirm the close of pull request <id>.`
- `mergePullRequest(connection, { pullRequestId, expectedHeadOid, method })` sends `mergePullRequest(input: { pullRequestId, expectedHeadOid, mergeMethod })`, so GitHub merges only at that head. `mergeMethod` is SQUASH when `method` is SQUASH, and MERGE, a merge commit, otherwise. It never throws. It gives `merged` when GitHub answers with the same pull request, MERGED; `refused` with the message of GitHub's first error when GitHub answers with an error; and `unknown` with the reason otherwise: `GitHub returned HTTP <status>.`, the network error, or `GitHub did not confirm the merge of pull request <id>.`

The close needs write access to the repository's issues, as the [comments](9-questions.md#permissions) do, and the merge write access to its contents and pull requests. The close of a pull request needs write access to its pull requests.
The [dry run's](6-dispatch.md#the-dry-run) GitHub guard sends the state read, which is a query, and blocks the closes and the merge, which are mutations.

## Restart

Nothing about a close is saved. Each pass gives the stage its issues again from the flow, and the stage reads each issue's state right before its close.

- A close whose answer was lost: the next pass reads the issue closed and does not close it again.
- A merge whose answer was lost is `unknown`: the flow reports a failed write with the reason. The next pass reads the issue's pull requests again ([the pass](22-flow.md#the-pass)).

The [Book checks](../test/book-check.test.ts) include a fixture for links inside an independently installed project Book.

For BK-2 and BK-3, Markdown files under `projects/<name>/book/` are chapters too. A pack chapter supplies coverage only for files in its own pack. Link each chapter except the entry page `book/README.md` of the pack. BK-3 still checks every relative link, including links to the core. For BK-1, a change outside the root `book/` still needs an impact row.

[Working tree input](../test/book-tree.ts) supplies tracked and new files to the Book checks.
