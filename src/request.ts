import { createHash } from "node:crypto";

// Startup selects only Product or Architect. The delivery roles follow an approved single-task plan (#17).
export type Role = "Product" | "Architect" | "Worker" | "Reviewer" | "Fixer" | "Documenter";
export type IssueScope = Readonly<{ id: string; title: string; body: string }>;
// The current issue text with its complete body versions, in any order. author is the login that created the issue, absent for a
// deleted account.
export type IssueHistory = IssueScope & Readonly<{
  author?: string;
  edits: readonly Readonly<{ editedAt: string; diff: string | null; editor?: string | null }>[];
}>;

// Names the version 5 UUIDs that YADA derives. Changing it changes every agent and message ID.
const identityNamespace = "87ab7d6b-ac43-44fb-8624-1c2a72ee8a69";

// RFC 4122 version 5: the SHA-1 digest of the namespace and the name, with the version and variant bits set.
export function uuidV5(namespace: string, name: string): string {
  const hash = createHash("sha1").update(Buffer.from(namespace.replaceAll("-", ""), "hex")).update(name, "utf8").digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// The agent ID that YADA derives from an operation key. Every created agent has the ID of its operation's key.
export function derivedAgentId(operationId: string): string {
  return uuidV5(identityNamespace, `agent:${operationId}`);
}

// The ID of an agent's initial prompt that YADA derives from an operation key.
export function derivedMessageId(operationId: string): string {
  return uuidV5(identityNamespace, `message:${operationId}`);
}

// YADA's own description of an issue that it created (Book chapter 22, "Briefs"): the newest body version whose editor is the agent
// login, with or without [bot], or the body of an issue that nobody edited. The reason instead when the history has no such version, or
// GitHub deleted it, so that another account's edit never becomes the brief. With at, only the versions at or before that time count.
export function ownedBody(issue: IssueHistory, login: string, at?: string): Readonly<{ body: string }> | Readonly<{ reason: string }> {
  if (issue.edits.length === 0) return { body: issue.body };
  const version = [...issue.edits].sort((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt))
    .find((edit) => (edit.editor === login || edit.editor === `${login}[bot]`) && (at === undefined || Date.parse(edit.editedAt) <= Date.parse(at)));
  if (!version) return { reason: `The issue's edit history has no body version by ${login}.` };
  if (version.diff === null) return { reason: `The newest body version by ${login} was deleted from the issue edit history.` };
  return { body: version.diff };
}

