# 19. Role events

A role event is a GitHub event that starts a role's agent: an issue comment with a role's command, an opened pull request, a `@review` or `@fix` comment, or a review that requests changes.
The rules are YADA's own, fixed in [src/events.ts](../src/events.ts), which finds the role events of one admitted issue in its facts. All of them except `@fix` and the Fixer's review match the Paseo Hub's trigger matching exactly. The `@fix` rule is YADA's own: the Hub has no trigger for it. YADA posts `@fix` for the [retry of a blocked Fixer](22-flow.md#pull-requests).
[src/github.ts](../src/github.ts) reads those facts. An event's `item`, node ID, and time are what the [event context](18-event-input.md#the-event-context) of the agent that it starts is built from, and `roleCreation` builds that agent's [start](18-event-input.md#starting-a-role-agent) from the event.
The `--dispatch` pass of a project in [hub mode](21-hub-mode.md) starts one agent for each [key](#the-key). It gives a Product or Architect event to the issue's [living agent](21-hub-mode.md#living-agents) of its role as a message. Other passes do not use them.

## The rules

| Role | Event | Kind | Allowed authors |
| --- | --- | --- | --- |
| Product | an issue comment whose body starts with `@pm` | `issue_comment_created` | owner, author app |
| Architect | an issue comment whose body starts with `@architect` | `issue_comment_created` | owner, author app |
| Worker | an issue comment whose body starts with `@worker` | `issue_comment_created` | owner, author app |
| Documenter | an issue comment whose body starts with `@documenter` | `issue_comment_created` | owner, author app |
| Reviewer | a pull request of the issue, opened | `pull_request_created` | owner, reviewer app, author app |
| Reviewer | a comment on a pull request of the issue whose body starts with `@review` | `pull_request_comment_created` | owner, reviewer app, author app |
| Fixer | a submitted review of a pull request of the issue whose verdict line starts with `[paseo-review:changes-requested]` | `pull_request_review` | reviewer app |
| Fixer | a comment on a pull request of the issue whose body starts with `@fix` | `pull_request_comment_created` | owner, author app |

Each other rule matches the Hub's trigger matching, as verified in the installed `@getpaseo/hub`, `dist/triggers/github/`:

- A command counts only at the very start of the body, case-sensitively: the Hub's `pattern` filter is `startsWith` (`match.js`, `matchesFilter`). Any text may follow it, so `@workers` and `@pmx` count. A space or a line before it does not.
- The Fixer's marker counts only at the start of the review's verdict line. The verdict line is the first line of the body or the first non-blank line after it, as in the lead of a pull request. A quote of the marker in a later line or later in the verdict line does not start the Fixer. Here YADA differs from the Hub: the Hub's `contains` filter is `includes`, on the review's body (`classification.js`, `classifyReview`). Thus the Hub also matched a quote, for example in an approving review that explains the markers.
- The issue commands count only in comments on the issue, and `@review` only in comments on a pull request: the Hub tells them apart by `issue.pull_request` (`classification.js`, `classifyIssueComment`). The comments of a review and of a line of code are not comments here.
- Authors are compared exactly, also in case: the Hub's `from_users` is a list lookup of the webhook sender's login (`match.js`). An app's login has `[bot]`, as in the Hub's webhooks: `example-author[bot]`. GraphQL gives an app's login without it, so the read adds it to each `Bot` author. A deleted account matches nobody.
- Comments count as created: the Hub accepts a comment only for the action `created` (`classification.js`, `commentSemanticEvent`), so an edit does not start a role, and an edited comment counts by its body as created. A review counts once, by its current body, although the Hub matched a review on each of its actions.
- The state of the issue or pull request does not matter: comments on closed issues and on merged pull requests count. A draft pull request counts when it is opened: the Hub accepts every pull request for the action `opened` (`classification.js`, `pullRequestSemanticEvent`).

`logins` names the three authors: `owner`, the project owner, and `author` and `reviewer`, the bot logins of the [author and reviewer apps](17-role-prompts.md#github-access) with `[bot]`. For example, these can be `widget-owner`, `example-author[bot]`, and `example-reviewer[bot]`. In [login mode](17-role-prompts.md#the-logins-of-the-events) `author` and `reviewer` are both the login. `eventLogins` in [src/github-login.ts](../src/github-login.ts) gives them.

### Login mode

A project without GitHub Apps can run with one ordinary login, which is the owner, YADA, and every role. Then `owner`, `author`, and `reviewer` are the same login, and `singleLogin(logins)` in [src/events.ts](../src/events.ts) is true. App logins always end with `[bot]` and an owner's login does not, so an app project is never in login mode. The login cannot tell the texts apart, so the rules also read the text, by these pure tests in [src/events.ts](../src/events.ts):

- `agentSigned(body)`: one of the first three lines starts with a role's signature (`roleSignatures`), with `🤖 **`, the signature of YADA or of a Chief of Agents, with `🧑‍💻 **Paseo agent**`, or with a `<!-- yada-` marker other than the decision marker. The base prompt tells each agent to sign everything that it posts, on its first line, or on its second line after a command. The owner's text is unsigned.
- `commandBy(comment, logins)`: an issue command or `@fix` counts when it is YADA's command, with the [`yada-command` marker](22-flow.md#commands) on its last line, or when it is no agent text: the owner's command by hand. An agent's signed comment that starts with a command starts nothing.
- A `@review` starts its own round when it is YADA's command or the owner's unsigned comment. The Worker's and the Fixer's signed `@review` comments count as before, and can join a round.
- `reviewerReview(review, logins)`: a review is the Reviewer's only when the Reviewer signed it. Only such a review that requests changes starts the Fixer, and only such a review ends a Reviewer round. The owner's own review is none.
- `ownerText(comment, logins)`: a comment is the owner's for a [decision](18-event-input.md#decisions) or a [note](22-flow.md#unmarked-decisions) when it is no agent text.

An opened pull request starts the Reviewer as before. In an app project each of these tests is the author test of the table, so its events do not change. [test/single-login.test.ts](../test/single-login.test.ts) checks both.

The rules cannot tell an agent that writes unsigned text, or that copies YADA's command marker, from the owner or YADA. The prompts of the [login variant](17-role-prompts.md#the-login-variant) forbid both. A comment that an agent edits after its creation counts by its body as created.

## The events

`roleEvents(facts, logins, since)` returns the issue's role events in creation order, each as:

| Field | Value |
| --- | --- |
| `role` | `Product`, `Architect`, `Worker`, `Documenter`, `Reviewer`, or `Fixer` |
| `id` | The GitHub node ID of the comment, the review, or the opened pull request |
| `issue` | The number of the issue or pull request that the event is on |
| `kind` | The Hub's event name, from the table above |
| `createdAt` | The comment's or pull request's creation time, or the review's submission time |
| `author` | The author's login, with `[bot]` for an app |
| `url` | The URL of the comment, the review, or the pull request |
| `item` | The issue or pull request that the event is on, as the Hub gives it: `type` (`issue` or `pull_request`), `number`, `url`, `title`, `body`, and `author` |
| `keyId` | Only on an event that joins an earlier round of its pull request: the node ID of the round's first event. See [the key](#the-key) |

Only events at or after `since` count. `since` is the [admission time](3-current-state.md#admission), the time of the issue's admission record. A command before the pass that wrote the record does not count. Events at the same time keep the order of the facts: the issue's comments, then each pull request with its opening, its comments, and its reviews. A pending review has no submission time and is not an event.
When a comment at or after `since`, by an allowed author, on the issue or on one of its pull requests, was edited and GitHub does not show its body as created, `roleEvents` returns the reason instead: `Comment <url> was edited, and GitHub does not show its first version.`

### The key

An event starts its role's agent with the key `eventKey(repository, event)` in [src/role-start.ts](../src/role-start.ts): `roleKey(repository, role, keyId ?? id)`. Thus all events of one round have one key and start one agent. The hub pass, the role start, the message to a living agent, the [flow](22-flow.md#the-facts), and the [audit](23-auditor.md) use this key.

`roleEvents` puts the Reviewer and Fixer events of each pull request into rounds, from the role facts alone:

- A Reviewer event can join the round of the previous Reviewer event of the same pull request. It joins when the reviewer app submitted no review of that pull request in the interval. The interval starts after the previous event and ends at this event. A review of any verdict ends the round.
- A Fixer review is a review that requests changes. It can join the round of the previous Fixer review of the same pull request. It joins when no Reviewer event of that pull request comes in the interval. The interval starts after the previous review and ends at this review.
- These events always start a round: the first Reviewer or Fixer event of a pull request, the owner's `@review`, YADA's `@review` command, and each `@fix`. YADA's command is a comment of the author app with the [`yada-command` marker](22-flow.md#commands) on its last line.
- Each event of another role starts its own round, so its key is its own node ID.

Times are `createdAt`, and for a review its submission time. Rounds use only the events that `roleEvents` returns, so the admission time also bounds them. A round's first event has no `keyId`, so its key does not change when a later event joins it. The same facts give the same rounds after a restart.

After the first review, the Fixer posts `@review` after its push. A Worker that restacks a [stack](22-flow.md#the-stack-of-a-sub-issue) posts its stacked comment instead, and YADA then posts `@review` for the rebuilt head. Thus each new head starts a new Reviewer round. A Fixer that disputes every finding also posts `@review`, on an unchanged head. That `@review` comes after the review, so it starts a new Reviewer.

### The pull requests of an issue

A pull request belongs to issue N when its body names N in a form that the Worker and Documenter write:

- its first line, or the first non-blank line after it (after a signature line), starts with `ST-<n> of #N`, `Docs for #N`, `Docs audit for #N`, or `Docs consistency, found while documenting #N`, or
- the body contains `Part of #N`, or
- its facts give it a subtask of N without its lead ([`pullRequestSubtask`](22-flow.md#the-reads)): the label `agent:subtask` and a closing reference to N, or a head branch that starts with `yada/issue-<N>-`.

N matches exactly: `#1629` is not `#16290`, and `yada/issue-12-` is not `yada/issue-125-`. The events of other pull requests are not the issue's.

### Earlier scopes

After a [re-admission](22-flow.md#the-admission-record), an agent of the earlier scope can run on and open a pull request. Such a pull request gives no event. `earlierScope(body, issue, admittedAt)` in [src/events.ts](../src/events.ts) gives this rule. The body names one or more admission times as `the text of issue #N at its admission of <time>`, and none of these times is the issue's admission time. A time is an ISO 8601 time in UTC, such as `2026-11-03T16:30:33.912Z`. A character that is not a digit can come after it, for example a period, a comma, a `]`, a `)`, or a quote. A time with a fraction names one instant, so `16:35:50.000Z` matches only the admission `16:35:50.000Z`. A time without a fraction names its whole second, so `08:29:40Z` matches the admission `08:29:40.009Z`. The Worker often writes its admission time to the second, and the admission record has milliseconds. A text that is not a valid time names no admission, for example `<time>` or `2026-13-45T99:99:99Z`. A body that names no admission is not of an earlier scope. `roleEvents` skips each such pull request, with its comments and reviews, because `since` is the admission time.

An event that predates the current admission must not start a new run. Test the admission boundary against recorded input in the relevant project.

## The read

`readRoleFacts(connection, repository, number, branched)` reads one issue in one GraphQL query per page:

- the issue's number, URL, title, body, and author,
- its comments, 100 per page, each with its node ID, URL, body as created, creation time, and author, and
- its cross-reference timeline events, 10 per page, because each pull request multiplies the price of its own pages of 100 (#391): each pull request of the same repository that mentions the issue, once, with its node ID, number, URL, title, body, creation time, author, and head branch, the names of its first 100 labels, the numbers of the issues of the same repository among its first 100 closing issues (`closes`), its comments, and its reviews with their node ID, URL, body, submission time, and author. A merged pull request also has `merged`: its merge commit, the branch that it merged into, and its merge time `at`, which a [Documenter's start](21-hub-mode.md#start-inputs) checks.

GitHub records a cross-reference when a pull request's body names the issue, so the read finds the pull requests of the issue without a search. But GitHub can add the cross-reference many minutes after the pull request opens. Thus, after the cross-references, the read takes each pull request of `branched` that no cross-reference gave. `branched` holds the numbers of the issue's pull requests in the pass's [branch list](#the-branch-list), and is empty by default. The read asks for each one by its number with the query `RolePullRequest`, in ascending number, with the same fields. Thus the cross-referenced pull requests come first. [`belongsTo`](#the-pull-requests-of-an-issue) and `pullRequestSubtask` then decide which of them belong to it. A pull request can have a body and a branch that do not name the issue. It then has no cross-reference and is not in the branch list, so the read does not find it.
A comment's body as created is its body when it was never edited. Otherwise it is the oldest version in its edit history, which GitHub marks with `includesCreatedEdit`, or `null` when GitHub does not show it. The query asks for the edit history of each issue comment, but not of the pull requests' comments: 10 pull requests of 100 comments each would multiply its price by 100, to 11 points instead of 1 (#405). After the read, the query `CreatedEdits` reads the edit history of each edited pull request comment, 100 per `nodes(ids:)` request, with the same rule. A read without an edited pull request comment makes no such request. A node that is missing, of another comment, or without its edit history fails the read.
Comments and cross-references page with their own cursors. Each page asks only for the connections that have more, with GraphQL's `@include`.
A pull request's own comments and reviews come 100 per page with the pull request. When it has more of one of them, the query `RolePullPages` reads the next pages of that pull request by its number, 100 per page, each connection with its own cursor and only while it has more, at most 30 pages.

An incomplete read is unknown, not empty. The read fails with `Cannot read the role events of issue <owner/repo>#<n>.` when a page is malformed, when a pull request of `branched` is missing, another pull request, or of another repository, when a connection has more pages without a cursor, when a pull request has more than 100 labels or closing issues, when it has more than 3,100 comments or reviews, or when a next page of its comments and reviews is missing, malformed, or of another pull request. It also fails on an HTTP error or a GraphQL error, like the [board read](3-current-state.md#reading-the-board).

`readIssueFacts(connection, repository, number, branched)` makes the same read and gives the role facts with the issue's comments for the [flow](22-flow.md#the-facts). These comments have the fields of `readIssueComments`. Each has its current body and its edit time. It also has the logins of its author and of its last editor, without `[bot]`. Each comment of the query also selects its `editor`. When GitHub does not show the editor of a comment, these comments are `null`, and the flow reads them itself. `readRoleFacts` gives only the role facts.

These facts hold the bodies as created, for the events. The [context](18-event-input.md#the-context) of the first message of the agent that an event starts comes from them too, so the same event gives the same context.

### The branch list

An event can arrive before all of its related comments are visible. Re-read the relevant facts before concluding that a required action is missing.

Thus each hub pass reads the branch list once for all issues, before their reads. `readBranchPullRequests(connection, repository)` reads the newest 100 open or merged pull requests of the repository, newest first by creation, in one request. It gives the number and the head branch of each, with the query `BranchPullRequests`. A pull request outside these 100 is older, so GitHub added its cross-reference already. A malformed read fails with `Cannot read the pull requests of <owner/repo>.`, and an HTTP or GraphQL error fails it too.

`branchPulls(pulls, issue)` in [src/events.ts](../src/events.ts) gives the numbers of the pull requests of the list whose head branch starts with `yada/issue-<N>-`, in ascending number. N matches exactly: `yada/issue-17270-st-1-x` does not match #1727. `readRoleFacts` and [`readSubtaskPullRequests`](22-flow.md#the-reads) take these numbers as `branched`.

The [hub pass](21-hub-mode.md#the-pass) reads the list only when it reads at least one issue, in a dry run too. It gives the list to the flow in `HubReads.branches`. A list that cannot be read fails the read of each issue with its reason. Thus the role facts are unknown, and no run end asks a question. The read adds no timeline read, and it does not wait. A restart reads the same pull requests and finds the same match.

### The change keys

A change key is a set of values that a cheap read gives for an issue. A later pass can use the role facts of an earlier read again only when the key did not change since then. The check [test/contracts/github-change-keys.test.mjs](../test/contracts/github-change-keys.test.mjs) finds which actions change which of five key components:

- `Issue.updatedAt`.
- the issue's comment count, `comments.totalCount`.
- the issue's cross-reference count, the `totalCount` of its `CROSS_REFERENCED_EVENT` timeline items.
- `PullRequest.updatedAt` of each pull request that cross-references the issue. A new cross-referencing pull request changes this list too.
- the review count, `reviews.totalCount`, of each pull request that cross-references the issue.

`npm run test:github-contract` runs the check. It writes to GitHub, so it runs only when `YADA_GITHUB_LIVE_REPOSITORY` names the repository and `GH_TOKEN` holds a token with write access to it. Otherwise `node --test` skips it.
The check makes a scratch issue, two scratch branches from the default branch, and a commit on the second branch. Then it does the actions of the table in sequence. It waits 5 seconds after each action, and then it reads the five components and the issue's `readRoleFacts`. An action changes the role facts when the facts of this read and of the read before the action differ. The draft pull request goes from the second branch into the first branch, and its body names the issue with `Part of #<n>`. In a `finally`, the check closes the pull request, closes the issue as not planned, and deletes the two branches. Thus the repository keeps the closed scratch issue and the merged pull request.

A key can use a set of components only when each action that changes the role facts changes one component of the set. The check prints its table and the smallest set that obeys this rule, or `none`. It fails when that set is not the set below.

Use only a disposable repository with explicit permission for the live contract test.

| Action | Role facts | `Issue.updatedAt` | Comment count | Cross-reference count | `PullRequest.updatedAt` | Review count |
| --- | --- | --- | --- | --- | --- | --- |
| A comment on the issue | yes | yes | yes | no | no | no |
| An edit of that comment | no | yes | no | no | no | no |
| A second comment on the issue | yes | yes | yes | no | no | no |
| A delete of the second comment | yes | yes | yes | no | no | no |
| An edit of the issue title | yes | yes | no | no | no | no |
| An edit of the issue body | yes | yes | no | no | no | no |
| A label on the issue | no | yes | no | no | no | no |
| A draft pull request that names the issue | yes | no | no | yes | yes | yes |
| An edit of the pull request body | yes | no | no | no | yes | no |
| An edit of the pull request title | yes | no | no | no | yes | no |
| A label on the pull request | yes | no | no | no | yes | no |
| A comment on the pull request | yes | no | no | no | yes | no |
| An edit of that pull request comment | no | no | no | no | yes | no |
| A review of the pull request | yes | no | no | no | no | yes |
| An edit of that review body | yes | no | no | no | yes | no |
| A new commit on the head branch | no | no | no | no | yes | no |
| The pull request marked ready | no | no | no | no | yes | no |
| The merge of the pull request | yes | no | no | no | yes | no |
| The close of the issue | no | yes | no | no | no | no |

The smallest set that obeys the rule is `Issue.updatedAt`, `PullRequest.updatedAt`, and the review count. A review adds to the role facts, but it changes only the review count. Each other action that changes the role facts changes `Issue.updatedAt` or `PullRequest.updatedAt`. [Hub mode's read cache](21-hub-mode.md#the-read-cache) uses this key.
