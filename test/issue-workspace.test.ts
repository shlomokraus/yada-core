import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

// The Paseo workspace of each issue (Book chapter 21): its derived identity, its title, the agent titles, and the commit that each
// role's start puts its worktree on. The module loads inside the tests, as it did while they were marked todo.
const workspaces = () => import("../src/issue-workspace.ts") as Promise<Record<string, any>>;

test("the workspace of an issue derives from the project and the issue number: a restart finds the same one, and each issue has its own", async () => {
  const { workspaceKey, issueWorkspaceId, workspaceBranch } = await workspaces();
  const key = createHash("sha256").update(JSON.stringify(["yada.workspace.v1", "example-org/widget-app", 1678])).digest("hex");
  assert.equal(workspaceKey("example-org/widget-app", 1678), key);
  assert.equal(issueWorkspaceId("example-org/widget-app", 1678), `wks_${key.slice(0, 16)}`);
  assert.match(issueWorkspaceId("example-org/widget-app", 1678), /^wks_[a-f0-9]{16}$/);
  assert.equal(issueWorkspaceId("example-org/widget-app", 1678), issueWorkspaceId("example-org/widget-app", 1678));
  // Two parallel sub-issues get two workspaces, and the same number in another project another one.
  assert.notEqual(issueWorkspaceId("example-org/widget-app", 1680), issueWorkspaceId("example-org/widget-app", 1681));
  assert.notEqual(issueWorkspaceId("example-org/automation", 1678), issueWorkspaceId("example-org/widget-app", 1678));
  assert.equal(workspaceBranch(1678), "yada/workspace-1678");
});

test("the workspace creation is the issue's worktree of the checkout, branched off origin's base branch, with the derived key and ID", async () => {
  const { issueWorkspace, issueWorkspaceId, workspaceKey } = await workspaces();
  const dispatch = { checkout: "/srv/widget", baseBranch: "main" };
  assert.deepEqual(issueWorkspace({ github: { repository: "example-org/widget-app" }, dispatch }, 1678), {
    idempotencyKey: workspaceKey("example-org/widget-app", 1678), workspaceId: issueWorkspaceId("example-org/widget-app", 1678),
    cwd: "/srv/widget", refName: "origin/main", branchName: "yada/workspace-1678", worktreeSlug: "yada-workspace-1678",
  });
});

test("the audit workspace of an issue whose own workspace is gone derives from the project and the issue, and is a new worktree of the checkout", async () => {
  const { auditWorkspace, auditWorkspaceId, issueWorkspaceId } = await workspaces();
  const key = createHash("sha256").update(JSON.stringify(["yada.audit-workspace.v1", "example-org/widget-app", 1731])).digest("hex");
  assert.equal(auditWorkspaceId("example-org/widget-app", 1731), `wks_${key.slice(0, 16)}`);
  // Another ID than the issue's own workspace, which Paseo archived, and one for each project and issue.
  assert.notEqual(auditWorkspaceId("example-org/widget-app", 1731), issueWorkspaceId("example-org/widget-app", 1731));
  assert.notEqual(auditWorkspaceId("example-org/widget-app", 1732), auditWorkspaceId("example-org/widget-app", 1731));
  assert.notEqual(auditWorkspaceId("example-org/automation", 1731), auditWorkspaceId("example-org/widget-app", 1731));
  const dispatch = { checkout: "/srv/widget", baseBranch: "main" };
  assert.deepEqual(auditWorkspace({ github: { repository: "example-org/widget-app" }, dispatch }, 1731), {
    idempotencyKey: key, workspaceId: `wks_${key.slice(0, 16)}`, cwd: "/srv/widget", refName: "origin/main", branchName: "yada/audit-1731", worktreeSlug: "yada-audit-1731",
  });
});

test("an issue's workspace title is the project, the issue, and its short title, and a sub-issue's names its parent and subtask", async () => {
  const { workspaceTitle } = await workspaces();
  assert.equal(workspaceTitle("widget", { number: 1678, title: "Desktop fix batch", body: "Fix them." }), "WIDGET #1678 · Desktop fix batch");
  // A sub-issue's description starts with YADA's subtask marker, and its title is the parent's title, the subtask, and its own title.
  const child = {
    number: 1680, title: "Desktop fix batch / ST-2: Featured image",
    body: '<!-- yada-subtask:v2 {"parent":1678,"plan":42,"st":"ST-2"} -->\nShow the featured image.\n\nPlan: https://github.test/plan, revision 1 of #1678.',
  };
  assert.equal(workspaceTitle("widget", child), "WIDGET #1678 / ST-2 · Featured image");
  // A long title is cut to 40 characters with an ellipsis, and its runs of white space are one space.
  const long = { number: 7, title: "  A very   long title that goes on and on past the limit  ", body: "" };
  assert.equal(workspaceTitle("yada", long), "YADA #7 · A very long title that goes on and on p…");
  assert.equal(Array.from(workspaceTitle("yada", long).split(" · ")[1]).length, 40);
  // A sub-issue whose title lacks its subtask keeps its whole title.
  assert.equal(workspaceTitle("widget", { ...child, title: "Featured image" }), "WIDGET #1678 / ST-2 · Featured image");
});

test("an agent's title is the project, its issue, and its role", async () => {
  const { agentTitle } = await workspaces();
  assert.equal(agentTitle("widget", 1678, "Architect"), "WIDGET #1678 Architect");
  assert.equal(agentTitle("yada", 103, "Worker"), "YADA #103 Worker");
});

test("Product, the Architect, the Worker, and the Documenter start on the newest base, and the Reviewer and the Fixer on the pull request's head", async () => {
  const { startCommit } = await workspaces();
  const issue = { type: "issue", number: 1 };
  const pull = { type: "pull_request", number: 5 };
  for (const role of ["Product", "Architect", "Worker", "Documenter"]) {
    assert.deepEqual(startCommit({ role, item: issue }), { kind: "base" });
    assert.deepEqual(startCommit({ role, item: pull }), { kind: "base" });
  }
  for (const role of ["Reviewer", "Fixer"]) assert.deepEqual(startCommit({ role, item: pull }), { kind: "head", pullRequest: 5 });
  // A Reviewer command on an issue has no pull request: it gets the base.
  assert.deepEqual(startCommit({ role: "Reviewer", item: issue }), { kind: "base" });
});

test("the kept branch of an earlier agent's work names its issue and the first 12 digits of the kept commit", async () => {
  const { keptBranch } = await workspaces();
  assert.equal(keptBranch(1942, "2f2b9e8d0c1a7b6e5f4d3c2b1a0918273645abcd"), "yada/kept/issue-1942-2f2b9e8d0c1a");
});
