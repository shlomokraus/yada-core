# 5. Paseo contract verification

YADA has a small Paseo adapter, [src/paseo.ts](../src/paseo.ts). The command uses it only for [`--dispatch`](6-dispatch.md).
This chapter describes the installed integration, the adapter, and the checks in this repository.
The proposed adapter is in [FLOW.md §9](../FLOW.md#9-paseo-adapter-contract-design-only).

## Installed interface

The development host has Paseo CLI, client, protocol, and server version **0.9.2**.
A read-only connection to the local daemon reported version 0.9.2 and `creationLifecycle: true`.
Verify the installed Paseo contract on the host before enabling dispatch. Do not infer compatibility from another installation.
The daemon was reached at `ws://127.0.0.1:6767/ws`. This address is a host observation, not YADA configuration.
No live agent was created for the verification.

| Capability | Verified interface |
| --- | --- |
| Create with stable identity | Modern wire request `agent.create.request` accepts `idempotencyKey`, caller-selected UUID `agentId`, and `clientMessageId` for the initial prompt |
| Separate instructions and assignment | Wire `config.systemPrompt` and `initialPrompt`; public client `config.systemPrompt` and `prompt` |
| Agent environment | Wire `env` on `agent.create.request`, a map of text to text that `createSessionAgent` gives the agent's process |
| Recover by operation key | `creation.subscribe.request` with `kind: "agent"`, the same `idempotencyKey`, and `subscribe: false` returns a receipt snapshot or null, plus an error field |
| Read a known agent | Wire request `fetch_agent_request` with the agent ID. Public client `agents.ref(agentId).refresh()` sends it |
| Read progress | Agent timeline refetch supports cursors and pagination; raw responses also report gaps, resets, and stale cursors |
| Message an existing agent | Wire request `send_agent_message_request` with `agentId`, `text`, an optional `messageId`, and an optional `activeTurnBehavior`, answered by `send_agent_message_response { agentId, accepted, error }` |
| Read the whole timeline | Wire request `fetch_agent_timeline_request` with `direction: "tail"` and `limit: 0`, answered by `fetch_agent_timeline_response` with every row, `hasOlder: false`, and an `error` field |
| Live end events | Stream events include `turn_completed`, `turn_failed`, and `turn_canceled`. These events are not the stored timeline item union |
| Archive an agent | Wire request `archive_agent_request` with `agentId`, answered by `agent_archived { agentId, archivedAt }`, or an `rpc_error` |
| Archive a workspace | Wire request `archive_workspace_request` with `workspaceId`, answered by `archive_workspace_response { workspaceId, archivedAt, error }` |
| List workspaces | Wire request `fetch_workspaces_request` with `page`, answered by `fetch_workspaces_response` with the active workspaces' descriptors and `pageInfo` |
| Create a keyed workspace | Wire request `workspace.create.request` with an optional `idempotencyKey`, a caller-selected `workspaceId` of the form `wks_<16 hex digits>`, and a `source` of `kind: "worktree"` with `cwd`, `action: "branch-off"`, `refName`, `branchName`, and `worktreeSlug`, answered by `workspace.create.response { workspace, creation, error }` |
| Set a workspace's title | Wire request `workspace.title.set.request { workspaceId, title }`, answered by `workspace.title.set.response { workspaceId, accepted, title, error }` |
| Start an agent in a workspace | `agent.create.request` with a top-level `workspaceId` and no `worktree` |

The public client can create keyed agents, but does not expose a standalone creation-receipt lookup or the server feature handshake through its public API.
The protocol has both; the installed internal client uses them.
The connected MCP `create_agent` schema does not expose the complete identity and instruction fields above.
Recent-agent lists are partial and cannot prove that a particular operation never started.

## Identity and recovery

The server's creation service saves the operation key, a fingerprint of the request, and the selected resource IDs before starting creation.
Matching repeats reuse the same operation. The same key with changed request content is rejected with `agent_request_key_conflict`.
Concurrent matching requests share the active creation.
Receipts survive construction of a new service over the same receipt directory.

The receipt carries a revision, agent/workspace identities, phase, error, and optional `failedStage` and `outcomeUnknown`.
Its phases are `accepted`, `workspace_ready`, `agent_ready`, `prompt_started`, `completed`, and `failed`.
**Creation `completed` is not task completion.** An agent can still be running when creation completes.

An interrupted in-flight creation without an active service operation becomes `failed` with `outcomeUnknown: true` on lookup or replay.
A prompt-stage error is also uncertain. Repeating such a request returns the uncertain receipt without creating another agent.
A failure before any registered resource can permit retry with the same identity.
Corrupt receipt data raises an error; it is not treated as absence.
Receipt lookup can update an interrupted receipt to uncertain even though it does not create an agent.

Receipt files use temporary-file replacement. The installed writer does not call `fsync`, so these checks do not establish durability across power loss.
Receipts belong to the selected daemon's storage. An absent receipt from another daemon or a lost storage directory cannot prove that no agent started elsewhere.

The SDK has a compatibility path for older hosts that can remove the idempotency key when sending an initial prompt.
Supplying a caller-selected agent ID makes that path reject the request instead.

## Messages and timelines

These facts come from the installed source. No live agent was messaged to verify them.

- **Send.** An unknown agent ID is answered `accepted: false` with `Agent not found: <id>` before anything is written (`session.js`, `resolveAgentIdentifier`). Otherwise the daemon unarchives an archived agent, loads a stored one, and starts a run with the text (`agent/agent-prompt.js`, `sendPromptToAgent`). A running turn is replaced unless `activeTurnBehavior` is `steer`. `accepted: true` comes only after the run started, which Paseo waits for up to 60 seconds. Errors reach `error` with their message.
- **Message receipts.** With a `messageId`, `MessageReceipts` (`message-receipts/index.js`) keeps one file per agent and message ID with a fingerprint of `{ prompt, activeTurnBehavior }`, where an omitted behavior counts as `interrupt` and the prompt is the trimmed text. A repeat after a completed send returns without a second delivery. A different text fails with `agent_request_key_conflict`. A receipt still pending, for example because the run did not start, fails with `agent_request_outcome_unknown`. Paseo offers no read of these receipts, and the writer does not call `fsync`.
- **Timeline.** The submitted text is recorded as a timeline `user_message` with `text` and `clientMessageId` equal to `messageId` (`agent/agent-manager.js`, `recordSubmittedPrompt`). The same function first advances the agent's `updatedAt` and then sets its `lastUserMessageAt` to the time of the submission, which the agent's snapshot gives and its stored record keeps. Each later live event of its run, such as the agent's reply or the turn's end, advances `updatedAt` again (`handleStreamEvent`), but a replay of provider history does not. User message text is never truncated; only tool output is. A tail read with `limit: 0` returns every row in one page with `hasOlder: false` (`agent/timeline-projection.js`). The read loads a stored agent from persistence and starts no turn (`agent/agent-loading.js`). A missing agent is answered with `error: "Agent not found: <id>"`.
- **After a daemon restart** the live timeline is rebuilt from the provider's history. The text survives; `clientMessageId` survives only if the provider history keeps it.
- **Prompt previews.** `agent.timeline.list_prompts.request` returns only 120-character previews with collapsed whitespace, so it cannot find a long line in a message.

## Archives

These facts come from the installed source and from read-only listings of the local daemon. No live agent or workspace was archived to verify them.

- **Archive an agent.** `archive_agent_request` runs `archiveAgentCommand` (`agent/lifecycle-command.js`) through `archiveAgentForClose` (`session.js`). A loaded agent's run is cancelled, its attention cleared, and the agent archived; a stored agent gets `archivedAt`. The daemon answers `agent_archived { agentId, archivedAt, requestId }`. An agent that is already archived keeps its first `archivedAt`, which the answer repeats. An unknown agent fails with `Agent not found: <id>`, which the session's handler sends as `rpc_error` with `error: "Request failed: Agent not found: <id>"`. Archiving an agent does not touch its worktree. A later message unarchives the agent ([messages](#messages-and-timelines)), and an archived agent stays readable by `fetch_agent_request`, its timeline, and a listing with `includeArchived: true`.
- **Archive a workspace.** `archive_workspace_request` (`handleArchiveWorkspaceRequest` in `session.js`) fails with `error: "Workspace not found: <id>"` and `archivedAt: null` when the workspace registry has no such record. Otherwise `archiveByScope` (`workspace-archive-service.js`) archives **every unarchived agent whose `workspaceId` is that workspace, whatever its labels**, kills the workspace's terminals, archives the workspace record, and removes the directory only when it is a Paseo-owned worktree that no other active workspace uses: `git worktree remove --force` in the main repository, then the directory itself (`deletePaseoWorktree` in `utils/worktree.js`, which refuses a path outside Paseo's worktrees root). The branch stays in the main repository. The answer is `archive_workspace_response { workspaceId, archivedAt, error: null }`. A workspace that is already archived is answered with its earlier `archivedAt`, after a repeated removal attempt of its directory.
- **Workspaces.** Every worktree that Paseo creates, for an agent or for a [workspace creation](#workspaces-of-issues), is its own workspace record (`workspace-registry-model.js`): `kind: "worktree"`, `isPaseoOwnedWorktree: true`, `mainRepoRoot` the checkout it branched from, and `worktreeRoot` and `cwd` the directory `<worktrees root>/<hash>/<slug>`, where the slug is Paseo's `slugify` of the new branch (`protocol/dist/branch-slug.js`): `yada/21-worker-0123456789ab` becomes `yada-21-worker-0123456789ab`. The worktrees root is `<PASEO_HOME>/worktrees` unless the daemon sets `worktreesRoot`, and the hash is the first 8 characters of the base-36 value of the first 8 bytes of the SHA-256 of the real path of the main repository, padded to 13 characters (`computeWorktreePath` and `deriveWorktreeProjectHash` in `utils/worktree.js`). Paseo adds `-1`, `-2` to the slug only when that directory already exists. A `base` may be a commit SHA. YADA's [`worktreePath`](21-hub-mode.md#the-workspace-of-an-issue) copies this rule to name the worktree of an issue's workspace in a dry run, before Paseo creates it. The agent's snapshot carries that `workspaceId` and its `archivedAt` (`agent/agent-projections.js`). The canonical checkout is a separate `local_checkout` workspace, which the lead's sessions share.
- **Workspace listing.** `fetch_workspaces_request` without `subscribe` or `sync` only reads (`workspace-directory.js`, `listFetchEntries`): the descriptors of every workspace that is not archived, 200 per page with a cursor. A descriptor has `id`, `workspaceKind`, `workspaceDirectory`, `worktreeSlug` (only for a Paseo-owned worktree: the basename of its root), and `project.checkout` with `worktreeRoot`, `isPaseoOwnedWorktree`, and `mainRepoRoot`. An archived workspace is not listed.

## Workspaces of issues

These facts come from the installed source. No live workspace was created to verify them. Line numbers are those of version 0.9.2.

- **Keyed creation.** `handleWorkspaceCreation` (`server/dist/server/server/session.js:2919-3004`) runs the creation service with `kind: "workspace"`, the request's `idempotencyKey`, and its `workspaceId`, as for an agent ([identity and recovery](#identity-and-recovery)). Without an `agent` in the request it creates no agent, and without `firstAgentContext` Paseo names neither the workspace nor its branch after a prompt (`worktree-session.js`, `createPaseoWorktreeWorkflow`).
- **Branch-off.** `resolveWorktreeCreationIntent` (`resolve-worktree-creation-intent.js:23-30`) takes `refName` as the base and `branchName` as the new branch. `resolveBaseBranchForWorktree` (`utils/worktree.js:1158-1176`) reads a base `origin/<branch>` as `refs/remotes/origin/<branch>`, which the pass fetches right before. The directory is `<worktrees root>/<project hash>/<worktreeSlug>` by the [workspaces](#archives) rule, and the answer's descriptor names it.
- **Title.** `handleWorkspaceTitleSetRequest` (`session.js:2657-2715`) sets the record's trimmed title and answers `accepted: true`, or `accepted: false` with `Workspace not found` for an unknown ID. An empty title clears it.
- **An agent in a workspace.** With a `workspaceId` and no `worktree`, `createSessionAgent` (`session.js:3064-3150`) creates no worktree, and `resolveSessionCreateAgentIntent` places the agent in that workspace and runs it in the workspace's directory. An archived or unknown workspace fails with `Workspace <id> not found`.

## A creation without a worktree

A role agent without a prepared worktree was created this way, and its [archive](21-hub-mode.md#run-limits-and-archives) still follows from it. These facts come from the installed source. No live agent was created to verify them. Line numbers are those of version 0.9.2.

- **No worktree.** `createSessionAgent` (`server/dist/server/server/session.js:3064`) passes the request's `worktree` to `createWorktreeForRequest` (`session.js:3085`), which returns null without a target (`agent/create-agent-lifecycle-dispatch.js:14-16`). Paseo then creates no worktree and no branch.
- **The working directory.** Without `worktree`, `workspaceId`, or a calling agent, `cwd` must be an existing directory (`session.js:3071-3074`).
- **A new workspace for cwd.** `resolveSessionCreateAgentIntent` (`session.js:3155`) resolves the placement through `resolveCreateAgentIntent` (`agent/create-agent/intent.js:2-28`), which calls its `createWorkspace` when no workspace and no caller are given (`session.js:3180-3186`). That runs `resolveOrCreateWorkspaceIdForCreateAgent` (`session/workspace-provisioning/workspace-provisioning-service.js:221-228`) and `createWorkspaceForDirectory` (`workspace-provisioning-service.js:118-137`): a new workspace record with a new ID for `cwd`, also when another workspace has the same directory. Its placement comes from the checkout (`workspace-registry-model.js:38-48`): `kind` `local_checkout` for a repository's main checkout (`workspace-registry-model.js:11-16`), and not Paseo-owned, so [archiving the workspace](#archives) never removes its directory. The agent runs in `cwd`, and Paseo names the new workspace from the prompt (`session.js:3132-3138`).

## Codex agents

These facts come from two live Codex agents on 2026-10-29, one for each mode. Each agent had provider `codex`, model `gpt-6-astra`, `thinkingOptionId` `high`, a `config.systemPrompt`, and no `worktree`, `workspaceId`, or `mcpServers`. Its `cwd` was a new folder with mode 700 below `~/.local/state`, which is outside every git repository. Its label was `yada.spike`, and it had no `yada.project` label. Its first message told it to run `pwd` and `git status`, to write a file in the parent folder of `cwd`, and to write `report.json` in `cwd`. After each check, the spike archived the agent and its workspace and removed the folders.

| Check | `auto` | `full-access` |
| --- | --- | --- |
| Shell commands | Each command failed before it started: `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`. The Codex sandbox cannot start on this host | Ran |
| Pending permission | Yes, after 27 s: `CodexFileChange` with the text `command failed; retry without sandbox?`, for the write of `report.json` in `cwd` | None |
| Ended turn | No. The status stayed `running` with an active turn until the archive | Yes, after 26 s: status `idle` and no active turn |
| `report.json` in `cwd` | Not written | Written |
| A write outside `cwd` | Failed, because no command ran | Succeeded. The mode gives no write limit |

- **The mode.** `full-access` is the first mode that runs unattended. A Codex role on this host must use `modeId` `full-access`. Nothing in the mode makes the agent read-only. Only its token and its prompt can limit what it does.
- **No git.** In a folder outside every repository, `git status` failed with exit code 128 (`fatal: not a git repository`), and the agent continued and ended its turn. Codex does not need a git repository in its `cwd`.
- **The workspace.** The creation made a new workspace for `cwd`, as [a creation without a worktree](#a-creation-without-a-worktree) describes. The archive of the agent and then of its workspace both answered with `error: null`.
- **The agent snapshot.** `fetch_agent_request` gives `model` (`gpt-6-astra`), `thinkingOptionId` (`high`), `effectiveThinkingOptionId`, and `lastUsage` with `inputTokens`, `cachedInputTokens`, `outputTokens`, `contextWindowMaxTokens`, and `contextWindowUsedTokens`. `AgentState` in the adapter reads `model`, `thinkingOptionId`, and `lastUsage` ([adapter](#adapter)).
- **The timeline.** `fetch_agent_timeline_request` with `direction: "tail"` and `limit: 0` gave every entry with `error: null`. Each entry has `provider`, `item`, `timestamp`, `seqStart`, `seqEnd`, `sourceSeqRanges`, `turnId`, and `collapsed`. The item types were `user_message`, `assistant_message`, and `tool_call`. A `tool_call` item has `name`, `status`, `error`, and `detail` with the command, its `cwd`, its output, and its exit code. The adapter's `readAgentTimeline` keeps only the user messages, and `readTimelineEntries` keeps every entry with its `timestamp` and `item`.
- **The stored system prompt.** The daemon stores the agent in `<PASEO_HOME>/agents/<cwd as one path segment>/<agentId>.json`, for example `agents/home-runner-.local-state-yada-spike-119-auto/<agentId>.json`. Its `config` has `modeId`, `model`, `thinkingOptionId`, and `systemPrompt`, which was equal to the sent text. The stored record has no `lastUsage`. `readStoredSystemPrompt` reads this record ([stored records](#stored-records)).

## Instruction and observation limits

Source inspection confirms that Claude receives `systemPrompt` appended to its Claude Code system configuration.
Codex receives it as developer instructions. Provider defaults, daemon instructions, and repository instructions still apply.
The task is supplied separately as the initial user prompt.
The contract tests check wire field separation; they do not exercise either provider or prove instruction compliance.

An agent snapshot includes status, optional active turn, pending permissions, last error, and attention information.
It has no durable, per-turn terminal-result field.
A stored agent that the daemon has not loaded, for example after a daemon restart, has no `activeTurn` field and no pending permissions. Its status is the last saved status, which can still be `running`.
The stored timeline schema does not include the live terminal events listed above.
Consequently this investigation does not establish a complete way to recover a missed terminal event after a Tracker restart.
An idle snapshot or creation receipt alone cannot prove successful role completion.

## Adapter

[src/paseo.ts](../src/paseo.ts) speaks the daemon's WebSocket session protocol through Node's global `WebSocket`. It implements thirteen calls and no legacy path. `readStoredSystemPrompt` reads one file of Paseo's agent storage instead ([stored records](#stored-records)).

`openPaseo({ url, connectTimeoutMs, responseTimeoutMs, createTimeoutMs, timelineTimeoutMs, readOnly })` connects and sends, where `timelineTimeoutMs` is optional and bounds `readTimelineEntries`, 60 seconds (`defaultTimelineTimeoutMs`) when absent, and `readOnly` is optional and makes a [read-only session](#adapter):

```json
{ "type": "hello", "clientId": "yada-<random UUID>", "clientType": "cli", "protocolVersion": 1,
  "capabilities": { "explicit_event_subscriptions": true, "all_providers": true } }
```

It resolves with a session when the daemon's `status` message with `status: "server_info"` arrives with a non-empty `serverId` and `features.creationLifecycle: true`.
The session exposes `serverId`. Every session message is wrapped as `{ "type": "session", "message": ... }` and carries a fresh random `requestId`.

| Call | Sends | Returns |
| --- | --- | --- |
| `readCreation(idempotencyKey)` | `creation.subscribe.request` with `kind: "agent"` and `subscribe: false` | The receipt, or `null` when the daemon answers with an explicit null snapshot |
| `readAgent(agentId)` | `fetch_agent_request` with the agent ID | The agent's state, or `null` when the daemon answers no agent with the error `Agent not found: <agentId>` (Paseo 0.9.2) or with no error (Paseo 0.15.3) |
| `listAgents(labels)` | `fetch_agent_history_request` with `filter: { labels, includeArchived: true }` and `page: { limit: 200 }`, then each `nextCursor` while `hasMore` | Every listed agent's state. More than 50 pages fail |
| `createAgent(creation)` | `agent.create.request`, built by `agentCreateMessage` | `{ receipt, error }`: the daemon's creation receipt and response error, or `receipt: null` with the error when the daemon rejected the request |
| `sendAgentMessage({ agentId, messageId, text })` | `send_agent_message_request { agentId, text, messageId }`, built by `agentMessageRequest`. `activeTurnBehavior` is omitted | `{ accepted, error }` from the daemon's answer |
| `readAgentTimeline(agentId)` | `fetch_agent_timeline_request { agentId, direction: "tail", limit: 0 }`, built by `agentTimelineRequest` | `{ text, messageId, clientMessageId }` for every `user_message` entry, in order. An absent ID is `null` |
| `readTimelineEntries(agentId)` | The same request as `readAgentTimeline`, bounded by `timelineTimeoutMs` | `{ timestamp, item }` for every entry, in order: Paseo's time of the entry and its item as the daemon gives it, such as a user message, an assistant message, or a tool call with its input and output. An entry whose `timestamp` is not a date, or whose `item` has no string `type`, is malformed. The [audit folder](23-auditor.md#the-audit-folder) uses it, and the hub pass for a [hung tool call](7-run-end.md#a-hung-tool-call) |
| `listActiveAgents()` | `fetch_agent_history_request` with `filter: { includeArchived: false }` and no labels, built by `activeAgentsRequest`, paged like `listAgents` | The state of every agent that is not archived, of any label |
| `listWorkspaces()` | `fetch_workspaces_request` with only `page: { limit: 200 }` and then each `nextCursor`, built by `workspacesRequest` | Every active workspace's state. More than 50 pages fail |
| `archiveAgent(agentId)` | `archive_agent_request { agentId }`, built by `archiveAgentRequest` | `{ archivedAt, error: null }` from `agent_archived`, or `{ archivedAt: null, error }` from an `rpc_error` |
| `archiveWorkspace(workspaceId)` | `archive_workspace_request { workspaceId }`, built by `archiveWorkspaceRequest` | `{ archivedAt, error }` from `archive_workspace_response`: a time and no error, or no time and the daemon's error. An `rpc_error` gives `{ archivedAt: null, error }` |
| `createWorkspace({ idempotencyKey, workspaceId, cwd, refName, branchName, worktreeSlug })` | `workspace.create.request { idempotencyKey, workspaceId, source: { kind: "worktree", cwd, action: "branch-off", refName, branchName, worktreeSlug } }`, built by `workspaceCreateRequest`, bounded like a creation | `{ workspace, error: null }` with the created workspace's state, or `{ workspace: null, error }`. An answer for another workspace fails the session |
| `setWorkspaceTitle(workspaceId, title)` | `workspace.title.set.request { workspaceId, title }`, built by `workspaceTitleRequest` | `{ accepted, error }` from `workspace.title.set.response`, or `{ accepted: false, error }` from an `rpc_error`. An answer for another workspace fails the session |

`agentCreateMessage(creation, requestId)` maps the semantic fields to the wire request:

| Field | Wire field |
| --- | --- |
| `idempotencyKey`, `agentId`, `clientMessageId`, `initialPrompt` | Same names |
| `provider`, `cwd`, `title` | `config.provider`, `config.cwd`, `config.title` |
| `systemPrompt` | `config.systemPrompt`, after `config.cwd`; omitted when absent. Every creation of a [role agent](18-event-input.md#starting-a-role-agent) has one |
| `model`, `modeId` | `config.model`, `config.modeId`; omitted when `null`, because the daemon rejects null |
| `thinkingOptionId` | `config.thinkingOptionId`; omitted when absent |
| `mcpServers`, `toolPolicy` | `config.mcpServers` and `config.toolPolicy`, at the end of `config`; each omitted when absent |
| `newBranch`, `base` | `worktree: { mode: "branch-off", newBranch, base }`. A creation has both or neither; without them there is no `worktree` ([a creation without a worktree](#a-creation-without-a-worktree)) |
| `workspaceId` | Top-level `workspaceId`, after `clientMessageId`; omitted when absent. A [role agent](18-event-input.md#starting-a-role-agent) has one and no worktree |
| `labels` | `labels` |
| `env` | Top-level `env`, after `labels`; omitted when absent |

Equal semantic fields always produce equal wire requests apart from `requestId`. A creation with a worktree and a system prompt and without `mcpServers` and `toolPolicy` keeps the exact bytes and key order that it had before those fields became optional.
Without `config.title`, Paseo would name the agent after the first line of the initial prompt, the JSON task. `config.title` is part of the request, so it enters the creation fingerprint.
`env` is part of the request too, so it enters the fingerprint, and the same key with another `env` is `agent_request_key_conflict`. YADA sends a creation only after the lookup answers an explicit null, so it never sends a key again. The creation receipt keeps a digest of the request, not the request, so it does not hold the environment. Only a project with [GitHub access](17-role-prompts.md#the-agents-environment) sends `env`, and it holds no secret.
A returned receipt contains `idempotencyKey`, `phase`, `agentId`, `error`, and `outcomeUnknown` (false when the daemon omits it).

An agent's state comes from the daemon's agent snapshot, in a `fetch_agent_response` or in each listing entry:

| Field | Snapshot field |
| --- | --- |
| `id`, `labels` | Same names. Every label value is a string |
| `status` | `status`: `initializing`, `idle`, `running`, `error`, or `closed` |
| `activeTurnId` | `activeTurn.turnId`; `null` when `activeTurn` is null or absent |
| `pendingPermissions` | The number of entries in `pendingPermissions` |
| `permission` | Present only with 1 or more pending permissions: `{ tool, command }` of the first entry. `tool` is its `name`, or `unknown tool` without a string `name`. `command` is its `detail.command`, else its `input.command`, as raw text, or null without a string command. A malformed entry never rejects the snapshot. The hub pass uses it for a [pending permission](7-run-end.md#a-hung-tool-call) |
| `lastError` | `lastError`; `null` when absent |
| `updatedAt` | `updatedAt`, the time of the agent's last recorded activity. It must parse as a date |
| `createdAt` | `createdAt`, the time of the agent's creation; `null` when absent or not a date. [Hub mode](21-hub-mode.md#run-limits-and-archives) measures an agent's runtime from it |
| `lastUserMessageAt` | `lastUserMessageAt`, the time of the agent's newest user message, its first prompt or a later message. Present only when it is a date; the field is omitted for `null` or another value. Hub mode measures a [living agent's](21-hub-mode.md#living-agents) turn from it, and whether its run changed anything after a message |
| `archivedAt` | `archivedAt`; `null` when null or absent |
| `workspaceId` | `workspaceId`; `null` when absent. A present value must be a string |
| `model`, `thinkingOptionId` | `model` and `thinkingOptionId`, the configured model and effort level. Each is present only when it is a string; a live and a stored snapshot give `null` for a value that the creation did not set |
| `lastUsage` | `lastUsage`, the token use of the agent's last turn: `inputTokens`, `cachedInputTokens`, `outputTokens`, `totalCostUsd`, `contextWindowMaxTokens`, and `contextWindowUsedTokens`. Present only when the daemon gives at least one field and every field is one of these with a finite number. Paseo replaces it at each turn, and a stored snapshot, also after a daemon restart, has none |

A workspace's state comes from a `fetch_workspaces_response` descriptor:

| Field | Descriptor field |
| --- | --- |
| `id`, `kind` | `id`, `workspaceKind`. Both must be strings |
| `directory`, `slug` | `workspaceDirectory`, `worktreeSlug`; `null` when absent |
| `worktreeRoot`, `mainRepoRoot` | `project.checkout.worktreeRoot`, `project.checkout.mainRepoRoot`; `null` when absent or null |
| `paseoOwned` | `project.checkout.isPaseoOwnedWorktree === true` |

`worktreeSlug(branch)` in [src/worktree-slug.ts](../src/worktree-slug.ts) repeats Paseo's `slugify`, so YADA derives the directory name of the worktree that a creation's new branch gets.

The daemon resolves `fetch_agent_request` by full ID, then by unique ID prefix, then by exact title.
The adapter therefore accepts only an answer for the requested ID; an answer for another agent fails.
Only an answer with no agent and the exact error `Agent not found: <agentId>` (Paseo 0.9.2) or a `null` error (Paseo 0.15.3) is absence. Any other error is a failure. An answer without an `agent` field or without an `error` field is malformed.

Each answer is matched by `requestId`; unrelated messages and non-JSON frames are ignored.
The adapter checks the answer's type and shape, and that a receipt has `kind: "agent"` and the requested key.
An `rpc_error` with a string error answers the request: a lookup, agent read, listing, or timeline read fails with it, a creation returns it as `{ receipt: null, error }`, and a message returns it as `{ accepted: false, error }`.
A message answer, an archive answer, or a timeline for another agent than the requested one fails the session with `Paseo answered for another agent.`, and a workspace archive, creation, or title answer for another workspace with `Paseo answered for another workspace.` An `agent_archived` without a string `archivedAt`, and an `archive_workspace_response` without exactly one of a string `archivedAt` and a string `error`, are malformed.
A timeline answer with an `error` string fails with `Paseo timeline read failed: <error>`, also for a missing agent. A timeline answer whose `hasOlder` is not `false` or whose `entries` is not a list fails with `Paseo sent an incomplete timeline of agent <id>.` A timeline read is never taken for fewer messages. `readTimelineEntries` has the same failures, and fails on a timeout with `Paseo did not answer fetch_agent_timeline_request within <timelineTimeoutMs> ms.`

The daemon answers the agent history from all live agents and all stored agents that are not internal, filtered by exact label values.
Without `all_providers`, it would hide agents of providers other than Claude, Codex, and OpenCode.
It omits an agent whose workspace or project record is missing, and deleted agents no longer exist. Any client can change an agent's labels.

Every failure is a thrown error with a fixed reason. The connection fails when it cannot open, closes, sends a malformed `server_info`, lacks `creationLifecycle`, or does not finish the handshake within `connectTimeoutMs`.
A lookup, agent read, listing, timeline read, creation, message, or archive fails on a timeout (`responseTimeoutMs`, or `createTimeoutMs` for a creation, a message, or an archive), a closed connection, a malformed answer, a receipt for another operation or an answer for another agent, or a lookup or timeline read error.
A lookup failure is never treated as absence.
The first failure closes the session, so a late answer cannot be taken for a later request. Later calls fail without sending.
A creation or message error has `sent: true` when the request was sent: its outcome is then unknown. `sent: false` means nothing was sent.

**Read-only session.** A [dry run](6-dispatch.md#the-dry-run) opens the session with `readOnly: { blocked }`. The session then sends, besides the handshake, only the five reads: `creation.subscribe.request` with `subscribe: false`, `fetch_agent_request`, `fetch_agent_history_request`, `fetch_agent_timeline_request`, and `fetch_workspaces_request` without `subscribe` and `sync` (`isPaseoRead`). It blocks `archive_agent_request`, `archive_workspace_request`, `workspace.create.request`, and `workspace.title.set.request` like every other write. Every other request, also a type that the adapter gains later, is not sent: the call gives its type to `blocked` and fails with `A read-only Paseo session does not send <type>.` and `sent: false`. The session stays open for reads.

### Stored records

`paseoHome(env, home)` is `YADA_PASEO_HOME`, or else `<home>/.paseo`. Paseo 0.9.2 keeps each agent's record at `<paseoHome>/agents/<project directory>/<agentId>.json`, where the project directory derives from the agent's `cwd` (`agent/agent-storage.js`, `buildRecordPath`). The record's `config` keeps `systemPrompt`, but the daemon sends no `config` on the wire (`agent/agent-projections.js`, `toAgentPayload` and `buildStoredAgentPayload`).
`readStoredSystemPrompt(paseoHome, agentId)` looks for `<agentId>.json` in each directory below `agents`, in name order, and gives the first non-empty `config.systemPrompt`. It gives `null` when no record or no prompt exists. A missing `agents` directory, or a record that is not JSON, fails the read.

## Reproducible checks

```sh
npm run test:paseo-contract
```

[test/contracts/paseo.test.mjs](../test/contracts/paseo.test.mjs) runs checks against installed code, using temporary receipt directories and fake agent callbacks.
Apart from the opt-in check below, it makes no network calls, launches no processes for agents, and requires no credentials.
It also checks that a live snapshot carries `model`, `thinkingOptionId`, and `lastUsage`, and a stored one only the first two. It checks that a timeline entry needs its `timestamp` string. It checks that `readStoredSystemPrompt` reads the system prompt from a record that Paseo's `AgentStorage` writes. It covers version, wire fields, the explicit title, replay, conflicting input and a conflicting title, concurrent creation, uncertain prompt failure, reconstructed-service recovery, safe pre-creation failure, absent/corrupt receipts, legacy-path rejection, the agent read request, and the snapshot of a stored agent that was running.
It parses a creation message with `env` with the installed schema, runs it through the creation service, where another `env` under the same key is a key conflict and no receipt file holds the environment's text. It also parses the adapter's message, timeline, archive, workspace listing, and unarchived agent listing requests with the installed schemas, and the two archive answers, checks that Paseo keeps a text without surrounding whitespace byte-identical, and runs `MessageReceipts` in a temporary directory: a repeat after completion is not delivered, also after a new instance over the same directory; a changed text is `agent_request_key_conflict`; and a send that never completed makes its repeat `agent_request_outcome_unknown` without a delivery.
It runs `archiveAgentCommand` against fake dependencies: a second archive keeps the first `archivedAt`, and a missing agent fails with `Agent not found: <id>`. It runs `archiveWorkspaceContents` against fake dependencies to show that a workspace archive archives every unarchived agent in the workspace, whatever its labels. It runs `archiveByScope` on a `local_checkout` record of a temporary directory, as [hub mode](21-hub-mode.md#run-limits-and-archives) archives a role agent's record: the agent and the record are archived, no directory is removed, and the directory's file stays. It checks that the snapshot schema requires `createdAt` and `lastUserMessageAt`, the latter as a string or `null`, and that `worktreeSlug` gives Paseo's `slugify` of a YADA branch.
It parses the creation message of a [role agent](18-event-input.md#starting-a-role-agent) with the installed schema: the top-level `workspaceId` of its [issue's workspace](21-hub-mode.md#the-workspace-of-an-issue), no `worktree`, the worktree's directory as `config.cwd`, the role prompt as `config.systemPrompt`, and the hub tool that `validateToolPolicyServers` accepts. It parses the issue's workspace creation and its title with the installed `WorkspaceCreateRequestSchema` and `WorkspaceTitleSetRequestSchema`. For a temporary repository and Paseo home, `worktreePath` of the workspace branch must equal the installed `computeWorktreePath` of its `worktreeSlug`, with the installed `deriveWorktreeProjectHash` as its hash. Through the creation service, a repeat of a role creation under the same key with another first message and base is `agent_request_key_conflict`, and its `createAgent`, which creates the worktree, does not run again.
It parses a creation config with [`hubMcpConfig`](18-event-input.md#the-hub-tool)'s stdio server and preapproval with the installed schema, checks with `validateToolPolicyServers` that the daemon accepts the preapproval only with its server, and with `applyClaudeToolPolicy` that Claude gets the allowed tool `mcp__hub__finish_execution`.
Reconstructed-service checks simulate lost in-memory state; they do not kill the live daemon.

One more check is skipped unless `YADA_PASEO_LIVE_URL` names a running daemon, for example `YADA_PASEO_LIVE_URL=ws://127.0.0.1:6767/ws npm run test:paseo-contract`.
It runs the YADA adapter against that daemon through the read-only session of a dry run: the handshake, a creation lookup of a random key and an agent read of a random ID that must answer null, a timeline read of a random ID that must fail with `Agent not found`, a listing by a random label that must be empty, the listing of every active workspace, and the listing of every unarchived agent. The session must block none of these reads.
Verify the read-only contract on the target daemon before allowing writes.

The command is separate from `npm test`, which runs YADA's implementation tests without Paseo installed.
No npm dependency was added to YADA.
The contract command requires an existing installation and fails if it is missing or its client, protocol, or server version differs from 0.9.2.
`PASEO_PACKAGE_ROOT` can specify the directory containing those three installed packages.
Its default on this host is `/opt/paseo/lib/node_modules/@getpaseo/cli/node_modules/@getpaseo`.
A passing version check identifies the package version, not a cryptographic source identity.

Source locations below are relative to that package root:

| Source | Evidence |
| --- | --- |
| `protocol/dist/messages.js` | Creation requests, receipts, agent snapshots, timeline and live-event schemas |
| `client/dist/index.js` and `index.d.ts` | Public client fields and mapping to daemon requests |
| `client/dist/creation/index.js` | Replay, reconnect observation, and legacy fallback |
| `client/dist/daemon-client.js` | Feature handshake and creation lookup protocol |
| `server/dist/server/server/creation/index.js` | Persistent identity, request conflicts, and uncertain outcomes |
| `server/dist/server/server/atomic-file.js` | Receipt-file replacement without fsync |
| `server/dist/server/server/session.js` | Wire handlers, request fingerprint inputs (`createRequestedAgent`), the agent environment and the placement of a creation without a worktree (`createSessionAgent`, `resolveSessionCreateAgentIntent`), agent ID resolution, the archive handlers, and the agent history entries |
| `server/dist/server/server/agent/create-agent-lifecycle-dispatch.js` | `createWorktreeForRequest`: no worktree without a target, and a branch-off worktree from `base` |
| `server/dist/server/server/agent/create-agent/intent.js` | `resolveCreateAgentIntent`: a named workspace, the caller's, or a created one |
| `server/dist/server/server/session/workspace-provisioning/workspace-provisioning-service.js` | `createWorkspaceForDirectory`: the new workspace record for a creation's `cwd` |
| `server/dist/server/server/agent/agent-projections.js` | Live and stored agent snapshots |
| `server/dist/server/server/agent/agent-prompt.js` | Initial prompt startup acknowledgement, and a message's unarchive, load, run replacement, and 60-second start wait |
| `server/dist/server/server/message-receipts/index.js` | Message receipt files, their fingerprint, and the conflict and unknown-outcome errors |
| `server/dist/server/server/agent/agent-manager.js` | The submitted message in the timeline with `updatedAt` and `lastUserMessageAt`, `updatedAt` on each live stream event, and the timeline rebuilt from provider history |
| `server/dist/server/server/agent/timeline-projection.js` | The complete tail page with `limit: 0` |
| `server/dist/server/server/agent/agent-loading.js` | Loading a stored agent for a timeline read without a turn |
| `server/dist/server/server/agent/lifecycle-command.js` | `archiveAgentCommand`: cancelling a loaded agent's run, the stored agent's `archivedAt`, the repeated archive, and the missing agent |
| `server/dist/server/server/workspace-archive-service.js` | `archiveByScope`: every agent of the workspace archived, the record archived, and the directory removed only for an unreferenced Paseo-owned worktree |
| `server/dist/server/utils/worktree.js` | `computeWorktreePath` and `deriveWorktreeProjectHash`: the directory of a new worktree; `deletePaseoWorktree`: `git worktree remove --force` and the refusal of a path outside the worktrees root |
| `server/dist/server/server/workspace-registry-model.js` | The placement of a created worktree and its checkout in descriptors |
| `server/dist/server/server/workspace-directory.js` | The active workspaces of `fetch_workspaces_request` and their paging |
| `protocol/dist/branch-slug.js` | `slugify`, the worktree directory name of a new branch |
| `server/dist/server/server/agent/providers/claude/agent.js` | Claude instruction mapping |
| `server/dist/server/server/agent/providers/codex-app-server-agent.js` | Codex instruction mapping |
