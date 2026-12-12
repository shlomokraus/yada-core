# 20. Role results

A role result is what a finished role run produced, read from GitHub alone. The agents of the [role prompts](17-role-prompts.md) post no receipts. Each one writes its output in the form that its prompt defines.
[src/role-result.ts](../src/role-result.ts) holds the pure `roleResult(role, event, facts, logins)`. It takes a [role event](19-role-events.md#the-events), the facts of the event's issue that [`readRoleFacts`](19-role-events.md#the-read) gave after the run ended, and the [logins](19-role-events.md#the-rules). It returns the run's result.
The [flow](22-flow.md#the-step) of hub mode uses it for the runs of the Product Manager and the Architect, and its [delivery](22-flow.md#delivery) for the runs of the Worker, the Reviewer, the Fixer, and the [Documenter](22-flow.md#documenter). Other passes do not use it. `reviewVerdict(body, url)` gives the verdict of one review body by the Reviewer's end markers below, or `null`: the flow's [merge rule](22-flow.md#the-merge-rule) reads the newest review with it. `roleResult` and `reviewVerdict` read a review in the same way, so the result of a run and the merge rule agree.

## The outputs

| Role | Author | Output | Result |
| --- | --- | --- | --- |
| Product | reviewer app | An issue comment that contains `[paseo-pm:spec]` and exactly one end marker `<!-- paseo-pm:v1 revision=R blocked=B commit=SHA -->` | `spec` |
| Architect | reviewer app | An issue comment that contains `[paseo-architect:plan]` and exactly one end marker `<!-- paseo-architect:v1 revision=R blocked=B commit=SHA -->` | `plan` |
| Worker | author app | A subtask pull request of the issue N, by its lead `ST-n of #N` with the label `agent:subtask`, else by `agent:subtask` and a closing reference to N, else by a head branch that starts with `yada/issue-<N>-` ([`pullRequestSubtask`](22-flow.md#the-reads)) | `pr` |
| Worker | author app | An issue comment that contains `[paseo-worker:blocked]`. The flow removes such a comment of an [earlier scope](22-flow.md#earlier-scopes) before it reads the result | `blocked` |
| Worker | author app | The stacked comment of a run whose command has a [Stack line](17-role-prompts.md#stacked-branches), for a branch with an open pull request: an issue comment of exactly five lines, `🔨 **Worker**`, `[paseo-worker:stacked]`, `Branch: <branch>`, `Head: SHA`, and `Base: SHA`. Blank lines can follow them. A bad line, a missing line, or one more line makes it no output | `stacked` |
| Reviewer | reviewer app | A review of the event's pull request with the end marker of a round, `<!-- paseo-review:v1 round=N head=SHA verdict=V -->`, where V is `approved`, `changes-requested`, or `manual` | `verdict` |
| Reviewer | reviewer app | A review with the end marker of the conflict gate, `<!-- paseo-conflict:v1 head=SHA -->` | `verdict`, `changes-requested`, no round |
| Reviewer | reviewer app | A review with the end marker of the closing gate, `<!-- paseo-closes:v1 head=SHA -->` | `verdict`, `changes-requested`, no round |
| Reviewer | reviewer app | A review with the end marker of the checks gate, `<!-- paseo-checks:v1 head=SHA base=SHA verdict=V -->`, where V is `changes-requested` or `manual` | `verdict`, no round |
| Fixer | reviewer app | A comment on the event's pull request whose first line is `@review` and that contains `[paseo-fix:ready]` | `ready` |
| Fixer | reviewer app | A comment on the event's pull request that contains `[paseo-fix:blocked]` | `blocked` |
| Documenter | author app | A pull request whose lead is one of the Documenter's leads for the issue N: `Docs for #N`, `Docs audit for #N`, or `Docs consistency, found while documenting #N` | `docs-pr` |
| Documenter | author app | An issue comment signed `📚 **Documenter**` | `report` |

The author is the login that must have written the output: the reviewer app's or the author app's, from `logins`, exactly. In [login mode](17-role-prompts.md#the-logins-of-the-events) both are the one login. The same text from any other login, also the owner's, and from a deleted account is no output.

### Login mode

In [login mode](19-role-events.md#login-mode) the author test passes for every text of the one login, also the owner's and YADA's. So each output also needs its role's signature (`signedBy` in [src/events.ts](../src/events.ts)): one of the first two lines of its body starts with the signature of the role, as for a [signed reply](#the-results). This holds for each comment, review, and pull request of the table. The markers already tell the outputs of one role apart, and the signature tells the roles apart. Thus no role, no YADA comment, and no owner comment can be another role's output, for example a YADA command that quotes `[paseo-worker:blocked]`, an Architect comment with `[paseo-pm:spec]`, the owner's review with a `paseo-review:v1` marker, or the Worker's `@review` with `[paseo-fix:ready]`. The Worker's and the Documenter's pull requests need the signature in their body. An output without its signature is none, so the flow asks the owner its `failed` question. [test/single-login.test.ts](../test/single-login.test.ts) checks this rule for each role, and that an app project keeps the author test alone.
The end marker's `commit=SHA` may be absent. `endMarkers` in [src/hub-plan.ts](../src/hub-plan.ts) reads it, also for the [plan reader](17-role-prompts.md#reading-an-architect-plan). It gives the `commit` of a marker that names one, which the [drift check](22-flow.md#the-drift-check) uses. The result keeps only the revision and the blocked flag. A head SHA has 40 lowercase hex digits. A pull request's lead is its first line, or the first non-blank line after it (after a signature line), as for [the pull requests of an issue](19-role-events.md#the-pull-requests-of-an-issue), with N matched exactly.

An approving round with a gap is no approval: its result is `verdict` with the kind `manual` and its `gaps`. `approvalGaps(body)` gives the gaps of a review body, each one time, `row` before `limit`. The same body always gives the same gaps.

- `row`: the body has a map with a row whose Result is not `present`, `after merge`, or `approved scope change`. A table is a run of lines that start with `|`. A map is a table whose first line has the cells `Required item` and `Result`, in any case. This is the header of the [brief map](17-role-prompts.md#required-items-and-book-claims). The reader removes the enclosing `*`, `_`, and `` ` `` of each Result cell, and one final `.`. A row other than the delimiter row has a gap when its Result is not one of the three results, in any case. An empty or absent cell is a gap. A `|` that a `\` escapes stays in its cell. A table without these two header cells, such as a table of check results, is no map.
- `limit`: the body has a line that starts with `Verification limit`, in any case, after its marks of a quote, a heading, a list, or emphasis. A table row is not such a line. A line whose rest is `none`, such as `Verification limits: none.`, is no limit.

The other verdicts and the gates keep their kinds and have no `gaps`.

## The rules

- Only outputs created after the event count: later than the event's time, not at it. A comment and a pull request count by their creation time, a review by its submission time. A pending review does not count.
- The Product Manager's, the Architect's, the Worker's, and the Documenter's comments are on the issue. The Reviewer's reviews and comments and the Fixer's comments are on the event's pull request.
- Of several outputs, the newest counts: the newest of the Worker's pull request, its blocked comment, and its stacked comment. At equal times the later in the facts' order counts.
- A Documenter's docs pull request comes before its report, because the Documenter posts its report after the pull request.
- A comment counts by its body as created. A comment whose body as created GitHub does not show is neither an output nor a reply.

## The results

| Result | Fields |
| --- | --- |
| `spec`, `plan` | `revision` and `blocked` from the end marker, and `comment`, the comment's URL |
| `pr` | `number`, the pull request's number, and `st`, the n of its lead or its branch, or `brief` for the issue's own brief |
| `blocked`, `ready`, `report` | `comment`, the comment's URL |
| `verdict` | `kind`, `approved`, `changes-requested`, or `manual`, `head` from the marker, `round`, a round's number or `null` for the conflict, closing, and checks gates, and `review`, the review's URL. An approving round with a gap has the kind `manual` and `gaps`, its `row` and `limit` gaps |
| `docs-pr` | `number`, the pull request's number |
| `stacked` | `comment`, the comment's URL, `branch`, `head`, and `base` from its lines |
| `none` | `reply`, the URL of a signed reply, or `null` |

Without an output the result is `none`. Its `reply` is the newest comment, or the Reviewer's newest review, by the role's author after the event, in the role's place, that is signed with the role's signature: one of its first two lines starts with it. The signatures are those of the [role prompts](17-role-prompts.md): `📋 **Product Manager**`, `🏛️ **Architect**`, `🔨 **Worker**`, `🔍 **Reviewer**`, `🛠️ **Fixer**`, and `📚 **Documenter**`.
Such a reply is a refusal or an answer, for example the Architect's comment that a spec must come first, or a spec without its end marker. Without a signed comment `reply` is `null`. A Documenter's signed comment is its report, so the Documenter has no reply.

## Restart

`roleResult` keeps nothing. The same event and facts give the same result.
