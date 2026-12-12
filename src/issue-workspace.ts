import { createHash } from "node:crypto";
import type { EventItem, ItemFacts, Role } from "./events.ts";
import type { WorkspaceCreation } from "./paseo.ts";
import { worktreeSlug } from "./worktree-slug.ts";

// The Paseo workspace of an issue (Book chapter 21): every role agent of one admitted issue starts in it, one at a time, on the commit
// that its step needs. Its identity derives from the project and the issue number, so a pass finds it after any restart and never
// creates a second one. A sub-issue is an issue of its own and has its own workspace.

// The key of the workspace's keyed creation in Paseo.
export function workspaceKey(repository: string, issue: number): string {
  return createHash("sha256").update(JSON.stringify(["yada.workspace.v1", repository, issue])).digest("hex");
}

// The workspace ID that YADA gives Paseo for the issue: wks_ and the first 16 hex digits of its key, the form that Paseo accepts.
export function issueWorkspaceId(repository: string, issue: number): string {
  return `wks_${workspaceKey(repository, issue).slice(0, 16)}`;
}

// The branch of the workspace's worktree. Each agent makes its own branches in the worktree.
export function workspaceBranch(issue: number): string {
  return `yada/workspace-${issue}`;
}

// The branch that keeps an earlier agent's work in the issue's worktree (Book chapter 21, "Kept work"). The kept commit names it, so
// other work never moves an existing kept branch.
export function keptBranch(issue: number, commit: string): string {
  return `yada/kept/issue-${issue}-${commit.slice(0, 12)}`;
}

// The workspace's keyed creation: a Paseo worktree of dispatch.checkout on the workspace branch, off origin's base branch, which the
// pass fetched right before. The request holds nothing that changes between passes, so a repeat matches its receipt.
export function issueWorkspace(
  configuration: Readonly<{ github: Readonly<{ repository: string }>; dispatch: Readonly<{ checkout: string; baseBranch: string }> | null }>, issue: number,
): WorkspaceCreation {
  const { repository } = configuration.github;
  const { checkout, baseBranch } = configuration.dispatch!;
  const branchName = workspaceBranch(issue);
  return {
    idempotencyKey: workspaceKey(repository, issue), workspaceId: issueWorkspaceId(repository, issue),
    cwd: checkout, refName: `origin/${baseBranch}`, branchName, worktreeSlug: worktreeSlug(branchName),
  };
}

// The audit workspace of an issue (Book chapter 23): the audit stage creates it only when Paseo no longer lists the issue's workspace,
// which it archived before the audit. It has its own key and ID, because the archived workspace keeps its key's receipt in Paseo.
export function auditWorkspaceKey(repository: string, issue: number): string {
  return createHash("sha256").update(JSON.stringify(["yada.audit-workspace.v1", repository, issue])).digest("hex");
}

export function auditWorkspaceId(repository: string, issue: number): string {
  return `wks_${auditWorkspaceKey(repository, issue).slice(0, 16)}`;
}

// The audit workspace's keyed creation: a Paseo worktree of dispatch.checkout on the branch yada/audit-<issue>, off origin's base
// branch.
export function auditWorkspace(
  configuration: Readonly<{ github: Readonly<{ repository: string }>; dispatch: Readonly<{ checkout: string; baseBranch: string }> | null }>, issue: number,
): WorkspaceCreation {
  const { repository } = configuration.github;
  const { checkout, baseBranch } = configuration.dispatch!;
  const branchName = `yada/audit-${issue}`;
  return {
    idempotencyKey: auditWorkspaceKey(repository, issue), workspaceId: auditWorkspaceId(repository, issue),
    cwd: checkout, refName: `origin/${baseBranch}`, branchName, worktreeSlug: worktreeSlug(branchName),
  };
}

// A title of at most this many characters, after its runs of white space became one space.
const shortLimit = 40;

function short(text: string): string {
  const characters = Array.from(text.replace(/\s+/g, " ").trim());
  return characters.length <= shortLimit ? characters.join("") : `${characters.slice(0, shortLimit - 1).join("")}…`;
}

// The workspace title: "<PROJECT> #<issue> · <short title>". A sub-issue's description starts with YADA's subtask marker, which names
// its parent and its subtask: "<PROJECT> #<parent> / ST-n · <short subtask title>", where the subtask title is the part of the child's
// title after "/ ST-n: ", or its whole title without it.
export function workspaceTitle(projectName: string, item: Pick<ItemFacts, "number" | "title" | "body">): string {
  const project = projectName.toUpperCase();
  const marker = /^<!-- yada-subtask:v2 (\{.*?\}) -->/.exec(item.body);
  const subtask = marker === null ? null : parsed(marker[1]);
  if (subtask === null) return `${project} #${item.number} · ${short(item.title)}`;
  const separator = ` / ${subtask.st}: `;
  const at = item.title.indexOf(separator);
  return `${project} #${subtask.parent} / ${subtask.st} · ${short(at < 0 ? item.title : item.title.slice(at + separator.length))}`;
}

function parsed(text: string): Readonly<{ parent: number; st: string }> | null {
  try {
    const { parent, st } = JSON.parse(text);
    return Number.isSafeInteger(parent) && typeof st === "string" && /^ST-\d+$/.test(st) ? { parent, st } : null;
  } catch {
    return null;
  }
}

// An agent's title: "<PROJECT> #<issue> <Role>", with the admitted issue also for an event on one of its pull requests, and the closed
// issue for the Auditor.
export function agentTitle(projectName: string, issue: number, role: Role | "Auditor"): string {
  return `${projectName.toUpperCase()} #${issue} ${role}`;
}

// The commit that a start puts the issue's worktree on: the newest base for Product, the Architect, the Worker, and the Documenter, and
// the pull request's head for the Reviewer and the Fixer of an event on a pull request.
export type StartCommit = Readonly<{ kind: "base" }> | Readonly<{ kind: "head"; pullRequest: number }>;

export function startCommit(event: Readonly<{ role: Role; item: Pick<EventItem, "type" | "number"> }>): StartCommit {
  const onHead = (event.role === "Reviewer" || event.role === "Fixer") && event.item.type === "pull_request";
  return onHead ? { kind: "head", pullRequest: event.item.number } : { kind: "base" };
}
