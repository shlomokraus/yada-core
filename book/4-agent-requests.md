# 4. Agent identities and the issue history

YADA derives each agent's ID and each first message's ID from an operation key, so that every pass derives the same IDs again and Paseo's receipts match a repeat.
It reads an issue's edit history only to find YADA's own description of a sub-issue.
[src/request.ts](../src/request.ts) holds the roles, the derived identities, and `ownedBody`. [test/request.test.ts](../test/request.test.ts) tests them. [test/agent-request.ts](../test/agent-request.ts) is a test helper: it builds operation keys and the derived identities of one role of one issue for the tests of the archive stage, the run rules, the judgments, the split stage, and the dry run.

## Roles

`Role` is Product, Architect, Worker, Reviewer, Fixer, or Documenter. The [role events](19-role-events.md) start these roles in hub mode. The Auditor is YADA's own role outside the flow ([chapter 23](23-auditor.md)).

## Derived identities

- `derivedAgentId(operationId)`: the version 5 UUID of the name `agent:<operationId>` in YADA's namespace `87ab7d6b-ac43-44fb-8624-1c2a72ee8a69`. Every agent that YADA creates has the ID of its operation's key.
- `derivedMessageId(operationId)`: the version 5 UUID of `message:<operationId>` in the same namespace, the ID of the agent's first message.

`uuidV5(namespace, name)` follows RFC 4122 version 5: the SHA-1 digest of the namespace and the name, with the version and variant bits set. Changing the namespace changes every agent and message ID.
The operation key of a role agent of hub mode is its event's key ([starting a role agent](18-event-input.md#starting-a-role-agent)). The same key always gives the same two identities.

## The issue history

`readIssue(connection, repository, number)` in [src/github.ts](../src/github.ts) reads the issue's node ID, current title and body, its author's login, and its body edits with their editors (`userContentEdits`) through one GraphQL query. It reads no title changes. It fails, and never gives a shorter history, in these cases:

| Case | Reason |
| --- | --- |
| More than 100 body edits | `Issue <owner/repo>#<n> has more than 100 body edits. Its edit history is unknown.` |
| Missing or malformed issue data | `Cannot read complete issue <owner/repo>#<n>.` |

`ownedBody(issue, login, at)` in [src/request.ts](../src/request.ts) gives YADA's own description of an issue that it created: the newest body version whose editor is `login`, with or without `[bot]`, or the body of an issue that nobody edited. With `at`, only the versions at or before that time count. It gives a reason instead when the history has no such version, `The issue's edit history has no body version by <login>.`, or when GitHub deleted that version, `The newest body version by <login> was deleted from the issue edit history.` So another account's edit never becomes the brief.
Hub mode reads an issue's history only for a sub-issue's description in a command's [brief](22-flow.md#briefs): in the flow, and for the [context](18-event-input.md#the-context) of a start. This read is the exception E-3 of the [design principles](2-architecture.md#design-principles).
The admitted title and text of an issue come from its [admission record](22-flow.md#the-admission-record), not from its history. An edit after the record does not change them.
