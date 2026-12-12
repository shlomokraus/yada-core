# 1. Introduction

## What YADA is

YADA is a Tracker for GitHub issues.
A person, the owner, admits an issue by moving its card into Planned on a GitHub board. A project can also list further logins, the admitters, that can move cards in the same way.
The Tracker reads the board and finds the admitted issues: each issue whose card is in Planned, In work, AI review, Stuck, Blocked, or Waiting for domain review. It does not read who moved the card, or when. It selects the first step of each one from YADA's [admission record](22-flow.md#the-admission-record) on the issue.

The Tracker is a state machine whose state moves from Startup to Idle or Ready.
Startup Ready contains each admitted issue's number and its card.

The Tracker runs as a command. A [timer](11-timer.md) runs it with `--dispatch` for each project about every 60 seconds; a person can also run it. One run acquires the project lock, loads the project configuration, reads the board, runs its `--dispatch` pass when it has one, releases the lock, prints the resulting state as JSON, and exits.
Only one run per project in a working directory can hold the lock. Different projects can run concurrently.
A default run changes nothing on GitHub, starts no agents, and does not contact Paseo or the Decisions API.
Only `--dispatch` contacts Paseo, and only for a project in [hub mode](21-hub-mode.md). Its pass starts at most one role agent for a role event of an admitted issue, or sends the event as one message to the issue's living Product or Architect agent. The [flow](22-flow.md) then makes each admitted issue's next write: its admission record, a command comment that starts a role, an approval label, a question for the owner, a [judgment](10-judgments.md) by the Decisions API, at most one per pass, the sub-issues of an approved plan, a merge, a close, or a closure comment. It moves the issue's cards to In work, AI review, Stuck, Waiting for domain review, or Done. The [audit stage](23-auditor.md) starts an Auditor for a closed issue, and the [archive stage](14-archive.md) archives the agents that YADA needs no more.
`--dispatch --dry-run` makes the reads of a `--dispatch` pass and none of its writes: no GitHub mutation, no Paseo creation or message, and no Decisions API request. It prints each write that the pass would make as a planned effect ([dry run](6-dispatch.md#the-dry-run)).

## The parts

**Project.** A folder `projects/<name>/` with one `config.json`.
YADA can manage its own development through an optional project pack. The shared engine does not require that pack.

**Board.** A GitHub Project owned by the organization that owns the repository.
Its Status field has four options: Planned, In work, Stuck, and Done. A board can also have AI review and Waiting for domain review. [Hub mode](22-flow.md#the-board) uses AI review for an issue whose pull request is open. It uses Waiting for domain review for a pull request that waits for the domain owners after its ready notice. Optional fields on a card choose the model and the effort of each role's agents for that issue ([agent choices](3-current-state.md#agent-choices)). The Tracker reads the board, and with `--dispatch` it [moves cards](8-board.md). It moves a card to Done only after GitHub shows its issue closed as completed. It never moves an issue's card into Planned. It puts the new card of a [sub-issue](13-splits.md) that it created into Planned, which admits that sub-issue.

**Owner.** The GitHub login in the configuration. The owner moves cards into Planned to admit issues. The owner's [statement of the board writers](3-current-state.md#the-board-check) names the logins that can write the board. [Questions](9-questions.md) mention the owner, but anyone can answer them.

**Admitters.** Additional GitHub logins that can admit work. Configure each project explicitly.

**Issue.** A GitHub issue in the project's repository with a card on the board.

**Tracker.** The startup state machine in [src/startup.ts](../src/startup.ts), the hub planner in [src/hub.ts](../src/hub.ts), the flow in [src/flow.ts](../src/flow.ts), the run rules in [src/run-end.ts](../src/run-end.ts), the question rules in [src/questions.ts](../src/questions.ts), the judgment rules in [src/judgment.ts](../src/judgment.ts), the comment posts in [src/comments.ts](../src/comments.ts), the close stage in [src/close.ts](../src/close.ts), the split stage in [src/split.ts](../src/split.ts), the board projection in [src/board.ts](../src/board.ts), and the archive stage in [src/archive.ts](../src/archive.ts). They decide transitions and perform no input or output.

**Command.** [src/cli.ts](../src/cli.ts). It runs the Tracker: it performs each action that the Tracker requests and gives the result back.
[src/github.ts](../src/github.ts) performs the GitHub reads and writes for it. [src/hub-runner.ts](../src/hub-runner.ts) runs the hub pass, and [src/flow-runner.ts](../src/flow-runner.ts) the flow with its stages, [src/split-runner.ts](../src/split-runner.ts) among them. [src/decisions.ts](../src/decisions.ts) calls the Decisions API. [src/dry-run.ts](../src/dry-run.ts) builds a dry run's output and guards its adapters against writes.
[src/lock.ts](../src/lock.ts) acquires the operating-system lock that the command holds during the pass.
[src/git.ts](../src/git.ts) runs the git commands of a start, and [src/paseo.ts](../src/paseo.ts) talks to the Paseo daemon for `--dispatch`.

**Timer.** The loop [src/timer-loop-cli.ts](../src/timer-loop-cli.ts) starts [src/timer-cli.ts](../src/timer-cli.ts) about every 60 seconds. After a round in which a healthy pass wrote, it starts the next round at once, at most 10 in a row. By default, a round fast-forwards the checkout to `origin/main`. A [managed release](16-managed-release.md) runs the installed commit and does not fetch code. The round runs one `--dispatch` pass per project. It records each result and reports a lasting failure in an incident issue. A round without a log line for 5 minutes gives a stall alert to the owner. [src/timer.ts](../src/timer.ts) and [src/incident.ts](../src/incident.ts) hold the rules.
`npm run timer:status` and `npm run timer:stop` check and stop the loop by its lock.

**Roles.** Product, Architect, Worker, Reviewer, Fixer, and Documenter. Product and Architect are the first steps that the Tracker can select, and the Worker when the issue's [labels](3-current-state.md#first-step) skip both.
They name agent roles whose instructions are in [prompts/](../prompts/README.md). In [hub mode](21-hub-mode.md), YADA starts a role for each [role event](19-role-events.md), such as its own command comment, and each role agent works from the [brief](22-flow.md#briefs) of YADA's command and checks no other role's result or approval ([role prompts](17-role-prompts.md#briefs-in-the-prompts)). The [flow](22-flow.md) reads each role's [result](20-role-results.md) from GitHub and decides the next command: the Architect after an approved spec, the Worker of each subtask after an approved plan, the Reviewer and the Fixer on each pull request, the Documenter after the merges, and the close. Outside the flow, [the Auditor](23-auditor.md) examines the process of each issue closed as completed with YADA's closure comment. YADA turns its report into backlog issues, a record, and a comment.

## Vocabulary

| Term | Meaning |
| --- | --- |
| Unfinished | The card's Status is Planned, In work, AI review, Stuck, Blocked, or Waiting for domain review |
| Admitted | Unfinished. The admission time is the time of the issue's [admission record](22-flow.md#the-admission-record) |
| Phase | The Tracker's top-level state: Startup, Idle, or Ready |
| Checkpoint | The position inside Startup: AcquireProjectLock, LoadProject, ProjectLoaded, ProjectLockFailed, ProjectLoadFailed, or BoardReadFailed |
| Planned effect | A write that a dry run did not make, named by the identity that the real write carries |
| Step | In the [flow](22-flow.md#the-step), an issue's next write from its facts. The first role, Product, Architect, or Worker, comes from the route labels of the issue's admission record |
| Board order | The order of the board read's issues: ascending issue number ([reading the board](3-current-state.md#reading-the-board)) |
| Card order | The order of the board's cards by their position, top first, as the owner arranges them. In [hub mode](21-hub-mode.md), it orders the starts of two or more ready subtasks ([chapter 22](22-flow.md#worker-starts)) |
| Brief | In [hub mode](21-hub-mode.md), the work that YADA's command gives its role, in the command comment: the issue text at the admission, the approved spec, a subtask of the approved plan, or a sub-issue's description by YADA ([chapter 22](22-flow.md#briefs)) |
| Book check | The check that the Book reflects the code: `book-coverage`, `book-code-links`, and `book-links` ([chapter 12](12-delivery.md#the-book-check)). In the flow, also the Decisions API's judgment whether the merged pull requests of an issue need a docs pass ([chapter 22](22-flow.md#documenter)) |
| Merge rule | The checks of a pull request's head before the flow merges it: the reviewer app's approval, its P2 triage, its required checks, and GitHub's mergeability ([chapter 22](22-flow.md#the-merge-rule)) |
| Action | A request from the Tracker to the command, such as "read this file" |
| Input | The result of one action, given back to the Tracker |
| Transition | One call of `start` or `step`. It returns the next state and the next actions |
| Run | One execution of the command, from the project name to the final state |
| Round | One start of `node src/timer-cli.ts` by the loop. It checks or updates the code and then runs one pass per project. A chained round, `node src/timer-cli.ts chain`, passes only the projects that wrote or are due. |
| Incident | A project's run of 10 or more consecutive failed timer passes, reported in its incident issue |
