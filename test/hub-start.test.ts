import assert from "node:assert/strict";
import test from "node:test";
import type { RoleEvent } from "../src/events.ts";
import { derivedAgentId, derivedMessageId } from "../src/request.ts";
import { roleCreation, roleKey, roleMessage } from "../src/role-start.ts";
import type { ProjectConfiguration } from "../src/startup.ts";

// The pure start plan of the hub pass (Book chapter 21, "Read, decide, execute"): data in, data out, with no adapter, no Paseo, no
// directory, and no clock. The module loads inside the tests, as it did while they were marked todo.
const plan = () => import("../src/hub-start.ts");

const author = { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 };
const reviewer = { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 };
const role = { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" };
const configuration: ProjectConfiguration = {
  github: { repository: "example/one", project: 7 }, owner: "alice", admitters: [],
  dispatch: {
    checkout: "/srv/one", baseBranch: "main", agentLogin: "example-author", decisionsKeyFile: "/srv/keys/decisions.key", hub: true,
    roles: { Product: role, Architect: role, Worker: role, Reviewer: role, Fixer: role, Documenter: role }, githubApps: { author, reviewer },
  },
};
const event = (roleName: RoleEvent["role"], id: string, item: RoleEvent["item"]): RoleEvent => ({
  role: roleName, id, issue: 1, kind: "issue_comment_created", createdAt: "2026-10-11T00:00:00Z", author: "alice", url: `https://github.test/issues/1#${id}`, item,
});
const issueItem = { type: "issue", number: 1, url: "https://github.test/issues/1", title: "One", body: "Body of one", author: "alice" } as RoleEvent["item"];
const prItem = { type: "pull_request", number: 5, url: "https://github.test/pull/5", title: "PR 5", body: "ST-1 of #1", author: "example-author[bot]" } as RoleEvent["item"];
const first = { itemText: true, context: "Context from YADA." };
const workspace = {
  idempotencyKey: "k", workspaceId: "wks_0123456789abcdef", cwd: "/srv/one", refName: "origin/main", branchName: "yada/workspace-1", worktreeSlug: "yada-workspace-1",
};

test("a message plan: the keyed message of roleMessage, with no guard for GitHub Apps", async () => {
  const { startPlan } = await plan();
  const pm = event("Product", "IC_again", issueItem);
  const key = roleKey("example/one", "Product", "IC_again");
  const shown = startPlan({ type: "message", repository: "example/one", issue: 1, event: pm, key, agentId: "agent-1", first, guard: null });
  assert.deepEqual(shown, {
    type: "message", key, message: roleMessage("example/one", pm, "agent-1", first),
    identity: { issue: 1, role: "Product", operationId: key, agentId: "agent-1", messageId: derivedMessageId(key), eventId: "IC_again" },
  });
});

test("a message plan in login mode names the guard's worktree, or refuses without one with the released reason", async () => {
  const { startPlan } = await plan();
  const pm = event("Product", "IC_again", issueItem);
  const key = roleKey("example/one", "Product", "IC_again");
  const facts = { type: "message" as const, repository: "example/one", issue: 1, event: pm, key, agentId: "agent-1", first };
  assert.equal((startPlan({ ...facts, guard: { workspaceId: "wks_1", directory: "/w/one" } }) as any).guard, "/w/one");
  assert.equal((startPlan({ ...facts, guard: { workspaceId: "wks_1", directory: "/w/one" } }) as any).refused, undefined);
  assert.equal((startPlan({ ...facts, guard: { workspaceId: "wks_1", directory: null } }) as any).refused,
    "Paseo lists no worktree of the workspace wks_1 of issue #1, so YADA cannot install the Bash guard for agent agent-1.");
});

test("a creation plan: the identity, the workspace, and the checkout from data, and the creation of roleCreation for a directory", async () => {
  const { startPlan, startCreation } = await plan();
  for (const [started, checkout] of [
    [event("Worker", "IC_work", issueItem), { commit: "b".repeat(40) }],
    [event("Reviewer", "PR_5", prItem), { commit: "c".repeat(40), branch: "codex/pr-5" }],
  ] as const) {
    const key = roleKey("example/one", started.role, started.id);
    const facts = {
      type: "creation" as const, projectName: "widget", configuration, issue: 1, event: started, key, prompt: "The role prompt", root: "/opt/yada", path: "/usr/bin",
      first, workspace, title: "WIDGET #1", base: "b".repeat(40), listed: false, directory: "/w/yada-workspace-1", keep: null, branches: [],
      head: started.role === "Reviewer" ? { commit: "c".repeat(40), branch: "codex/pr-5" } : null,
    };
    const shown = startPlan(facts);
    assert.equal(shown.type, "creation");
    const built = roleCreation({
      projectName: "widget", configuration, issue: 1, event: started, prompt: "The role prompt", root: "/opt/yada", path: "/usr/bin", base: "b".repeat(40),
      workspace: { id: workspace.workspaceId, directory: "/w/other" }, first,
    });
    assert.ok(!(built instanceof Error));
    assert.deepEqual(startCreation(shown as any, "/w/other"), built);
    assert.deepEqual((shown as any).identity, {
      issue: 1, role: started.role, operationId: key, agentId: derivedAgentId(key), title: built.title, eventId: started.id, workspaceId: workspace.workspaceId,
    });
    assert.deepEqual((shown as any).checkout, checkout);
    // The same facts give the same plan.
    assert.deepEqual(startPlan(facts), shown);
  }
});
