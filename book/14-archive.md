# 14. Archiving agents

Once an agent is done and its issue has moved on, the archive stage archives the agent in Paseo and then removes its Paseo worktree, so that Paseo and the disk keep only agents that may still run.
[src/archive.ts](../src/archive.ts) holds the pure stage, and [src/archive-runner.ts](../src/archive-runner.ts) runs it. In [hub mode](21-hub-mode.md#run-limits-and-archives) the stage also archives role agents past their run limits, role agents whose tool call hung or whose permission request waited, and the Worker agent of a [closed stack](22-flow.md#the-stack-of-a-sub-issue). With `dispatch.stack` it stops the [stack](#the-stack-stop) of an issue's workspace before it archives there.
The stage is housekeeping. Its outcome never changes an issue's position, a question, or the [exit status](6-dispatch.md#the-command).

## Which agents

An agent is archived when it does not run and one of these holds:

- **The issue's card is in Done**, admitted or not. An issue without a Status, for example one that a person took off the board, is not a reason: it may be admitted again.
- In hub mode, it is a [role agent](#role-agents) past its run limits, a living Product or Architect agent whose output is approved, or an agent that the flow names as hung or stopped. Some of these are archived also while they run.

The stage also takes a list of retired agents, `retired`, of the type `RetiredAgent` in [src/dispatch.ts](../src/dispatch.ts): an agent with the issue of its operation. The command always gives an empty list.

## The stage

`startArchive({ repository, checkout, now, retired, done, limits, approved, audited, hung, stopped, stack })` and `stepArchive(state, input)` are pure and return `{ state, actions }`.
`checkout` is `dispatch.checkout`, `now` the pass's time, `retired` the [retired agents](#which-agents), and `done` the issues whose card is in Done, from [Ready](2-architecture.md#states). `limits`, each role's run limits from `runLimits`, is given only in hub mode, and the state keeps it only then. So is `approved`, the [flow's](22-flow.md#the-pass) roles whose approval counts, as `{ issue, role }` for each admitted issue, which a hub-mode pass on Ready gives. `audited`, the closed issues whose workspace waits for their [audit](23-auditor.md#the-archive-of-an-auditor), is given only in hub mode with `dispatch.roles.Auditor`. `hung`, the agents whose [tool call hung or whose permission request waited](7-run-end.md#a-hung-tool-call) and whose run's question exists, is the flow's, and a hub-mode pass on Ready gives it. `stopped`, the Worker agents of stacked sub-issues whose [closed-stack question](22-flow.md#the-stack-of-a-sub-issue) exists, is also the flow's, and a hub-mode pass on Ready gives it. `stack` is [`dispatch.stack`](3-current-state.md#configuration), which a hub-mode pass gives when the project sets it.

| From | Input | Next | Actions |
| --- | --- | --- | --- |
| Start | No retired agent, no Done issue, and no `limits` | Done | None |
| Start | Otherwise | List | ListProjectAgents with label `yada.project` = repository |
| List | `ProjectAgentsListed { agents }` without a candidate | Done | None |
| List | `ProjectAgentsListed { agents }` with candidates | Inspect | ListWorkspaces, ListActiveAgents |
| Inspect | `WorkspacesListed`, `ActiveAgentsListed` | Inspect until both answered, then the first due archive, or Done | StopStack for a due archive with a [stack stop](#the-stack-stop), otherwise ArchiveAgent, or ArchiveWorkspace for an archived agent |
| Stack | `StackStopped { result }` with `stopped`, `absent`, or, in a dry run, `planned`, or `StackStopFailed { reason }` | Agent, or Workspace for an archived agent. The archive goes on also after a failed stop | ArchiveAgent, or ArchiveWorkspace |
| Agent | `AgentArchiveAnswered` with `archivedAt` | Workspace for the agent's worktree, or the next archive | ArchiveWorkspace, or the next archive's write |
| Agent | `AgentArchiveAnswered` with an error, `AgentArchiveFailed { reason }` | `failed`, and the next archive. The worktree stays | The next archive's write |
| Workspace | `WorkspaceArchiveAnswered` with `archivedAt` | `archived`, and the next archive | The next archive's write |
| Workspace | `WorkspaceArchiveAnswered` with an error, `WorkspaceArchiveFailed { reason }` | `failed`, and the next archive | The next archive's write |
| Agent, Workspace | `ArchivePlanned`, only in a [dry run](6-dispatch.md#the-dry-run) | `planned`, and the next archive | The next archive's write |
| List, Inspect | `ProjectAgentsListFailed`, `WorkspacesListFailed`, `ActiveAgentsListFailed { reason }` | Done with `Cannot archive retired agents: <reason>`. Nothing is written | None |

An input that does not fit the checkpoint, or that names another agent or workspace, throws `Archive cannot accept <input> at <checkpoint>.`

### Candidates

The listing of the project's agents, which includes archived ones, gives the candidates: first each retired agent, then every agent of each Done issue, in board order and in the listing's order. An Auditor is not such an agent of a Done issue. A candidate must:

- carry YADA's labels: `yada.project` the repository, `yada.issue` its issue, and `yada.key` an operation key whose [derived agent ID](4-agent-requests.md#derived-identities) is the agent's ID;
- not run, by [`isRunning`](7-run-end.md#whether-an-agent-runs): no open turn or pending permission, and no `running` or `initializing` status less than fifteen minutes before the pass time. The [idle grace](7-run-end.md#idle-grace) does not apply here: the owner ended the work of an issue in Done.

An agent without these labels, such as the lead's own session, is never a candidate. The candidate's operation ID is its `yada.key`.

### Role agents

With `limits`, the candidates also include, after those above and in the listing's order, each role agent: an agent with a `yada.role` label that `limits` names, and YADA's labels and derived ID as above. A Worker, Reviewer, Fixer, or Documenter agent is a candidate when it is archived, when it does not run and its `updatedAt` is at least its role's idle limit and the [idle grace](7-run-end.md#idle-grace) of 45 minutes before the pass time, or when more than its role's runtime limit passed since its `createdAt`. A [living](21-hub-mode.md#living-agents) Product or Architect agent is never a candidate for idling. It is a candidate when it is archived, when `approved`, the flow's approved roles of the admitted issues, names its `yada.issue` and its role, or when it runs and more than its role's runtime limit passed since its current turn began: its `lastUserMessageAt`, or its `createdAt` without one. A role agent of any role that `hung` or `stopped` names is a candidate too. Such an agent past its runtime or its turn, or that `hung` or `stopped` names, is a candidate also while it runs, and the fresh listing does not skip it. A role agent's candidate keeps its `role`, and `whileRunning: true` when it is past its runtime or its turn, or `hung` or `stopped` names it. [Chapter 21](21-hub-mode.md#run-limits-and-archives) gives the limits.
Some role agents are in their [issue's workspace](21-hub-mode.md#the-workspace-of-an-issue), whose ID is `issueWorkspaceId(repository, issue)`. While the issue is open, the stage archives such an agent alone, because the later agents of the issue use that workspace. After the issue's card moves to Done, the workspace is due with the candidate when all of these hold:

- the workspace is active, of kind `worktree`, and Paseo owns it;
- its main repository is `dispatch.checkout`;
- each other unarchived agent in it is an agent of the same project and issue, and does not run.

The workspace is never due while `audited` names the issue. Its Auditor runs in it, and the audit's outputs then read the audit folder in it. The [audit workspace](23-auditor.md#the-audit-workspace) of an issue, whose ID is `auditWorkspaceId(repository, issue)`, follows the same rules.

Paseo then archives those agents and removes the worktree's directory. A sub-issue has its own card and its own workspace. Its workspace goes when its card is in Done, and the parent's workspace goes when the parent's card is in Done.
A role agent that an earlier version of YADA created in its own prepared worktree keeps that worktree as its own workspace, by the worktree rules below, and archiving it removes the worktree's directory. A role agent created without a worktree has instead the record that Paseo created for its `cwd`. That record is due with the agent when it is active, of kind `local_checkout`, not Paseo-owned, with `dispatch.checkout` as its directory, and holds no other unarchived agent. Archiving it never removes the directory.
An [Auditor](23-auditor.md#the-archive-of-an-auditor) is a role agent whose `yada.role` is `Auditor`. The rules of a Worker agent make it a candidate, with the Auditor's limits. Its issue's card is always in Done, and that does not make it a candidate. It runs in its issue's workspace, so the rules of that workspace above apply to it.

### Due archives

Two fresh reads follow: the active workspaces, and every unarchived agent of any label. A candidate is due when Paseo has not archived it, or when it is archived and its own worktree is still active. The fresh listing of unarchived agents decides last: a candidate that runs there is skipped, and a candidate missing there is already archived. At most **10** archives are due per pass, in candidate order; the others wait for a later pass. A workspace is due with its first candidate only, so an issue's workspace with several candidates is archived once.

A candidate's **own worktree** is its workspace when all of these hold:

- the workspace is active, of kind `worktree`, and Paseo owns it, so it lies under Paseo's worktrees root;
- its main repository is `dispatch.checkout`, and its root is neither the checkout nor another directory than the workspace's;
- its slug is Paseo's [`worktreeSlug`](5-paseo-contract.md#adapter) of the branch that YADA derives for the candidate's issue, a role, and its operation key: `yada-<issue>-<role>-<first 12 characters of the key>`;
- no other unarchived agent has that workspace. Paseo archives [every agent of an archived workspace](5-paseo-contract.md#archives), so a workspace with anyone else's agent stays.

Otherwise the agent is archived alone, and its result has `workspaceId: null`. The canonical checkout, which the lead's sessions share, is a `local_checkout` and never qualifies.

### The stack stop

With `stack`, a due archive in an issue's workspace or in its [audit workspace](23-auditor.md#the-audit-workspace) first stops the stack of that worktree. This applies to an archive of an agent and to an archive of the workspace, which removes the directory. The stop is due when all of these hold:

- The workspace is in the listing, of kind `worktree`, Paseo owns it, and its main repository is `dispatch.checkout`.
- The listing gives its directory, and that directory is not the checkout. The stage never stops the stack of the checkout or of its records, which hold the owner's own stack.
- No other unarchived agent in it runs. The agent of the archive itself may run: a hung agent, a stopped agent, or an agent past its runtime.

The action is `StopStack { directory }`. The runner's `stopStack(directory, stack, mode)` gives `absent` when the worktree has no file at `stack.marker`, and `planned` in a dry run. Otherwise it runs `stack.stop` in the directory, without a shell, and waits at most 120 seconds (`stackStopTimeoutMs`). A zero exit status gives `stopped`. Any other end gives `StackStopFailed` with the reason `The stack stop <command> in <directory> failed: <first line of its error output, or the error>`.
A stop is not a gate: after a failed stop the next pass can try again. Supply any project cleanup command in the project settings.

### Writes

For each due archive the stage first sends ArchiveAgent, unless the agent is already archived, and after its confirmation ArchiveWorkspace for its own worktree. A refused agent archive leaves the worktree for a later pass.
Each write follows the reads of this stage, and a repeated archive changes nothing in Paseo, so a stop at any point leaves nothing to recover: the next pass reads again and sends only what is still due.

| Answer | Result | Reason |
| --- | --- | --- |
| Both due writes confirmed | `archived` | |
| `agent_archived` missing, with the daemon's error E | `failed` | `Paseo did not archive agent <agentId>: <E>` |
| `archive_workspace_response` with the daemon's error E | `failed` | `Paseo did not archive workspace <workspaceId> of agent <agentId>: <E>` |
| A write without an answer, or a closed session | `failed` | The adapter's reason |

## The command

A `--dispatch` pass of a hub project on Ready runs the stage after the [hub pass](21-hub-mode.md#the-pass), its flow, and the [audit stage](23-auditor.md#the-audit-stage), under the same project lock, when the hub pass has no top-level `reason`, with the hub pass's time. It gives no retired agents, the Done issues, `limits`, the flow's `approved`, `hung`, and `stopped`, `audited` with the Auditor role, and `dispatch.stack` when the project sets it.
In hub mode the [card archive stage](8-board.md#the-archive-of-a-done-card) follows the stage. A Ready pass runs it only when the stage ran. The card archive stage lists Paseo again.
An Idle `--dispatch` pass of a project with dispatch settings, with no admitted issue, also runs the stage under its project lock, with no retired agents and the issues whose card is in Done, in board order (`doneIssues` in [src/startup.ts](../src/startup.ts)), and the time that the command reads right before the stage. In hub mode it also gives `limits`, `audited` with the Auditor role, and `dispatch.stack`, and no `approved`, `hung`, or `stopped`. So only the agents of Done issues, and in hub mode the role agents past their run limits, are candidates. Without a Done issue and outside hub mode the stage reads nothing, so the pass contacts no Paseo. It prints `Idle` with the [`archive`](#report) field when the stage has results or a reason, and exits with status 0. In hub mode the audit stage runs before it, and a failed audit stage makes the pass exit with status 1. The card archive stage runs after it, and a `failed` card archive makes the pass exit with status 1. A default run, and a project without dispatch settings, archive nothing in Idle.
[src/archive-runner.ts](../src/archive-runner.ts) performs the actions with its own Paseo session, which opens at the first read and closes when the stage ends, with the [adapter's](5-paseo-contract.md#adapter) `listAgents`, `listWorkspaces`, `listActiveAgents`, `archiveAgent`, and `archiveWorkspace`, and the [stack stop](#the-stack-stop) with `stopStack`. Reads have the 10-second answer bound and archives the 120-second bound of a creation. A failed connection fails the first read.
In a [dry run](6-dispatch.md#the-dry-run) the runner gives `ArchivePlanned` instead of each archive's write, and the read-only session would block `archive_agent_request` and `archive_workspace_request`. Each planned archive is an `archive` effect, listed after the flow's and the audit stage's effects, and before the `card-archive` effects. `times.archive` gives the stage's time.

## Report

`reportArchives(project, state)` adds the field `archive` to the printed Ready or Idle state when the stage has results or a reason:

```text
"archive": {
  "results": [
    { "issue": 16, "agentId": "<version 5 UUID>", "operationId": "<64 hex characters>", "workspaceId": "wks_<16 hex digits>", "result": "archived" },
    { "issue": 21, "agentId": "<version 5 UUID>", "operationId": "<64 hex characters>", "workspaceId": null, "result": "failed", "reason": "Paseo closed the connection." },
    { "issue": 22, "agentId": "<version 5 UUID>", "operationId": "<64 hex characters>", "workspaceId": null, "result": "archived", "stack": { "result": "stopped" } }
  ]
}
```

A result has `stack` only when the stage stopped a stack before it: `{ "result": "stopped" }`, `{ "result": "planned" }` in a dry run, or `{ "result": "failed", "reason": "<reason>" }`.

A stage that could not read has `"results": []` and `reason`. A failed archive is retried by a later pass, and neither it nor the reason changes the exit status.
