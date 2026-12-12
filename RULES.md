# Rules and judgments

Rules describe decisions. The Tracker executes their results.
The Decisions API has no direct GitHub or Paseo mutation authority.

## The contract

For each checkpoint, send:

- The decision ID and ruleset version.
- Current issue and process state.
- The evidence needed for these questions, with source and age.
- Named yes/no questions.

Each rule maps Yes and No to **go**, **no_go**, or **require_human**.
A rule can also attach a route, such as skip Product or return to Fixer.
For example, a valid review with required changes returns to Fixer. It does not mean the process failed.

The response names the rule, answer, evidence references, and a short reason.
Unknown, contradictory, or unavailable evidence is not No. It cannot pass a required gate.
The Tracker rejects answers that conflict with known facts or refer to a stale scope or PR head.

## Combining answers

1. Any `no_go` blocks advancement through that gate.
2. Any `require_human` creates a human question and blocks the dependent action.
3. Only an all-go result can advance, subject to the execution checks.

A checkpoint defines what its no-go means:

- Before a run ends, normal activity can mean wait and observe.
- After Product ends, a missing required spec means Failed and human intervention.
- A missing dependency milestone means wait, not failure.
- An invalid role result means human intervention, not a guessed next action.

## Initial rules

| Decision | Question or condition | Outcome |
| --- | --- | --- |
| Requires Product | Is the issue a bug (`bug` label), a quickfix (`quickfix` label), a subissue, or labelled `skip-pm`, by its labels at the admission? A child that the Tracker created for an approved split skips Product and Architect: its plan is the parent's task | Yes: skip Product. No: Product |
| Product complete | Does the finished output include a valid spec and required artifacts? | No: Failed, ask human |
| Product review | Does the output include mockups? | Yes: require human review. No: continue |
| Requires Architect | Does the configured task rule require planning? The current rule answers No only for an issue labelled `skip-architect`, `bug`, or `quickfix` at the admission, in a project with delivery; without delivery that label fails the request | Yes: Architect. No: standalone Worker with a complete authorized brief: the approved Product specification, or the admitted issue text when Product is skipped too |
| Architect complete | Is there a valid plan with an explicit single/split declaration and all required artifacts? | No: Failed. Yes: require human approval |
| Task ready | Does the child's parent show every child with its links, is every issue in the child's native blocked-by closed as completed, and are capacity and authority available? | Yes: eligible to start. No: wait |
| Agent progress | Is the current run making acceptable progress within its time budget? | Yes: observe. No: human intervention after the configured failure condition |
| Worker/Fixer output | Is the intended PR ready with required artifacts and test results? | Yes: Review. No: human intervention |
| Review result | Does a valid review require changes? | Yes: Fixer. No: evaluate Merge |
| Merge ready | Do current-head approval, checks, mergeability, and no-active-fix conditions pass? | Yes: merge under configured authority. No: wait, Review, Fixer, or human according to the cause |
| Completion | Did every required result pass, including any configured human acceptance? For a split, is every child closed as completed? A child closed with another reason asks a human | Yes: Closure. No: wait or human intervention |
| Closure | Does GitHub record completed closure, with valid completion evidence? | Yes: Finished. No: observe or recover the close action |

