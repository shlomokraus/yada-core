# 9. Questions and answers

When an issue's step in the [flow](22-flow.md#questions) needs the owner, YADA asks one question and mentions the owner in it. The owner, or anyone when the project sets no `answerLogin`, answers it with one comment, and the next `--dispatch` pass continues.
[src/questions.ts](../src/questions.ts) holds the pure rules: the identities, the comment wording, and the recognition of the comment that asks and of the answer. The [flow](22-flow.md) decides when a question is due, and [src/comments.ts](../src/comments.ts) decides which comments to post. [test/questions.test.ts](../test/questions.test.ts) and [test/comments.test.ts](../test/comments.test.ts) test them.
A question has an answer only after a comment asks it.

## Kinds

| Kind | The flow asks it for | Answers |
| --- | --- | --- |
| `review` | A Product specification that the [spec gate](22-flow.md#the-spec-gate) gives to the owner | `approve`, `retry` |
| `approval` | An Architect plan that the [plan gate](22-flow.md#the-plan-gate) gives to the owner | `approve`, `retry` |
| `failed` | A run or a write that needs the owner, such as a run without its output ([questions](22-flow.md#questions)) | `retry` |
| `rounds` | A pull request whose [project gate](22-flow.md#gates) reached its round cap | `retry` |

[src/questions.ts](../src/questions.ts) also defines the kinds `blocked`, `merge`, and `release`, with their wording. The flow asks none of them.
The `failed` question of a flow Worker run that ended without an open or merged pull request also offers `done` ([Worker runs](22-flow.md#worker-runs)). No kind offers `done` by itself, so `done` is not a valid answer to any other question.

## Identities and markers

- **Question ID:** `q-` followed by the first 16 hex digits of the SHA-256 digest of the JSON array `["yada.question.v1", operation key, kind]`. One operation has at most one question of each kind. The operation key of a flow question is the key of the run or of the step that asks it.
- **Closure IDs:** `c-` followed by the first 16 hex digits of the SHA-256 digest of `["yada.closure.v1.split", repository, issue, plan comment ID]` for the closure comment of a plan (`splitClosureId`), of `["yada.closure.v1.brief", repository, issue, tag]` for the closure comment of a [delivery without a plan](22-flow.md#delivery-without-a-plan) (`briefClosureId`), and of `["yada.closure.v1.closed", repository, issue]` for the closure comment of the [closed route](22-flow.md#the-closed-route) (`closedClosureId`).
- **Blocker notice ID:** `blockerNoticeId`, `n-` followed by the first 16 hex digits of the SHA-256 digest of `["yada.notice.v1.blocker", repository, issue number, blocker number]`. For a blocker of another repository the last item is the string `<owner>/<name>#<number>`. One issue has at most one notice per blocker ([the start gate](22-flow.md#the-start-gate)).
- **Earlier-scope notice ID:** `earlierScopeNoticeId`, `n-` followed by the first 16 hex digits of the SHA-256 digest of `["yada.notice.v1.earlier-scope", repository, issue number, pull request number]`. One issue has at most one notice per pull request of an [earlier scope](22-flow.md#earlier-scopes). YADA posts it on the pull request.
- **Decision note ID:** `decisionNoteId`, `n-` followed by the first 16 hex digits of the SHA-256 digest of `["yada.notice.v1.decision", repository, issue number, comment URL]`. One issue has at most one note per comment that names a question without the decision marker ([unmarked decisions](22-flow.md#unmarked-decisions)). Its marker has `"comment":"<comment url>"`.
- **Kept notice ID:** `keptNoticeId`, `n-` followed by the first 16 hex digits of the SHA-256 digest of `["yada.notice.v1.kept", repository, issue number, kept branch]`. One issue has at most one notice per [kept branch](21-hub-mode.md#kept-work). Its marker has `"branch":"<kept branch>"`.
- **Refused-push notice ID:** `keptPushNoticeId`, `n-` followed by the first 16 hex digits of the SHA-256 digest of `["yada.notice.v1.kept-push", repository, issue number, kept branch]`. One issue has at most one notice per kept branch that GitHub refused to push ([a refused push](21-hub-mode.md#a-refused-push)). Its marker has `"branch":"<kept branch>"`.
- **Dispatch record ID:** `dispatchRecordId`, `d-` followed by the first 16 hex digits of the SHA-256 digest of `["yada.dispatch.v1", repository, issue number, gate name, pull request number, head, attempt]`. One issue has at most one record per attempt of a [gate's dispatch](22-flow.md#the-dispatch-of-a-gate).
- **Hook run record ID:** `hookRunId`, `h-` followed by the first 16 hex digits of the SHA-256 digest of `["yada.hook.v1", hook name, event, repository, issue number, pull request number, head]`. One issue has at most one run record per [hook](22-flow.md#hooks), pull request, and head.
- **Other notice IDs:** `retiredNoticeId` of a [retired sub-issue](22-flow.md#sub-issues), `mergeReadyNoticeId` of a [human merge](22-flow.md#the-human-merge), and `stackReadyNoticeId` of a [stack](22-flow.md#the-stack-of-a-sub-issue) follow the same form, with the tags `yada.notice.v1.retired`, `yada.notice.v1.merge-ready`, and `yada.notice.v1.stack-ready`.

The first line of a question comment is exactly `<!-- yada-question:v1 {"id":"q-…","operation_id":"…","kind":"…"} -->`. A flow question has no `scope_revision` in its marker.
The first line of a notice comment is a `yada-notice:v1` marker with its `id`, and a closure comment has the marker `yada-closure:v1`. A blocker notice has `"blocker":<number>`, and for a blocker of another repository also `"repository":"<owner>/<name>"`. Its text after the marker line is `blockerNoticeBody`, where `#<b>` is `<owner>/<name>#<number>` for a blocker of another repository:

```text
@<owner> Issue #<b> blocks this issue, and it was closed with state reason <reason>. YADA does not start this issue while #<b> blocks it.
To start without #<b>, remove the blocked-by relation. To deliver #<b> first, reopen it. To stop, move this issue's card to Done.
```

The first line of a dispatch record is a `yada-dispatch:v1` marker with its `id`, `gate`, `workflow`, `pr`, `head`, and `attempt`. `dispatchRecordBody` writes its text after the marker line: `YADA dispatches the workflow <file> of the gate <name> for PR <url> at head <H> (attempt <n>).`
The first line of a hook's run record is a `yada-hook:v1` marker with its `id` ([hooks](22-flow.md#hooks)). The marker also has `hook`, the hook's name, `on`, the event, `pr`, the pull request URL, and `head`.
A flow command comment carries its marker `<!-- yada-command:v1 {"key":"…"} -->` as its last line instead, because its first line is the command ([commands](22-flow.md#commands)).

## Wording

`questionBody(facts)` renders a question. After the marker line:

```text
@<owner> YADA needs your decision on this issue.

Question <question-id>: <statement>

<judgment block, for a review or approval question that shows a judgment>

Reply with a new comment whose first line is one of these:

- `yada <question-id> approve`: <effect of approve>
- `yada <question-id> retry`: <effect of retry>
- `yada <question-id> done`: close this issue as completed without a pull request, because no change is necessary.

Do not edit your reply. YADA ignores edited comments.
To change the issue's scope instead, edit the issue and delete the head of YADA's admission record. The next pass admits the issue again with its text at that time.
```

The approve line appears for the kinds that offer `approve`, with the flow's own effect ([questions](22-flow.md#questions)). The retry line appears for the kinds that offer `retry`. Its effect is `run <Role> again. Lines after the first line go to the new run.`, or the flow's own retry effect, `retryEffect`, such as the empty commit of a [queued check](22-flow.md#a-queued-check). The done line follows the retry line. It appears only on the `failed` question of a flow Worker run that ended without an open or merged pull request.
The statement of a `failed` or `rounds` question is the flow's reason. A judgment block and its blank line appear only when a `review` or `approval` question shows a judgment that did not pass, or that is unavailable ([judgments](10-judgments.md#recorded-judgments)).

## The comment that asks

`askingComment(comments, login, type, id)` returns the earliest comment that asks the question or notice `id`, or `null`. A comment asks it when:

- its author is `login`, the configured [`dispatch.agentLogin`](3-current-state.md#configuration);
- nobody, or `login`, edited it last;
- its first line, without a trailing carriage return, is a marker of that type whose JSON `id` equals `id`.

For a command, `askingComment(comments, login, "command", key)` returns the earliest such comment whose last line, after trailing whitespace, is the command marker of that key. `commandMarker(key)` gives the marker, and `commandKey(body)` the key of a comment's last line, or `null`.

## Answers

`findAnswer(comments, { id, kind, asked, offered }, answerLogin)` returns the first valid answer to question `id` in GitHub's order, or `null`. A comment is a valid answer when all of these are true:

- its author is `answerLogin` when the project configures it. Without `answerLogin`, any author can answer.
- `lastEditedAt` is `null`: nobody edited it;
- GitHub created it strictly later than `asked`, the comment that asked the question;
- its first line, without surrounding whitespace, equals exactly `yada <id> approve`, `yada <id> retry`, or `yada <id> done`, with single spaces and in lowercase;
- the word is one that the question offers: the words in `offered` when the caller gives them, else the words of the question's kind.

The flow gives `offered` as `retry` and `done` for the question of a Worker run that ended without a pull request. The answer `done` is then valid also on such a question that YADA asked before its text named `done`, because its ID did not change. The answer `done` closes the issue that the question is on as completed, and the [closed route](22-flow.md#the-closed-route) follows.

The answer's notes are the comment body after its first line, without surrounding whitespace, or an empty string.
Later answers to the same question are ignored. Every other comment changes nothing. YADA does not reply to invalid answers.

## Posting

Only a `--dispatch` pass of a hub project posts comments. The [flow](22-flow.md#the-pass) posts its commands, questions, notices, closure comments, judgment comments, P2 triage comments, and the comments of its admission records through one stage, under the project lock, after its other writes and before the closes and the card moves. `runPosts` in [src/comment-runner.ts](../src/comment-runner.ts) runs the stage.

`projectComments({ login, posts })` and `stepComments(state, input)` in [src/comments.ts](../src/comments.ts) are pure and return `{ state, actions }`.
`login` is `dispatch.agentLogin`. Each post has the issue, the node ID of the issue or pull request that it goes on, its field, its ID and body, and the URL of the comment that asks it in the comments that the flow read, or `null`. A post on a pull request or on a sub-issue also names that thread.

| From | Input | Next | Action |
| --- | --- | --- | --- |
| Start | A post whose asking comment the flow found | `exists`, with that comment's URL | None |
| Start | Due posts | Check | ReadIssueComments for the first due post |
| Check | `IssueCommentsRead`, a comment asks the post | `exists`, with its URL. Check for the next due post, or Done | ReadIssueComments for the next due post |
| Check | `IssueCommentsRead`, no comment asks it, the login not yet checked | Identify | ReadViewer |
| Check | `IssueCommentsRead`, no comment asks it, the token acts as `login` | Post | AddComment with the subject's node ID and the body |
| Check | `IssueCommentsRead`, no comment asks it, the token does not act as `login` | `failed` with the identity reason | ReadIssueComments for the next due post |
| Check | `IssueCommentsReadFailed { reason }` | `failed`. Nothing is posted | ReadIssueComments for the next due post |
| Identify | `ViewerRead { login }`, the same login after one trailing `[bot]` is removed | Post | AddComment |
| Identify | `ViewerRead`, another login | `failed`: `GH_TOKEN acts as <login>, not dispatch.agentLogin <agentLogin>.` The pass posts nothing more | ReadIssueComments for the next due post |
| Identify | `ViewerReadFailed { reason }` | `failed` with the reason. The pass posts nothing more | ReadIssueComments for the next due post |
| Post | `CommentAdded { url }` | `posted` | ReadIssueComments for the next due post |
| Post | `CommentAddFailed { reason }` | `failed` with the reason | ReadIssueComments for the next due post |
| Post | `CommentPlanned`, only in a [dry run](6-dispatch.md#the-dry-run) | `planned` | ReadIssueComments for the next due post |

An input that does not fit the checkpoint, or that names another issue, throws `Comment posting cannot accept <input> at <checkpoint>.`
Each due post reads the comments of its issue or pull request again right before it is posted. That latest complete read decides. A comment of an admission record counts as asked by its ID (`admissionPosted` in [src/admission.ts](../src/admission.ts)), and every other post by `askingComment`. The login check comes once per pass, before the first post.
GitHub App tokens report the login with the suffix `[bot]`, and GraphQL shows the comments' author without it. A token of another login would post comments that never count as asked, so a new copy would follow on every pass; the check prevents that.

[src/comment-runner.ts](../src/comment-runner.ts) performs ReadIssueComments with [`readIssueComments`](7-run-end.md#the-comment-read), or with the pull request's comments for a post on a pull request, ReadViewer with `readViewer`, and AddComment with `addComment` in [src/github.ts](../src/github.ts). In a dry run it gives `CommentPlanned` instead of performing AddComment:

- `readViewer(connection)` sends `viewer { login }`. It fails with `Cannot read the login of GH_TOKEN.` on a malformed answer.
- `addComment(connection, subjectId, body)` sends `addComment(input: { subjectId, body })` and returns the new comment's node ID and URL. Without them it fails with `GitHub did not confirm the comment on <subjectId>.`

Both fail on an HTTP error or a GraphQL error, like the board read.

| `result` | Meaning | `url` | `reason` |
| --- | --- | --- | --- |
| `posted` | GitHub confirmed the new comment | The new comment | None |
| `exists` | A comment already asks it | That comment | None |
| `failed` | Nothing was posted, or the post's outcome is unknown | `null` | The read's, the login check's, or the post's reason |
| `planned` | Only in a dry run: the post is due after every check. The dry run lists it as an effect instead | `null` | None |

The flow gives each issue's post result in its `flow` field ([output](22-flow.md#output)). A `failed` result makes the command [exit with status 1](6-dispatch.md#the-command). The output contains no comment bodies and no notes.

## Restart

Nothing about a question, a notice, or an answer is saved. Each pass reads all the issue's comments again, takes each step of the flow again, and posts only a comment that no comment asks yet.
A post whose answer was lost shows on the next read and is not posted again. A failed post is due again in the next pass.

## Permissions

`GH_TOKEN` needs write access to the repository's issues for the comments, besides the organization's Projects for the [card moves](8-board.md#permissions). Without it, every due post ends `failed` with GitHub's message and the pass [exits with status 1](6-dispatch.md#the-command).
