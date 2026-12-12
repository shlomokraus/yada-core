import type { Role } from "./request.ts";

// An agent that a later started operation of its chain retired, with the issue of the operation that it ran.
export type RetiredAgent = Readonly<{ issue: number; agentId: string }>;

// The new branch of an operation's creation, from which Paseo names the operation's worktree.
export function branchName(issue: number, role: Role, operationId: string): string {
  return `yada/${issue}-${role.toLowerCase()}-${operationId.slice(0, 12)}`;
}

