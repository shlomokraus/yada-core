# 10. Judgments

A judgment asks the Decisions API about a role's result, records the answers once as an issue comment, and acts only on that record.
The [flow](22-flow.md) of hub mode judges the Product specification at its [spec gate](22-flow.md#the-spec-gate), the Architect plan at its [plan gate](22-flow.md#the-plan-gate), the P2 advisories of a pull request in its [P2 triage](22-flow.md#p2-triage), and the merged pull requests of an issue in its [Book check](22-flow.md#documenter). A judgment that does not pass never approves anything: the owner then answers the question that YADA asks.
[src/judgment.ts](../src/judgment.ts) holds the pure rules: the request body, the answers and their result, the judgment's identity, its comment, and its recognition. [src/hub-judgments.ts](../src/hub-judgments.ts) holds the [judgments of Hub-format results](#judgments-of-hub-format-results), and [src/decisions.ts](../src/decisions.ts) calls the API. [test/judgment.test.ts](../test/judgment.test.ts), [test/hub-judgments.test.ts](../test/hub-judgments.test.ts), and [test/decisions.test.ts](../test/decisions.test.ts) test them.

## Rulesets

A ruleset fixes the model `gpt-6-luna`, the questions and their wording, the input layout, and the result rule. A change to any of them changes the ruleset, and so the judgment ID.
The flow's spec gate creates and accepts only `yada.judgment.v3` judgments (`hubRuleset`), and its plan gate only `yada.judgment.v4` judgments (`planRuleset`). [src/judgment.ts](../src/judgment.ts) also names the earlier rulesets `yada.judgment.v2` (`ruleset`, the default of `judgmentId`) and `yada.judgment.v1` (`rulesetV1`). A subject without a ruleset accepts only v1 and v2 records.
`architectQuestions` holds the Architect questions of ruleset v2, with the choice `plan_mode`, whose options are `single`, `split`, and `undeclared` in this order. `planMode` reads that answer. No gate of the flow asks these questions.

`decisionsBody(input, questions)` gives the complete request body `{ "model": "gpt-6-luna", "input", "questions" }`. The API refuses any other field.

## Answers and the result

`normalizeAnswers(response, questions)` keeps one answer per asked question from the response's `answers` list, in the order of the questions:

- `{ "type": "predicate", "probability": p }` for an item with a predicate question's `name`, `type: "predicate"`, and a number `probability` from 0 to 1. `p` is the probability of yes.
- `{ "type": "choice", "choice": v, "probabilities": { <option>: p } }` for an item with a choice question's `name`, `type: "choice"`, and a `probabilities` list of `{ "value", "probability" }` objects, each for a different offered option, with a number from 0 to 1. `v` is the item's `choice`, or, without one, the most probable option, the first in the question's order on a tie. `v` must be an option in the list. The kept probabilities follow the question's order.
- `{ "type": "refusal" }` for any other item with that name.
- Nothing for a question without an item. Items of other names are ignored, and the first item of a name counts.

It returns `null` when the response has no `answers` list.

A predicate answer is yes when `p` is 0.5 or more, and no otherwise. Its top probability is the larger of `p` and `1 − p`. A choice answer's value is `v`, and its top probability is the probability of `v`.
An answer is sure when its top probability is 0.9 or more. A refusal or a missing answer is unknown, never No.
A predicate answer is favorable at yes, and `spec_needs_mockups` and `spec_has_mockups` at no. A choice answer is favorable when it is one of its question's favorable options: `single` and `split` for `plan_mode`. A choice question without favorable options, such as the P2 triage's, has no unfavorable answer.
`judgmentResult(answers, questions)` gives:

| Result | Rule |
| --- | --- |
| `passed` | Every asked answer is sure and favorable |
| `problems` | At least one answer is sure and unfavorable |
| `uncertain` | Any other case |

`planMode(answers)` gives the plan's mode: `single` or `split` when the `plan_mode` answer is sure and names it, and `not declared` in any other case, also for a sure `undeclared`, a refusal, or a missing answer.

`answerLines(answers, questions)` renders one line per asked question: `- <name>: <yes|no|option>, <top probability>`, followed by ` (problem)` for a sure unfavorable answer or ` (uncertain)` for an answer that is not sure. An unknown answer shows `- <name>: unknown (refusal)` or `- <name>: unknown (missing)`.
The probability is rounded to six decimals and then truncated to two: 0.899 shows as `0.89`, and 1 as `1.00`.

## The judgment comment

- **Judgment ID:** `j-` followed by the first 16 hex digits of the SHA-256 digest of the JSON array `["yada.judgment.v1", operation key, ruleset]`. The first element is a fixed tag, so the IDs of two rulesets of the same operation differ. One operation has one judgment per ruleset.
- **Marker:** the first line of the comment is exactly `<!-- yada-judgment:v1 {"id":"j-…","operation_id":"…","ruleset":"yada.judgment.v3","point":"Product","result_url":"…","digest":"sha256:…","answers":{…}} -->`. `point` is the judged role: `Product` for the spec gate, `Architect` for the plan gate, `Reviewer` for the [P2 triage](22-flow.md#p2-triage), and `Documenter` for the [Book check](22-flow.md#documenter). `digest` is the digest that the flow names for the judged output. `answers` holds the kept answers.

`judgmentBody(facts)` renders the comment. After the marker line:

```text
YADA judged the <Role> result <result URL>: <passed|found problems|uncertain>.

- <one answer line per asked question>

Ruleset <ruleset>. An answer counts only at 0.90 or more. YADA does not ask again for this result.
```

A judgment of the [flow](22-flow.md) with a `title` names what it judged instead of the role's result: `YADA judged <title>: <result>.`, for example `YADA judged the P2 advisories of PR <url>: passed.`

## Recorded judgments

`recordedJudgment(comments, login, subject)` returns the earliest comment that records the judgment of `subject`, or `null`. A comment records it when:

- its author is `login`, the configured [`dispatch.agentLogin`](3-current-state.md#configuration), and nobody, or `login`, edited it last;
- its first line, without a trailing carriage return, is a `yada-judgment:v1` marker whose JSON parses;
- the marker's `ruleset` is the subject's ruleset, or `yada.judgment.v1` or `yada.judgment.v2` for a subject without one, its `id` is that ruleset's judgment ID, and its `operation_id`, `point`, `result_url`, and `digest` equal the expected values;
- its `answers` is an object whose every value has the kept form, and the form of the subject's question of that name: a predicate, or a choice whose probabilities name only offered options and include the chosen one. A refusal fits every question.

Every other comment is ignored, also when it carries the same ID. The spec gate accepts only a v3 judgment, and the plan gate only a v4 judgment. Only for the approval label of a gate, `passedJudgment` also accepts a passed judgment of the same output under any recognized ruleset, v1 to v4 ([the spec gate](22-flow.md#the-spec-gate)).
`judgmentRecord({ id, url, ruleset, createdAt, answers }, questions)` gives the recorded judgment with its ruleset and the comment's creation time: the result, always computed again from the recorded answers and the questions that the subject asks, and `mode` from `planMode` when the questions include `plan_mode`. Neither is ever read from the comment's text.

`judgmentBlock(judgment, questions)` renders the judgment as a question shows it: `Judgment <j-id>: <passed|found problems|uncertain> (<judgment comment URL>)`, then the answer lines of the judgment comment ([wording](9-questions.md#wording)). The function also takes the items of an item follow-up, which the flow never gives.
`unavailableBlock(reason)` renders `Judgment: unavailable. <reason>`.

## The Decisions API adapter

`callDecisions(options, body)` in [src/decisions.ts](../src/decisions.ts) sends one judgment request and returns the parsed answer of a 2xx response. Every failure throws a `DecisionsError` with a fixed reason and `permanent`.

**Key file.** Before any HTTP request, the adapter resolves `keyFile` with `realpath` and checks the file. When a rule fails, nothing is sent:

| Rule | Reason on failure |
| --- | --- |
| A regular file, owned by the Tracker's user, with no permission for group or others (`mode & 0o077` is 0) | `The Decisions API key is unusable: the key file <path> must be outside the repository and readable only by its owner.` |
| Not inside the resolved path of a protected root: the target checkout, the YADA source, and the working directory | The same reason |
| The file can be resolved and read | `The Decisions API key is unusable: the key file <path> cannot be read.` |
| Its content, without surrounding whitespace, is not empty | `The Decisions API key is unusable: the key file <path> is empty.` |

`<path>` is the configured path. A reason never contains the key.

**Request.** `POST` to the configured URL with `Authorization: Bearer <key>`, `Content-Type: application/json`, and the body serialized with `JSON.stringify`. Each try has its own deadline, 10 seconds by default.

**Retry.** At most two tries. A timeout, a network error, HTTP 429, or HTTP 5xx gets one retry. Before it, the adapter waits for `Retry-After` in seconds, limited to the range from 0 to 30 seconds, or 1 second when the answer has no usable value. Any other status gets no retry.

| Failure | Reason | `permanent` |
| --- | --- | --- |
| No answer within the deadline | `The Decisions API did not answer in time.` | false |
| A network error | `The Decisions API could not be reached.` | false |
| An HTTP error | `The Decisions API returned HTTP <status>.`, then a space and `error.message` of the JSON body when it has one: every occurrence of the key replaced with `[redacted]`, then at most 200 characters | true for HTTP 400, 413, and 422 |
| A 2xx answer that is not JSON | `The Decisions API answer has no answers list.` | false |

After two failed tries, the reason is that of the second try.

## Restart

Nothing about a judgment is saved locally. Each pass reads the issue's comments again and uses a recorded judgment instead of calling again.

- A stop before the call, or after the answer and before the post: nothing is recorded, and a later pass calls again. Each pass makes at most one call.
- A stop after the post, or a post whose answer was lost: the next pass finds the record and goes on without a call.
- Several comments record the same judgment: the earliest valid one counts.

## Judgments of Hub-format results

[src/hub-judgments.ts](../src/hub-judgments.ts) holds five judgments of the results that the agents of the [role prompts](17-role-prompts.md) write: the spec judgment, the plan gate, the P2 triage, the Book check, and the agent check.
The [flow](22-flow.md#the-spec-gate) of hub mode builds the requests of the spec judgment and the plan gate, makes the call, records the answers as a [judgment comment](#the-judgment-comment), and acts on the recorded judgment's result: `passed` is their `approve`. The flow makes at most one call per pass. Another issue's call in the same pass is `queued` with the reason `The Decisions API judges one result per pass. This result waits for a later pass.` (`waits` in [src/judging.ts](../src/judging.ts)). A failed call of a gate waits for a later pass, unless it is permanent or the output is 60 minutes old or more (`judgmentDeadlineMs` in [src/judging.ts](../src/judging.ts)): the gate then asks the owner with `Judgment: unavailable. <reason>`. The live plan gate does not run quality or coverage checks before the request. Its spec judgments use ruleset `yada.judgment.v3`, and its plan judgments `yada.judgment.v4`. In the same way it judges the P2 advisories of a pull request before its merge ([P2 triage](22-flow.md#p2-triage)), and the merged pull requests of an approved plan with the Book check ([Documenter](22-flow.md#documenter)). It reads these two with `p2Filings` and `bookNoChange`, not with their outcomes. No stage uses the agent check yet.

Each judgment is a pure request builder, which gives the complete request body of `decisionsBody` with the model `gpt-6-luna` ([rulesets](#rulesets)), and a pure answer reader, which keeps the answers with `normalizeAnswers` and reads each one with `read` in [src/judgment.ts](../src/judgment.ts) ([answers and the result](#answers-and-the-result)).
An answer counts when it is sure, at a top probability of 0.9 or more. For the spec judgment and the plan gate, a predicate's answer must also be favorable.
When an answer that the outcome uses does not count, the outcome is `owner` with `reasons`: the [answer line](#answers-and-the-result) of each such answer in question order, without the leading `- `, such as `plan_written: yes, 0.89 (uncertain)`, `architect_not_stuck: no, 0.97 (problem)`, or `agent_state: unknown (missing)`.
An answer without an answers list gives the one reason `The Decisions API answer has no answers list.`

The inputs use these parts:

| Part | Text |
| --- | --- |
| The issue `{ repository, number, title, body }` | `The admitted issue #<n>, <owner/repo>:`, a blank line, the title, a blank line, and the body |
| A pull request `{ number, title, body }` | `Pull request #<n>: <title>`, a blank line, and the body's first 12,000 characters |
| A review | Its first 12,000 characters |
| A spec or a plan | The whole comment body |

### The spec judgment

`specRequest(issue, spec)` gives the request for the PM's `[paseo-pm:spec]` comment. It returns `null` when a `**Mockups:**` line names an actual mockup. The owner reviews that spec. A line whose value is `None` does not name a mockup.
The input has the Product specification only. The questions verify completed work. They do not judge solution quality.

| Name | Favorable answer | Instructions |
| --- | --- | --- |
| `spec_written` | yes | Did Product write a specification with substantive content? Answer no only if the text is missing, is only a template, or does not describe any intended work. Do not judge the solution, scope, detail, wording, or acceptance criteria. |
| `product_not_stuck` | yes | Can the work continue from this specification? Answer no only if the specification explicitly says Product is blocked or needs an answer before Architect can start. Do not infer a blocker from the quality of the text. |
| `spec_has_mockups` | no | Does this specification contain an actual mockup or a link to one? Answer yes for a mockup that exists in the text. Do not answer yes because a mockup might be useful or should be made. |

`specOutcome(spec, response)` gives:

| Outcome | When |
| --- | --- |
| `mockups` | The spec has mockups. The answer is not read, and the owner always reviews such a spec |
| `approve` | Every answer is sure and favorable |
| `owner` with `reasons` | Any other case |

### The plan gate

The plan gate verifies that Architect wrote a plan, is not blocked, and kept each requirement and each Done-when item of its brief. It does not judge the plan's quality. The plan's `blocked=true` marker still stops the gate and asks the owner for a retry. Delivery still reads the plan before it starts a Worker. An unreadable plan gets a failed question at that point.

`planChecks(plan, spec)` and `specCriteria(spec)` remain as code helpers, but the live gate does not call them. They do not block a plan.

| Check | Reason on failure |
| --- | --- |
| The [plan reader](17-role-prompts.md#reading-an-architect-plan) reads the plan, so it has at least one `### ST-n` subtask | `the plan cannot be read: <the reader's reason>` |
| A readable plan's marker has `blocked=false` | `the plan is blocked` |
| The plan does not contain `spec change needed` or `spec change is needed`, in any case, except after `no` as in `No spec change is needed` | `the plan says 'Spec change needed'` |
| With a spec: the spec has an acceptance criterion | `the spec has no AC-n` |
| With a spec: some subtask has each of its criteria | `no subtask has <AC-n, …>`, in number order |

`specCriteria(spec)` gives the spec's criteria in number order. Each line that starts with an `AC-n`, after an optional list mark or in bold, names the `AC-n` before its first colon, or on the whole line without a colon. A line whose IDs are marked `(retired)`, or whose text after the colon starts with `Retired`, names retired criteria, which do not count.
A subtask has the `AC-n` that follow `Acceptance criteria` on a line of the plan's `## Subtasks` section.

`planGateRequest(brief, plan)` gives the request. The input is `The brief:`, a blank line, the brief's text, a line `---` between blank lines, `The Architect plan:`, a blank line, and the plan. The brief's text is the brief that the Architect's command names: the approved spec's body, or the issue's title, a blank line, and its text at the admission ([the plan gate](22-flow.md#the-plan-gate)). The questions are these predicates, in this order:

| Name | Favorable answer | Instructions |
| --- | --- | --- |
| `plan_written` | yes | Did Architect write a plan with at least one implementation task or step? Answer no only if the plan is missing, is only a template, or names no work. Do not judge the plan's quality, scope, or task structure. |
| `architect_not_stuck` | yes | Can work start from this plan? Answer no only if the plan explicitly says Architect is blocked or needs an answer before work can start. Do not infer a blocker from the quality of the plan. |
| `plan_keeps_brief` | yes | Does each requirement and each Done-when item of the brief map to a subtask and a check, or to a quoted scope decision? Answer yes when each item maps. Answer no when the plan drops an item, also with its own reason, such as that a part does not exist yet. |

`planGateOutcome(response)` gives `approve` when the three answers are a sure yes, and `owner` with `reasons` in any other case.

### The P2 triage

`p2Advisories(review)` gives the P2 advisories of a review that [prompts/reviewer.md](../prompts/reviewer.md) asks for: the top-level list items (`-`, `*`, `1.`, or `1)`), first line only, of the section under the review's first heading of level 1 to 4 that names `P2` or an advisory. The section ends at a heading of the same or a higher level, or at a line that starts with `<!--`.
`p2TriageRequest(pullRequest, reviews)` takes the reviews of the pull request, oldest first. Their advisories, `p2Items(reviews)`, are triaged in that order, and a repeated advisory counts once. It gives `null` when the reviews have no advisory.
The input is the pull request, a line `---` between blank lines, `The reviews of each round with their P2 advisories:`, a blank line, and each review that has an advisory, joined by a line `---` between blank lines.
Advisory `i`, counted from 1, gets two choice questions, `p2TriageQuestions(items)`, with the advisory's text after `The advisory: `:

| Name | Instructions | Options, in this order |
| --- | --- | --- |
| `p2_<i>` | What does the team do with P2 advisory `<i>` of the review? The advisory: `<text>` | `issue`: A real problem that matters now or later, such as a bug, a false statement in docs, or a real break of the user experience: file it as a backlog issue. `skip`: Anything else: wording, links, style, and nice-to-have changes that are not worth an issue. |
| `p2_<i>_kind` | If P2 advisory `<i>` of the review is filed as an issue, is it a bug or an enhancement? The advisory: `<text>` | `bug`: Something is wrong: a defect, a false statement, a broken behavior. `enhancement`: An improvement: new work, a clean-up, a better way. |

`p2TriageOutcome(reviews, response)` gives `triaged` with one item per advisory, `{ advisory, choice }`, and `kind` when the choice is `issue`. Each choice must be sure, and the kind of each advisory whose choice is `issue`. The kind of a skipped advisory is not used. Otherwise it gives `owner` with `reasons`. Nothing is fixed in the pull request.
`p2Filings(items, answers)` gives the flow's filings from a recorded judgment's answers, one item per advisory in order: `skip` only for a sure `skip`. Every other advisory, also one whose answer does not count, is `issue`, because filing is cheap and the owner triages the backlog. Its `kind` is the chosen kind, sure or not, or `bug` without one. The flow files each one as an `[agent-review]` backlog issue ([P2 triage](22-flow.md#p2-triage)).

### The Book check

`bookCheckRequest(pullRequests)` judges whether an issue's merged pull requests need a docs pass. The input is `The merged pull requests of the issue:`, a blank line, and each pull request, joined by a line `---` between blank lines. The question is one predicate:

| Name | Instructions |
| --- | --- |
| `no_book_change` | Do the merged pull requests add, remove or reshape nothing on the Book map? The Book map is the context map of the project: its parts, their connections, the outside services, the main flows, the boundaries, and what users see. Answer yes when nothing of these changes, for example a telemetry signal, a refactor inside a module, or tuning. Answer no when a part, connection, outside service, main flow, boundary, or something that users see is added, removed or reshaped. |

`bookCheckOutcome(response)` gives `no-change`, no docs pass, for a sure yes, `change`, a docs pass, for a sure no, and `owner` with `reasons` otherwise.
`bookNoChange(answers)` reads a recorded Book check for the flow: `true` only for a sure yes. Every other answer starts the [Documenter](22-flow.md#documenter).

### The agent check

`agentCheckRequest({ role, task, timeline })` judges a running agent from its timeline, one line per element. The input is `The end of the agent log:`, a blank line, and the timeline's last 40 lines. The question is one choice:

| Name | Instructions | Options, in this order |
| --- | --- | --- |
| `agent_state` | What is the state of this `<role>` agent? Its task: `<task>`. Read the end of its log in the input. | `on-task`: The agent works on its task and makes progress. `hanging`: The agent waits for something that does not come, or repeats the same step with no progress. `drifting`: The agent works on something that is not its task, or asks a question that needs a person. `finished`: The agent says that its task is done, or it gave its final result. |

`agentCheckOutcome(response)` gives the chosen state when the answer is sure, and `owner` with `reasons` otherwise.