The Tracker currently answers Requires Product and Requires Architect itself, from the labels as they were at the admission and the parent link ([Book chapter 3](book/3-current-state.md#first-step)). A label change after the admission counts only after the card is moved to Planned again.
For Product complete, Product review, and Architect complete it asks the Decisions API about each completed Product or Architect result. The legacy chain uses ruleset `yada.judgment.v2`. Hub mode uses `yada.judgment.v3` for its spec gate and `yada.judgment.v4` for its plan gate. These Hub questions verify that the role wrote its result and is not blocked. The plan gate also asks whether the plan keeps each requirement and each Done-when item of its brief. They do not judge quality. A Product specification with mockups requires human approval. YADA records a judgment once as an issue comment and acts only on the record ([Book chapter 10](book/10-judgments.md)). Earlier v1 judgments still count in the legacy chain.
When an answer is not sure and favorable, a follow-up asks which item of the specification or plan fails, records that answer once in its own comment, and the question shows the item. The follow-up never changes the judgment's result.
A judgment that passes, for a result without mockups, continues with Architect. An uncertain judgment of a result without mockups, with a no for `spec_needs_mockups`, continues without a question once its follow-up is recorded: with Architect when the follow-up names no item, and the Architect's approval question then shows that judgment; with one automatic revision by the same Product agent when it names an item. The revision's result is judged again and never gets a second automatic revision. Any other result goes to the owner's review, which shows the judgment, and so does a result whose review question a comment already asks; the owner approves or retries. A specification that cannot be verified against its digest is Failed, with a question to the owner, and is not sent to the API.
Every completed plan goes to the owner's approval, whatever its judgment. The approval question shows the judgment and the single/split mode that the judgment found declared. A plan, or the specification before it, that cannot be verified against its digest is Failed, with a question to the owner, and is not sent to the API.
In a project that configures `dispatch.delivery`, Worker/Fixer output and Review result apply to the Worker, the Reviewer, and the Fixer ([Book chapter 12](book/12-delivery.md)). A Worker result names exactly one ready PR from the repository to the base branch at its `pr_head`, or a human gets a question. A Reviewer result names that PR at the reviewed head and its COMMENT review, which the PR must show. A verdict that requires changes goes to the Fixer on the same PR, and a Fixer result that names that PR goes to Review of its head, until `reviewRounds` such verdicts ask a human for one more round. An approving verdict on a head without a Book check goes to the Documenter on the same PR. Its result needs an impact list and the Book checks passed; Book changes, only under `book/`, go to Review of the new head, and a change outside `book/` asks a human. An approving verdict on a head with a Book check evaluates Merge ready: a failed required check or a conflict goes to the Fixer with that finding, a pending check, an unknown mergeability, or a draft waits, and otherwise the owner gets one merge question for that head. The configured merge authority is the owner: YADA merges that exact head only after the owner's approval. Closure follows any merge, also a person's: one closure comment, the close as completed, and then Done.
With `dispatch.delivery.splits`, the approval of a split plan whose question named its sub-issues creates one native sub-issue per task of the plan's valid manifest, the child, with its native blocked-by relations, and applies these rules to each child as an issue of its own: one PR with its own chain, ready when every issue that natively blocks it is closed as completed, started under the capacity like any issue. A child that needs a human stops only itself and the children that it blocks. A child closed as not planned stops the parent's completion and asks a human once. Closure of the parent follows once every child is closed as completed, with one closure comment that lists each child with its PR ([Book chapter 13](book/13-splits.md)).
Users can add questions and change routing policy without changing execution code.
For every new question, define both answers, required evidence, and the unknown-evidence treatment.
Conflicting routes require a configuration error or human resolution, not an arbitrary choice.
Numeric deadlines and concurrency limits remain explicit project settings. A Stuck child of a split pauses only the children that it blocks.

## Execution checks are not model opinions

The Tracker checks these before dispatch:

- The issue scope and approval still match the proposed action.
- The current PR head matches the reviewed head.
- Required evidence is fresh and complete.
- No matching request is active or has an unknown outcome.
- Capacity is available, including reservations for uncertain starts.
- A child belongs to the parent's approved plan, its admitted text is its task's, and every issue that natively blocks it is closed as completed.

The Decisions API cannot invent approval, override these checks, or authorize a second uncertain request.
Pause, cancellation, and scope changes block new affected actions. They do not erase work already running.
The Tracker must continue observation and recovery of in-flight actions.

## Prompts are separate from rules

The [role prompts](prompts/README.md) define how an agent does its assigned work.
The rules decide when that role is necessary and whether its output permits continuation.
An agent cannot grant itself approval or start the next role.
The future Paseo adapter must prove how it supplies stable system instructions and separate per-run task data.
This repository does not claim a tested system-prompt API integration yet.
