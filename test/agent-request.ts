import { createHash } from "node:crypto";
import { derivedAgentId, derivedMessageId } from "../src/request.ts";
import type { IssueScope, Role } from "../src/request.ts";

// Agent identities for tests: an operation key with the agent ID and the message ID that YADA derives from it, for one role of one
// issue. The tests of the archive stage, the run rules, the judgments, and the split stage build their agents and comments from them.
export type RequestTarget = Readonly<{ repository: string; project: number; owner: string; issue: number; answerLogin?: string }>;
export type AgentRequest = Readonly<{
  operationId: string; agentId: string; clientMessageId: string; target: RequestTarget; role: Role; scope: IssueScope; scopeRevision: string;
  baseCommit: string | null; systemPrompt: string;
}>;

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function operationKey(repository: string, issue: number, role: Role, scopeRevision: string): string {
  return digest(["yada.operation.v1", repository, issue, role, scopeRevision]);
}

export function retryKey(earlierOperationId: string, answerCommentId: string): string {
  return digest(["yada.operation.v1.retry", earlierOperationId, answerCommentId]);
}

// The first identity of an issue's role, keyed by the issue text.
export function createRequest(target: RequestTarget, role: Role, scope: IssueScope, systemPrompt: string, baseCommit: string | null): AgentRequest {
  const snapshot = { id: scope.id, title: scope.title, body: scope.body };
  const scopeRevision = `sha256:${digest(snapshot)}`;
  return successorRequest({ target, scope: snapshot, scopeRevision, baseCommit }, role, operationKey(target.repository, target.issue, role, scopeRevision), systemPrompt);
}

// A later identity of the same issue, with its own key.
export function successorRequest(
  earlier: Pick<AgentRequest, "target" | "scope" | "scopeRevision" | "baseCommit">, role: Role, operationId: string, systemPrompt: string, _inputs?: unknown,
): AgentRequest {
  const { target, scope, scopeRevision, baseCommit } = earlier;
  return { operationId, agentId: derivedAgentId(operationId), clientMessageId: derivedMessageId(operationId), target, role, scope, scopeRevision, baseCommit, systemPrompt };
}
