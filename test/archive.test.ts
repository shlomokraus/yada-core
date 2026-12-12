import assert from "node:assert/strict";
import test from "node:test";
import * as archive from "../src/archive.ts";
import type { AgentState, WorkspaceState } from "../src/paseo.ts";
import { derivedAgentId } from "../src/request.ts";
import type { Role } from "../src/request.ts";
import type { HubProject } from "../src/hub-runner.ts";
import { createRequest, successorRequest } from "./agent-request.ts";
import type { AgentRequest } from "./agent-request.ts";

const repository = "example/one";
const checkout = "/srv/one";
const now = "2026-10-25T10:00:00.000Z";
const base = "0123456789abcdef0123456789abcdef01234567";
const target = (issue: number) => ({ repository, project: 7, owner: "alice", issue });
const scope = (issue: number) => ({ id: `I_${issue}`, title: `Issue ${issue}`, body: "Body" });
// The root request of an issue, and a later operation of it in the same scope.
const root = (issue: number, role: Role = "Product") => createRequest(target(issue), role, scope(issue), "Instructions", base);
const later = (earlier: AgentRequest, role: Role, key: string) => successorRequest(earlier, role, key, "Instructions", {});
const keyOf = (text: string) => text.padEnd(64, "0").slice(0, 64);

// An agent that YADA created for the request: its labels and its derived ID. Idle, unarchived, and in its own worktree by default.
function agent(request: AgentRequest, changes: Partial<AgentState> = {}, task?: string): AgentState {
  return {
    id: request.agentId,
    labels: {
      "yada.project": repository, "yada.issue": String(request.target.issue), "yada.key": request.operationId, ...task === undefined ? {} : { "yada.task": task },
    },
    status: "idle", activeTurnId: null, pendingPermissions: 0, lastError: null, updatedAt: "2026-10-25T09:00:00.000Z", archivedAt: null,
    workspaceId: `wks_${request.operationId.slice(0, 8)}`, ...changes,
  };
}
// The Paseo-owned worktree that the request's creation made under Paseo's worktrees root.
function worktree(request: AgentRequest, changes: Partial<WorkspaceState> = {}): WorkspaceState {
  const slug = `yada-${request.target.issue}-${request.role.toLowerCase()}-${request.operationId.slice(0, 12)}`;
  const directory = `/paseo/worktrees/h1/${slug}`;
  return {
    id: `wks_${request.operationId.slice(0, 8)}`, kind: "worktree", directory, slug, worktreeRoot: directory, paseoOwned: true, mainRepoRoot: checkout, ...changes,
  };
}
// The canonical checkout's workspace, where the lead's own sessions live.
const canonical: WorkspaceState = { id: "wks_canonical", kind: "local_checkout", directory: checkout, slug: null, worktreeRoot: checkout, paseoOwned: false, mainRepoRoot: null };
const lead: AgentState = {
  id: "11111111-2222-4333-8444-555555555555", labels: {}, status: "idle", activeTurnId: null, pendingPermissions: 0, lastError: null,
  updatedAt: "2026-10-25T09:00:00.000Z", archivedAt: null, workspaceId: "wks_canonical",
};

const product = root(1);
const architect = later(product, "Architect", keyOf("a1"));
const worker = later(product, "Worker", keyOf("b1"));
const reviewer = later(product, "Reviewer", keyOf("c1"));

const facts = { repository, checkout, now };
const listing = { type: "ListProjectAgents", labels: { "yada.project": repository } };

test("without retired agents or Done issues the stage reads nothing", () => {
  assert.deepEqual(archive.startArchive({ ...facts, retired: [], done: [] }), {
    state: { ...facts, retired: [], done: [], checkpoint: "Done", results: [], reason: null }, actions: [],
  });
});

test("the candidates are retired agents and the agents of Done issues that carry YADA's labels and derived ID and do not run", () => {
  const done = root(5, "Architect");
  const doneTask = later(done, "Worker", keyOf("f1"));
  const doneRunning = later(done, "Reviewer", keyOf("f2"));
  const unplaced = root(6);
  const forged = { ...agent(later(done, "Fixer", keyOf("f3"))), id: "99999999-9999-5999-8999-999999999999" };
  const retired = [{ issue: 1, agentId: product.agentId }, { issue: 1, agentId: architect.agentId }, { issue: 1, agentId: worker.agentId }, { issue: 3, agentId: lead.id }];
  const started = archive.startArchive({ ...facts, retired, done: [5] });
  assert.deepEqual(started.actions, [listing]);
  const agents = [
    agent(product), agent(architect, { status: "running", activeTurnId: "turn-1" }), agent(worker, { labels: { ...agent(worker).labels, "yada.issue": "4" } }),
    agent(done, { archivedAt: "2026-10-24T00:00:00.000Z" }), agent(doneTask, {}, "T-A"), agent(doneRunning, { pendingPermissions: 1 }), forged,
    agent(unplaced), lead, { ...agent(root(7)), labels: { ...agent(root(7)).labels, "yada.project": "example/two" } },
  ];
  const listed = archive.stepArchive(started.state, { type: "ProjectAgentsListed", agents });
  assert.deepEqual(listed, {
    state: {
      ...facts, retired, done: [5], checkpoint: "Inspect", workspaces: null, active: null,
      candidates: [
        { issue: 1, agentId: product.agentId, operationId: product.operationId, archived: false, workspaceId: agent(product).workspaceId },
        { issue: 5, agentId: done.agentId, operationId: done.operationId, archived: true, workspaceId: agent(done).workspaceId },
        { issue: 5, agentId: doneTask.agentId, operationId: doneTask.operationId, archived: false, workspaceId: agent(doneTask).workspaceId },
      ],
    },
    actions: [{ type: "ListWorkspaces" }, { type: "ListActiveAgents" }],
  });
});

// Runs the stage from its start over the inputs and returns the last transition.
function run(retired: readonly { issue: number; task?: string; agentId: string }[], done: readonly number[], ...inputs: unknown[]) {
  let transition = archive.startArchive({ ...facts, retired, done });
  for (const input of inputs) transition = archive.stepArchive(transition.state, input as never);
  return transition;
}

test("an unarchived candidate is archived first, then its own Paseo worktree; an archived one only gets its worktree archived", () => {
  const done = root(5);
  const listed = [agent(product), agent(done, { archivedAt: "2026-10-24T00:00:00.000Z" })];
  const inspected = run([{ issue: 1, agentId: product.agentId }], [5],
    { type: "ProjectAgentsListed", agents: listed },
    { type: "WorkspacesListed", workspaces: [worktree(product), worktree(done), canonical] },
    { type: "ActiveAgentsListed", agents: [agent(product), lead] });
  assert.equal(inspected.state.checkpoint, "Agent");
  assert.deepEqual(inspected.actions, [{ type: "ArchiveAgent", agentId: product.agentId }]);
  const agentArchived = archive.stepArchive(inspected.state, { type: "AgentArchiveAnswered", agentId: product.agentId, archivedAt: now, error: null });
  assert.deepEqual(agentArchived.actions, [{ type: "ArchiveWorkspace", workspaceId: worktree(product).id }]);
  const first = archive.stepArchive(agentArchived.state, { type: "WorkspaceArchiveAnswered", workspaceId: worktree(product).id, archivedAt: now, error: null });
  assert.deepEqual(first.actions, [{ type: "ArchiveWorkspace", workspaceId: worktree(done).id }]);
  const finished = archive.stepArchive(first.state, { type: "WorkspaceArchiveAnswered", workspaceId: worktree(done).id, archivedAt: now, error: null });
  assert.deepEqual(finished, {
    state: {
      ...facts, retired: [{ issue: 1, agentId: product.agentId }], done: [5], checkpoint: "Done", reason: null,
      results: [
        { issue: 1, agentId: product.agentId, operationId: product.operationId, workspaceId: worktree(product).id, result: "archived" },
        { issue: 5, agentId: done.agentId, operationId: done.operationId, workspaceId: worktree(done).id, result: "archived" },
      ],
    },
    actions: [],
  });
});

test("a pass after the archive sends nothing: an archived agent whose worktree is gone is not due", () => {
  const done = root(5);
  const finished = run([{ issue: 1, agentId: product.agentId }], [5],
    { type: "ProjectAgentsListed", agents: [agent(product, { archivedAt: now }), agent(done, { archivedAt: now })] },
    { type: "WorkspacesListed", workspaces: [canonical] },
    { type: "ActiveAgentsListed", agents: [lead] });
  assert.deepEqual(finished.actions, []);
  assert.deepEqual(finished.state.checkpoint === "Done" && finished.state.results, []);
});

test("only a Paseo-owned worktree of the checkout under the operation's derived slug, with no other agent in it, is archived with the agent", () => {
  const cases: [string, Partial<WorkspaceState> | null, AgentState[]][] = [
    ["the canonical checkout", { kind: "local_checkout", paseoOwned: false, mainRepoRoot: null, directory: checkout, worktreeRoot: checkout, slug: null }, []],
    ["a worktree of another checkout", { mainRepoRoot: "/srv/two" }, []],
    ["a worktree that Paseo does not own", { paseoOwned: false }, []],
    ["another slug", { slug: "yada-1-product-ffffffffffff" }, []],
    ["a workspace in a subdirectory", { directory: "/paseo/worktrees/h1/elsewhere" }, []],
    ["a workspace that also holds the lead's session", {}, [{ ...lead, workspaceId: worktree(product).id }]],
    ["a workspace that is gone", null, []],
  ];
  for (const [name, changes, others] of cases) {
    const workspaces = changes === null ? [canonical] : [worktree(product, changes)];
    const inspected = run([{ issue: 1, agentId: product.agentId }], [],
      { type: "ProjectAgentsListed", agents: [agent(product)] },
      { type: "WorkspacesListed", workspaces },
      { type: "ActiveAgentsListed", agents: [agent(product), ...others] });
    assert.deepEqual(inspected.actions, [{ type: "ArchiveAgent", agentId: product.agentId }], name);
    const archived = archive.stepArchive(inspected.state, { type: "AgentArchiveAnswered", agentId: product.agentId, archivedAt: now, error: null });
    assert.deepEqual(archived.actions, [], name);
    assert.deepEqual(archived.state.checkpoint === "Done" && archived.state.results,
      [{ issue: 1, agentId: product.agentId, operationId: product.operationId, workspaceId: null, result: "archived" }], name);
  }
  // An agent without a workspace is archived alone.
  const alone = run([{ issue: 1, agentId: product.agentId }], [],
    { type: "ProjectAgentsListed", agents: [agent(product, { workspaceId: null })] },
    { type: "WorkspacesListed", workspaces: [worktree(product)] },
    { type: "ActiveAgentsListed", agents: [agent(product, { workspaceId: null })] });
  assert.deepEqual(alone.actions, [{ type: "ArchiveAgent", agentId: product.agentId }]);
});

test("the fresh listing of unarchived agents decides last: a candidate that runs again is skipped, and one archived meanwhile gets only its worktree", () => {
  const done = root(5);
  const inspected = run([{ issue: 1, agentId: product.agentId }], [5],
    { type: "ProjectAgentsListed", agents: [agent(product), agent(done)] },
    { type: "WorkspacesListed", workspaces: [worktree(product), worktree(done)] },
    { type: "ActiveAgentsListed", agents: [agent(product, { status: "running", activeTurnId: "turn-2" })] });
  assert.deepEqual(inspected.actions, [{ type: "ArchiveWorkspace", workspaceId: worktree(done).id }]);
});

test("a refused or unanswered archive is failed with its reason, skips that agent's worktree, and the next one is archived", () => {
  const done = root(5);
  const other = later(done, "Architect", keyOf("g1"));
  const listed = [agent(product), agent(done), agent(other)];
  const workspaces = [worktree(product), worktree(done), worktree(other)];
  const inspected = run([{ issue: 1, agentId: product.agentId }], [5],
    { type: "ProjectAgentsListed", agents: listed }, { type: "WorkspacesListed", workspaces }, { type: "ActiveAgentsListed", agents: listed });
  const refused = archive.stepArchive(inspected.state, { type: "AgentArchiveAnswered", agentId: product.agentId, archivedAt: null, error: "Request failed: boom" });
  assert.deepEqual(refused.actions, [{ type: "ArchiveAgent", agentId: done.agentId }]);
  const unanswered = archive.stepArchive(refused.state, { type: "AgentArchiveFailed", agentId: done.agentId, reason: "Paseo did not answer archive_agent_request within 120000 ms." });
  assert.deepEqual(unanswered.actions, [{ type: "ArchiveAgent", agentId: other.agentId }]);
  const third = archive.stepArchive(unanswered.state, { type: "AgentArchiveAnswered", agentId: other.agentId, archivedAt: now, error: null });
  const workspaceFailed = archive.stepArchive(third.state, { type: "WorkspaceArchiveAnswered", workspaceId: worktree(other).id, archivedAt: null, error: "Workspace not found: x" });
  assert.deepEqual(workspaceFailed.state.checkpoint === "Done" && workspaceFailed.state.results, [
    { issue: 1, agentId: product.agentId, operationId: product.operationId, workspaceId: worktree(product).id, result: "failed", reason: `Paseo did not archive agent ${product.agentId}: Request failed: boom` },
    { issue: 5, agentId: done.agentId, operationId: done.operationId, workspaceId: worktree(done).id, result: "failed", reason: "Paseo did not answer archive_agent_request within 120000 ms." },
    {
      issue: 5, agentId: other.agentId, operationId: other.operationId, workspaceId: worktree(other).id, result: "failed",
      reason: `Paseo did not archive workspace ${worktree(other).id} of agent ${other.agentId}: Workspace not found: x`,
    },
  ]);
  const thrown = archive.stepArchive(third.state, { type: "WorkspaceArchiveFailed", workspaceId: worktree(other).id, reason: "Paseo closed the connection." });
  assert.deepEqual(thrown.state.checkpoint === "Done" && thrown.state.results.at(-1), {
    issue: 5, agentId: other.agentId, operationId: other.operationId, workspaceId: worktree(other).id, result: "failed", reason: "Paseo closed the connection.",
  });
});

test("a dry run plans each archive without its worktree's write, and a pass archives at most 10 agents", () => {
  const done = root(5);
  const requests = Array.from({ length: 12 }, (_, index) => later(done, "Worker", keyOf(`h${index.toString(16)}`)));
  const listed = [agent(done, { archivedAt: now }), ...requests.map((request) => agent(request))];
  let transition = run([], [5],
    { type: "ProjectAgentsListed", agents: listed },
    { type: "WorkspacesListed", workspaces: [worktree(done), ...requests.map((request) => worktree(request))] },
    { type: "ActiveAgentsListed", agents: listed.slice(1) });
  const actions: unknown[] = [];
  while (transition.actions.length > 0) {
    actions.push(...transition.actions);
    const [action] = transition.actions as { agentId?: string }[];
    transition = archive.stepArchive(transition.state, { type: "ArchivePlanned", agentId: action.agentId ?? done.agentId });
  }
  assert.deepEqual(actions, [
    { type: "ArchiveWorkspace", workspaceId: worktree(done).id },
    ...requests.slice(0, 9).map((request) => ({ type: "ArchiveAgent", agentId: request.agentId })),
  ]);
  assert.deepEqual(transition.state.checkpoint === "Done" && transition.state.results, [
    { issue: 5, agentId: done.agentId, operationId: done.operationId, workspaceId: worktree(done).id, result: "planned" },
    ...requests.slice(0, 9).map((request) => ({ issue: 5, agentId: request.agentId, operationId: request.operationId, workspaceId: worktree(request).id, result: "planned" })),
  ]);
});

test("a listing that fails ends the stage with its reason and writes nothing", () => {
  const retired = [{ issue: 1, agentId: product.agentId }];
  assert.deepEqual(run(retired, [], { type: "ProjectAgentsListFailed", reason: "Paseo closed the connection." }), {
    state: { ...facts, retired, done: [], checkpoint: "Done", results: [], reason: "Cannot archive retired agents: Paseo closed the connection." }, actions: [],
  });
  for (const failure of [{ type: "WorkspacesListFailed", reason: "denied" }, { type: "ActiveAgentsListFailed", reason: "denied" }]) {
    const answered = failure.type === "WorkspacesListFailed" ? { type: "ActiveAgentsListed", agents: [] } : { type: "WorkspacesListed", workspaces: [] };
    for (const order of [[failure, answered], [answered, failure]]) {
      assert.deepEqual(run(retired, [], { type: "ProjectAgentsListed", agents: [agent(product)] }, ...order), {
        state: { ...facts, retired, done: [], checkpoint: "Done", results: [], reason: "Cannot archive retired agents: denied" }, actions: [],
      });
    }
  }
});

test("an input that does not fit the checkpoint or names another agent throws", () => {
  const started = archive.startArchive({ ...facts, retired: [{ issue: 1, agentId: product.agentId }], done: [] });
  assert.throws(() => archive.stepArchive(started.state, { type: "WorkspacesListed", workspaces: [] }), { message: "Archive cannot accept WorkspacesListed at List." });
  const inspected = run([{ issue: 1, agentId: product.agentId }], [],
    { type: "ProjectAgentsListed", agents: [agent(product)] }, { type: "WorkspacesListed", workspaces: [] }, { type: "ActiveAgentsListed", agents: [agent(product)] });
  assert.throws(() => archive.stepArchive(inspected.state, { type: "AgentArchiveAnswered", agentId: architect.agentId, archivedAt: now, error: null }),
    { message: "Archive cannot accept AgentArchiveAnswered at Agent." });
});

test("the report adds the stage's results and reason to the printed state, and nothing when it has neither", () => {
  const project: HubProject = { phase: "Ready", projectName: "one", issues: [] };
  const result = { issue: 1, agentId: product.agentId, operationId: product.operationId, workspaceId: null, result: "archived" as const };
  const done = { ...facts, retired: [], done: [], checkpoint: "Done" as const };
  assert.deepEqual(archive.reportArchives(project, { ...done, results: [result], reason: null }), { ...project, archive: { results: [result] } });
  assert.deepEqual(archive.reportArchives(project, { ...done, results: [], reason: "Cannot archive retired agents: denied" }),
    { ...project, archive: { results: [], reason: "Cannot archive retired agents: denied" } });
  assert.deepEqual(archive.reportArchives(project, { ...done, results: [], reason: null }), project);
  assert.deepEqual(archive.reportArchives(project, null), project);
});

test("the report adds the stage's results and reason to the Idle state the same way, and nothing when it has neither", () => {
  const idle = { phase: "Idle" as const, projectName: "one" };
  const result = { issue: 2, agentId: product.agentId, operationId: product.operationId, workspaceId: null, result: "failed" as const, reason: "denied" };
  const done = { ...facts, retired: [], done: [2], checkpoint: "Done" as const };
  assert.deepEqual(archive.reportArchives(idle, { ...done, results: [result], reason: null }), { ...idle, archive: { results: [result] } });
  assert.deepEqual(archive.reportArchives(idle, { ...done, results: [], reason: "Cannot archive retired agents: denied" }),
    { ...idle, archive: { results: [], reason: "Cannot archive retired agents: denied" } });
  assert.deepEqual(archive.reportArchives(idle, { ...done, results: [], reason: null }), idle);
  assert.deepEqual(archive.reportArchives(idle, null), idle);
});

// Hub mode (Book chapter 21): role agents that Paseo created in the checkout's own workspace records, archived past their run limits.
const limits = { Worker: { idleMs: 300_000, runMs: 3_600_000 }, Reviewer: { idleMs: 600_000, runMs: 3_600_000 } };
// A role agent of issue 8, idle since 09:15 and created at 09:10 by default, in its own workspace record of the checkout. At 10:00 it is
// idle for the 45 minutes of the idle grace, past each role's idleTimeout.
function roleAgent(name: string, role = "Worker", changes: Partial<AgentState> = {}): AgentState {
  const key = keyOf(`role-${name}`);
  return {
    id: derivedAgentId(key), labels: { "yada.project": repository, "yada.issue": "8", "yada.key": key, "yada.role": role },
    status: "idle", activeTurnId: null, pendingPermissions: 0, lastError: null, updatedAt: "2026-10-25T09:15:00.000Z", createdAt: "2026-10-25T09:10:00.000Z",
    archivedAt: null, workspaceId: `wks_role_${name}`, ...changes,
  };
}
// The workspace record that Paseo created for a role agent's cwd: a local checkout that Paseo does not own.
const record = (name: string, changes: Partial<WorkspaceState> = {}): WorkspaceState => ({
  id: `wks_role_${name}`, kind: "local_checkout", directory: checkout, slug: null, worktreeRoot: checkout, paseoOwned: false, mainRepoRoot: null, ...changes,
});
const candidate = (item: AgentState, changes: Record<string, unknown> = {}) => ({
  issue: 8, agentId: item.id, operationId: item.labels["yada.key"], archived: item.archivedAt !== null, workspaceId: item.workspaceId, role: item.labels["yada.role"], ...changes,
});
function hubRun(...inputs: unknown[]) {
  let transition = archive.startArchive({ ...facts, retired: [], done: [], limits });
  for (const input of inputs) transition = archive.stepArchive(transition.state, input as never);
  return transition;
}

test("in hub mode the stage lists the project's agents also without retired agents or Done issues", () => {
  assert.deepEqual(archive.startArchive({ ...facts, retired: [], done: [], limits }), {
    state: { ...facts, retired: [], done: [], limits, checkpoint: "List" }, actions: [listing],
  });
});

test("the candidates of hub mode are the role agents idle for at least their idleTimeout, or past their maxRuntime also while they run", () => {
  const idle = roleAgent("idle");
  const almost = roleAgent("almost", "Worker", { updatedAt: "2026-10-25T09:15:00.001Z" });
  const reviewing = roleAgent("reviewing", "Reviewer");
  const running = roleAgent("running", "Worker", { status: "running", activeTurnId: "turn-1", updatedAt: now });
  const over = roleAgent("over", "Worker", { status: "running", activeTurnId: "turn-1", updatedAt: now, createdAt: "2026-10-25T08:59:59.999Z" });
  const failed = roleAgent("failed", "Worker", { status: "error", updatedAt: "2026-10-25T09:14:00.000Z" });
  const unknown = roleAgent("unknown", "Planner");
  const plain = agent(root(8));
  const listed = hubRun({ type: "ProjectAgentsListed", agents: [idle, almost, reviewing, running, over, failed, unknown, plain, lead] });
  assert.deepEqual(listed, {
    state: {
      ...facts, retired: [], done: [], limits, checkpoint: "Inspect", workspaces: null, active: null,
      candidates: [candidate(idle), candidate(reviewing), candidate(over, { whileRunning: true }), candidate(failed)],
    },
    actions: [{ type: "ListWorkspaces" }, { type: "ListActiveAgents" }],
  });
  // The Reviewer's idleTimeout is 10 minutes, shorter than the idle grace: idle since 09:15, it is due at 10:00 and not a millisecond before.
  const later = (time: string) => archive.stepArchive(archive.startArchive({ ...facts, now: time, retired: [], done: [], limits }).state,
    { type: "ProjectAgentsListed", agents: [reviewing] });
  assert.equal(later("2026-10-25T09:59:59.999Z").state.checkpoint, "Done");
  assert.equal(later("2026-10-25T10:00:00.000Z").state.checkpoint, "Inspect");
  // Without limits, as in a project without hub mode, an idle role agent is no candidate.
  const plain8 = archive.stepArchive(archive.startArchive({ ...facts, retired: [], done: [9] }).state, { type: "ProjectAgentsListed", agents: [idle, over] });
  assert.deepEqual(plain8, { state: { ...facts, retired: [], done: [9], checkpoint: "Done", results: [], reason: null }, actions: [] });
});

test("an idle role agent is no candidate before its idle grace of 45 minutes ends, also past a shorter idleTimeout, because it may resume when its background job ends (#493)", () => {
  // The Worker's idleTimeout is 20 minutes. Its background job, a render of about 22 minutes, keeps it idle for 30 minutes.
  const twenty = { Worker: { idleMs: 1_200_000, runMs: 10_800_000 } };
  const at = (time: string) => archive.stepArchive(archive.startArchive({ ...facts, now: time, retired: [], done: [], limits: twenty }).state,
    { type: "ProjectAgentsListed", agents: [roleAgent("render", "Worker", { updatedAt: "2026-10-25T09:00:00.000Z" })] });
  assert.equal(at("2026-10-25T09:30:00.000Z").state.checkpoint, "Done");
  assert.equal(at("2026-10-25T09:44:59.999Z").state.checkpoint, "Done");
  const due = at("2026-10-25T09:45:00.000Z");
  assert.deepEqual(due.state.checkpoint === "Inspect" && due.state.candidates,
    [candidate(roleAgent("render", "Worker", { updatedAt: "2026-10-25T09:00:00.000Z" }))]);
});

test("a role agent is archived and then its own workspace record of the checkout, whose directory Paseo keeps; one past its maxRuntime also while it runs", () => {
  const idle = roleAgent("idle");
  const over = roleAgent("over", "Worker", { status: "running", activeTurnId: "turn-1", updatedAt: now, createdAt: "2026-10-25T08:00:00.000Z" });
  const inspected = hubRun(
    { type: "ProjectAgentsListed", agents: [idle, over] },
    { type: "WorkspacesListed", workspaces: [record("idle"), record("over"), canonical] },
    { type: "ActiveAgentsListed", agents: [idle, over, lead] });
  assert.deepEqual(inspected.actions, [{ type: "ArchiveAgent", agentId: idle.id }]);
  const first = archive.stepArchive(inspected.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null });
  assert.deepEqual(first.actions, [{ type: "ArchiveWorkspace", workspaceId: "wks_role_idle" }]);
  const second = archive.stepArchive(first.state, { type: "WorkspaceArchiveAnswered", workspaceId: "wks_role_idle", archivedAt: now, error: null });
  assert.deepEqual(second.actions, [{ type: "ArchiveAgent", agentId: over.id }]);
  const third = archive.stepArchive(second.state, { type: "AgentArchiveAnswered", agentId: over.id, archivedAt: now, error: null });
  assert.deepEqual(third.actions, [{ type: "ArchiveWorkspace", workspaceId: "wks_role_over" }]);
  const finished = archive.stepArchive(third.state, { type: "WorkspaceArchiveAnswered", workspaceId: "wks_role_over", archivedAt: now, error: null });
  assert.deepEqual(finished.state.checkpoint === "Done" && finished.state.results, [
    { issue: 8, agentId: idle.id, operationId: idle.labels["yada.key"], workspaceId: "wks_role_idle", result: "archived" },
    { issue: 8, agentId: over.id, operationId: over.labels["yada.key"], workspaceId: "wks_role_over", result: "archived" },
  ]);
  // A role agent that runs again in the fresh listing is skipped, unless it is past its maxRuntime.
  const again = hubRun(
    { type: "ProjectAgentsListed", agents: [idle] },
    { type: "WorkspacesListed", workspaces: [record("idle")] },
    { type: "ActiveAgentsListed", agents: [{ ...idle, status: "running", activeTurnId: "turn-2", updatedAt: now }] });
  assert.deepEqual(again.actions, []);
});

test("only a role agent's own local_checkout record of the checkout, with no other agent in it, is archived with it", () => {
  const idle = roleAgent("idle");
  const cases: [string, WorkspaceState[], AgentState[]][] = [
    ["the canonical checkout's record that the lead's session shares", [record("idle", { id: "wks_canonical" })], [lead]],
    ["a record that also holds another agent", [record("idle")], [{ ...lead, workspaceId: "wks_role_idle" }]],
    ["a record of another directory", [record("idle", { directory: "/srv/two", worktreeRoot: "/srv/two" })], []],
    ["a Paseo-owned record", [record("idle", { paseoOwned: true })], []],
    ["a worktree", [record("idle", { kind: "worktree" })], []],
    ["a record that is gone", [canonical], []],
  ];
  for (const [name, workspaces, others] of cases) {
    const own = name.startsWith("the canonical") ? { ...idle, workspaceId: "wks_canonical" } : idle;
    const inspected = hubRun({ type: "ProjectAgentsListed", agents: [own] }, { type: "WorkspacesListed", workspaces }, { type: "ActiveAgentsListed", agents: [own, ...others] });
    assert.deepEqual(inspected.actions, [{ type: "ArchiveAgent", agentId: idle.id }], name);
    const archived = archive.stepArchive(inspected.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null });
    assert.deepEqual(archived.actions, [], name);
    assert.deepEqual(archived.state.checkpoint === "Done" && archived.state.results,
      [{ issue: 8, agentId: idle.id, operationId: idle.labels["yada.key"], workspaceId: null, result: "archived" }], name);
  }
});

test("an archived role agent whose record is still active gets only its record archived, and a pass after that sends nothing", () => {
  const archived = roleAgent("done", "Worker", { archivedAt: now, updatedAt: now });
  const inspected = hubRun({ type: "ProjectAgentsListed", agents: [archived] }, { type: "WorkspacesListed", workspaces: [record("done")] }, { type: "ActiveAgentsListed", agents: [] });
  assert.deepEqual(inspected.actions, [{ type: "ArchiveWorkspace", workspaceId: "wks_role_done" }]);
  const after = hubRun({ type: "ProjectAgentsListed", agents: [archived] }, { type: "WorkspacesListed", workspaces: [canonical] }, { type: "ActiveAgentsListed", agents: [lead] });
  assert.deepEqual(after.actions, []);
  assert.deepEqual(after.state.checkpoint === "Done" && after.state.results, []);
});

// Living agents (Book chapter 21): the Product and Architect agents stay alive until their output is approved.
const living = { ...limits, Product: { idleMs: 300_000, runMs: 3_600_000 }, Architect: { idleMs: 300_000, runMs: 3_600_000 } };
function livingRun(approved: readonly Readonly<{ issue: number; role: string }>[], agents: AgentState[], done: number[] = []) {
  return archive.stepArchive(archive.startArchive({ ...facts, retired: [], done, limits: living, approved } as never).state, { type: "ProjectAgentsListed", agents });
}
const candidates = (transition: ReturnType<typeof livingRun>) => transition.state.checkpoint === "Inspect" ? transition.state.candidates : [];

test("Product and Architect agents are never archived for idling, but a Worker is", () => {
  // Idle since 09:15 for 45 minutes, past the five minutes of idleTimeout and the idle grace.
  const pm = roleAgent("pm", "Product");
  const architectAgent = roleAgent("architect", "Architect");
  const workerAgent = roleAgent("worker", "Worker");
  assert.deepEqual(candidates(livingRun([], [pm, architectAgent, workerAgent])), [candidate(workerAgent)]);
  // A day idle changes nothing.
  const days = (item: AgentState) => ({ ...item, updatedAt: "2026-10-24T09:00:00.000Z" });
  assert.deepEqual(candidates(livingRun([], [days(pm), days(architectAgent)])), []);
});

test("the approval of a role's output archives its living agents of the issue, and a Done card archives every agent of a closed issue", () => {
  const pm = roleAgent("pm", "Product");
  const older = roleAgent("pm-older", "Product", { createdAt: "2026-10-25T09:00:00.000Z" });
  const architectAgent = roleAgent("architect", "Architect");
  const elsewhere = roleAgent("pm-9", "Product", { labels: { ...roleAgent("pm-9").labels, "yada.role": "Product", "yada.issue": "9" } });
  assert.deepEqual(candidates(livingRun([{ issue: 8, role: "Product" }], [pm, older, architectAgent, elsewhere])), [candidate(pm), candidate(older)]);
  assert.deepEqual(candidates(livingRun([{ issue: 8, role: "Product" }, { issue: 8, role: "Architect" }], [pm, architectAgent])),
    [candidate(pm), candidate(architectAgent)]);
  // A running agent waits for its turn's end, as every candidate does.
  const busy = { ...pm, status: "running" as const, activeTurnId: "turn-1", updatedAt: now };
  assert.deepEqual(candidates(livingRun([{ issue: 8, role: "Product" }], [busy])), []);
  // An issue closed with its card in Done: its agents are archived as before.
  assert.deepEqual(candidates(livingRun([], [pm, architectAgent], [8])),
    [{ issue: 8, agentId: pm.id, operationId: pm.labels["yada.key"], archived: false, workspaceId: pm.workspaceId, role: "Product" },
      { issue: 8, agentId: architectAgent.id, operationId: architectAgent.labels["yada.key"], archived: false, workspaceId: architectAgent.workspaceId, role: "Architect" }]);
});

test("a living agent is archived while it runs once its current turn passed maxRuntime: since its newest message, or its creation", () => {
  const running = { status: "running" as const, activeTurnId: "turn-1", updatedAt: now, createdAt: "2026-10-25T06:00:00.000Z" };
  // Created four hours ago, but its newest message came 59 minutes ago: within its turn.
  const fresh = roleAgent("fresh", "Product", { ...running, lastUserMessageAt: "2026-10-25T09:01:00.000Z" } as Partial<AgentState>);
  // Its newest message came more than an hour ago.
  const stuck = roleAgent("stuck", "Architect", { ...running, lastUserMessageAt: "2026-10-25T08:59:59.999Z" } as Partial<AgentState>);
  // No message: its turn began at its creation.
  const first = roleAgent("first", "Product", running);
  // Not running: no turn, and no archive.
  const resting = roleAgent("resting", "Product", { createdAt: "2026-10-25T06:00:00.000Z", lastUserMessageAt: "2026-10-25T07:00:00.000Z" } as Partial<AgentState>);
  assert.deepEqual(candidates(livingRun([], [fresh, stuck, first, resting])),
    [candidate(stuck, { whileRunning: true }), candidate(first, { whileRunning: true })]);
  // It is archived also while it runs in the fresh listing.
  const inspected = archive.stepArchive(archive.stepArchive(livingRun([], [stuck]).state,
    { type: "WorkspacesListed", workspaces: [record("stuck")] }).state, { type: "ActiveAgentsListed", agents: [stuck] });
  assert.deepEqual(inspected.actions, [{ type: "ArchiveAgent", agentId: stuck.id }]);
});

// A role agent's prepared worktree: the Paseo-owned worktree of the branch that YADA derives for its issue, role, and key.
const prepared = (item: AgentState, changes: Partial<WorkspaceState> = {}): WorkspaceState => {
  const slug = `yada-8-${item.labels["yada.role"].toLowerCase()}-${item.labels["yada.key"].slice(0, 12)}`;
  const directory = `/paseo/worktrees/h1/${slug}`;
  return { id: item.workspaceId!, kind: "worktree", directory, slug, worktreeRoot: directory, paseoOwned: true, mainRepoRoot: checkout, ...changes };
};

test("a role agent in its prepared worktree is archived and then that worktree, which Paseo removes", () => {
  const idle = roleAgent("idle");
  const inspected = hubRun(
    { type: "ProjectAgentsListed", agents: [idle] }, { type: "WorkspacesListed", workspaces: [prepared(idle), canonical] }, { type: "ActiveAgentsListed", agents: [idle, lead] });
  assert.deepEqual(inspected.actions, [{ type: "ArchiveAgent", agentId: idle.id }]);
  const first = archive.stepArchive(inspected.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null });
  assert.deepEqual(first.actions, [{ type: "ArchiveWorkspace", workspaceId: "wks_role_idle" }]);
  const finished = archive.stepArchive(first.state, { type: "WorkspaceArchiveAnswered", workspaceId: "wks_role_idle", archivedAt: now, error: null });
  assert.deepEqual(finished.state.checkpoint === "Done" && finished.state.results,
    [{ issue: 8, agentId: idle.id, operationId: idle.labels["yada.key"], workspaceId: "wks_role_idle", result: "archived" }]);
});

test("a role agent's worktree is archived with it only when it is its own prepared worktree of the checkout, alone", () => {
  const idle = roleAgent("idle");
  const cases: [string, WorkspaceState, AgentState[]][] = [
    ["a worktree of another branch", prepared(idle, { slug: "yada-8-worker-ffffffffffff" }), []],
    ["a worktree of another repository", prepared(idle, { mainRepoRoot: "/srv/two" }), []],
    ["a worktree that Paseo does not own", prepared(idle, { paseoOwned: false }), []],
    ["a subdirectory of the worktree", prepared(idle, { directory: "/paseo/worktrees/h1/elsewhere" }), []],
    ["a worktree that also holds another agent", prepared(idle), [{ ...lead, workspaceId: "wks_role_idle" }]],
  ];
  for (const [name, workspace, others] of cases) {
    const inspected = hubRun({ type: "ProjectAgentsListed", agents: [idle] }, { type: "WorkspacesListed", workspaces: [workspace] }, { type: "ActiveAgentsListed", agents: [idle, ...others] });
    const archived = archive.stepArchive(inspected.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null });
    assert.deepEqual(archived.actions, [], name);
    assert.deepEqual(archived.state.checkpoint === "Done" && archived.state.results,
      [{ issue: 8, agentId: idle.id, operationId: idle.labels["yada.key"], workspaceId: null, result: "archived" }], name);
  }
});

// The issue's workspace (Book chapter 21): the Paseo-owned worktree of dispatch.checkout that every role agent of the issue shares.
const sharedWorkspace = async (issue: number): Promise<WorkspaceState> => {
  const { issueWorkspaceId } = await import("../src/issue-workspace.ts") as Record<string, any>;
  const directory = `/paseo/worktrees/h1/yada-workspace-${issue}`;
  return { id: issueWorkspaceId(repository, issue), kind: "worktree", directory, slug: `yada-workspace-${issue}`, worktreeRoot: directory, paseoOwned: true, mainRepoRoot: checkout };
};

test("a finished role agent in its issue's workspace is archived alone while the issue is open, and the workspace goes only when the issue's card is in Done", async () => {
  const shared = await sharedWorkspace(8);
  const idle = roleAgent("idle", "Worker", { workspaceId: shared.id });
  const architectAgent = roleAgent("architect", "Architect", { workspaceId: shared.id });
  const result = (item: AgentState, workspaceId: string | null) =>
    ({ issue: 8, agentId: item.id, operationId: item.labels["yada.key"], workspaceId, result: "archived" });
  // The issue is open: the idle Worker is archived, and the workspace with the living Architect stays.
  const open = hubRun(
    { type: "ProjectAgentsListed", agents: [idle, architectAgent] }, { type: "WorkspacesListed", workspaces: [shared] },
    { type: "ActiveAgentsListed", agents: [idle, architectAgent] });
  assert.deepEqual(open.actions, [{ type: "ArchiveAgent", agentId: idle.id }]);
  const archived = archive.stepArchive(open.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null });
  assert.deepEqual(archived.actions, []);
  assert.deepEqual(archived.state.checkpoint === "Done" && archived.state.results, [result(idle, null)]);
  // A later pass while the issue is open: the archived agent is no due archive, and the workspace stays, also when it holds no agent.
  const gone = { ...idle, archivedAt: now };
  for (const active of [[architectAgent], []]) {
    const later = hubRun({ type: "ProjectAgentsListed", agents: [gone, architectAgent] }, { type: "WorkspacesListed", workspaces: [shared] }, { type: "ActiveAgentsListed", agents: active });
    assert.deepEqual(later.actions, []);
  }

  // The issue is closed and its card is in Done: the workspace is archived once, which removes its worktree, and the other agent after it.
  const closed = (active: AgentState[]) => {
    let transition = archive.startArchive({ ...facts, retired: [], done: [8], limits });
    for (const input of [{ type: "ProjectAgentsListed", agents: [gone, architectAgent] }, { type: "WorkspacesListed", workspaces: [shared] }, { type: "ActiveAgentsListed", agents: active }]) {
      transition = archive.stepArchive(transition.state, input as never);
    }
    return transition;
  };
  const inspected = closed([architectAgent]);
  assert.deepEqual(inspected.actions, [{ type: "ArchiveWorkspace", workspaceId: shared.id }]);
  const workspace = archive.stepArchive(inspected.state, { type: "WorkspaceArchiveAnswered", workspaceId: shared.id, archivedAt: now, error: null });
  assert.deepEqual(workspace.actions, [{ type: "ArchiveAgent", agentId: architectAgent.id }]);
  const finished = archive.stepArchive(workspace.state, { type: "AgentArchiveAnswered", agentId: architectAgent.id, archivedAt: now, error: null });
  assert.deepEqual(finished.state.checkpoint === "Done" && finished.state.results, [result(gone, shared.id), result(architectAgent, null)]);
  // While an agent in it runs, the workspace stays, and so does a workspace that holds an agent of another issue.
  assert.deepEqual(closed([{ ...architectAgent, status: "running", activeTurnId: "turn-1", updatedAt: now }]).actions, []);
  const stranger = { ...lead, workspaceId: shared.id };
  const shares = archive.stepArchive(archive.stepArchive(archive.stepArchive(archive.startArchive({ ...facts, retired: [], done: [8], limits }).state,
    { type: "ProjectAgentsListed", agents: [gone] }).state, { type: "WorkspacesListed", workspaces: [shared] }).state, { type: "ActiveAgentsListed", agents: [stranger] });
  assert.deepEqual(shares.actions, []);
});

// The Auditor (Book chapter 23): its agent runs in the workspace of its closed issue, whose card is in Done. audited names the issues
// whose workspace waits for the end of their Auditor.
const auditorLimits = { ...limits, Auditor: { idleMs: 900_000, runMs: 3_600_000 } };
async function auditorRun(agents: AgentState[], active: AgentState[], audited?: number[]) {
  const shared = await sharedWorkspace(8);
  let transition = archive.startArchive({ ...facts, retired: [], done: [8], limits: auditorLimits, ...audited ? { audited } : {} } as never);
  for (const input of [{ type: "ProjectAgentsListed", agents }, { type: "WorkspacesListed", workspaces: [shared] }, { type: "ActiveAgentsListed", agents: active }]) {
    if (transition.state.checkpoint !== "Done") transition = archive.stepArchive(transition.state, input as never);
  }
  return { shared, transition };
}

test("an Auditor in its issue's workspace is archived only past its own run limits, and the workspace of the Done issue with it once the audit no longer waits", async () => {
  const shared = await sharedWorkspace(8);
  // Idle since 09:50, the Auditor is not idle past its 15 minutes at 10:00, and its issue's Done card does not make it a candidate.
  const fresh = roleAgent("auditor", "Auditor", { workspaceId: shared.id, updatedAt: "2026-10-25T09:50:00.000Z" });
  assert.equal((await auditorRun([fresh], [fresh])).transition.state.checkpoint, "Done");
  const idle = roleAgent("auditor", "Auditor", { workspaceId: shared.id, updatedAt: "2026-10-25T09:15:00.000Z" });
  const { transition } = await auditorRun([idle], [idle], []);
  assert.deepEqual(transition.actions, [{ type: "ArchiveAgent", agentId: idle.id }]);
  const archived = archive.stepArchive(transition.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null });
  assert.deepEqual(archived.actions, [{ type: "ArchiveWorkspace", workspaceId: shared.id }]);
  // While the audit waits, the Auditor is archived alone.
  const waiting = (await auditorRun([idle], [idle], [8])).transition;
  const alone = archive.stepArchive(waiting.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null });
  assert.deepEqual(alone.actions, []);
});

test("the workspace of a closed issue that waits for its audit stays, also after its Auditor ended, and goes once the audit no longer waits", async () => {
  const shared = await sharedWorkspace(8);
  const gone = roleAgent("worker", "Worker", { workspaceId: shared.id, archivedAt: now });
  const auditor = roleAgent("auditor", "Auditor", { workspaceId: shared.id, updatedAt: "2026-10-25T09:50:00.000Z" });
  const running = { ...auditor, status: "running" as const, activeTurnId: "turn-1", updatedAt: now };
  // Without its Auditor, while its Auditor runs, and after its Auditor ended, the audit's outputs still need the folder in the workspace.
  for (const [agents, active] of [[[gone], []], [[gone, running], [running]], [[gone, auditor], [auditor]], [[gone, { ...auditor, archivedAt: now }], []]] as AgentState[][][]) {
    assert.deepEqual((await auditorRun(agents, active, [8])).transition.actions, []);
  }
  // The audit no longer waits: the workspace goes with the Worker's candidate, and Paseo archives the Auditor with it.
  for (const audited of [[], [9], undefined]) {
    assert.deepEqual((await auditorRun([gone, auditor], [auditor], audited)).transition.actions, [{ type: "ArchiveWorkspace", workspaceId: shared.id }]);
  }
});

test("the audit workspace of a Done issue stays while its audit waits, and goes with its Auditor once the audit no longer waits", async () => {
  const { auditWorkspaceId } = await import("../src/issue-workspace.ts") as Record<string, any>;
  const directory = "/paseo/worktrees/h1/yada-audit-8";
  const own: WorkspaceState = { id: auditWorkspaceId(repository, 8), kind: "worktree", directory, slug: "yada-audit-8", worktreeRoot: directory, paseoOwned: true, mainRepoRoot: checkout };
  const run = (agents: AgentState[], active: AgentState[], audited: number[]) => {
    let transition = archive.startArchive({ ...facts, retired: [], done: [8], limits: auditorLimits, audited } as never);
    for (const input of [{ type: "ProjectAgentsListed", agents }, { type: "WorkspacesListed", workspaces: [own] }, { type: "ActiveAgentsListed", agents: active }]) {
      if (transition.state.checkpoint !== "Done") transition = archive.stepArchive(transition.state, input as never);
    }
    return transition;
  };
  const idle = roleAgent("auditor", "Auditor", { workspaceId: own.id, updatedAt: "2026-10-25T09:15:00.000Z" });
  // While the audit waits, the Auditor past its idle limit is archived alone.
  const waiting = run([idle], [idle], [8]);
  assert.deepEqual(waiting.actions, [{ type: "ArchiveAgent", agentId: idle.id }]);
  assert.deepEqual(archive.stepArchive(waiting.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null }).actions, []);
  // The audit no longer waits: the workspace goes with the Auditor, and also after the Auditor's archive.
  const done = run([idle], [idle], []);
  assert.deepEqual(archive.stepArchive(done.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null }).actions,
    [{ type: "ArchiveWorkspace", workspaceId: own.id }]);
  assert.deepEqual(run([{ ...idle, archivedAt: now }], [], []).actions, [{ type: "ArchiveWorkspace", workspaceId: own.id }]);
});

// A hung tool call and the workspace stack (issue #294). hung names the role agents whose hung run's question exists, and stack is the
// project's stack settings: the stage stops the stack in an issue's workspace before it archives an agent of it or the workspace.
const stack = { marker: ".env", stop: ["corepack", "pnpm", "stack:down"] };
function stackRun(changes: Record<string, unknown>, agents: AgentState[], workspaces: WorkspaceState[], active: AgentState[]) {
  let transition = archive.startArchive({ ...facts, retired: [], done: [], limits, ...changes } as never);
  for (const input of [{ type: "ProjectAgentsListed", agents }, { type: "WorkspacesListed", workspaces }, { type: "ActiveAgentsListed", agents: active }]) {
    if (transition.state.checkpoint !== "Done") transition = archive.stepArchive(transition.state, input as never);
  }
  return transition;
}

test("a role agent whose tool call hung is archived also while it runs, and a running agent that hung names is not otherwise a candidate", () => {
  const running = roleAgent("hung", "Worker", { status: "running", activeTurnId: "turn-1", updatedAt: "2026-10-25T09:40:00.000Z" });
  const other = roleAgent("other", "Worker", { status: "running", activeTurnId: "turn-1", updatedAt: "2026-10-25T09:40:00.000Z" });
  const listed = hubRun({ type: "ProjectAgentsListed", agents: [running, other] });
  assert.equal(listed.state.checkpoint, "Done");
  const hung = archive.stepArchive(archive.startArchive({ ...facts, retired: [], done: [], limits, hung: [running.id] } as never).state,
    { type: "ProjectAgentsListed", agents: [running, other] });
  assert.deepEqual(hung.state.checkpoint === "Inspect" && hung.state.candidates, [candidate(running, { whileRunning: true })]);
  const inspected = stackRun({ hung: [running.id] }, [running, other], [record("hung")], [running, other]);
  assert.deepEqual(inspected.actions, [{ type: "ArchiveAgent", agentId: running.id }]);
});

// The stop of a closed stack (#698 C-3, ST-3): stopped names the Worker agents of a stacked sub-issue whose closed-stack question exists.
test("a Worker agent of a closed stack is archived also while it runs, and a running agent that stopped does not name is not a candidate", () => {
  const running = roleAgent("stacked", "Worker", { status: "running", activeTurnId: "turn-1", updatedAt: "2026-10-25T09:40:00.000Z" });
  const other = roleAgent("other", "Worker", { status: "running", activeTurnId: "turn-1", updatedAt: "2026-10-25T09:40:00.000Z" });
  const listed = archive.stepArchive(archive.startArchive({ ...facts, retired: [], done: [], limits, stopped: [running.id] } as never).state,
    { type: "ProjectAgentsListed", agents: [running, other] });
  assert.deepEqual(listed.state.checkpoint === "Inspect" && listed.state.candidates, [candidate(running, { whileRunning: true })]);
  const inspected = stackRun({ stopped: [running.id] }, [running, other], [record("stacked")], [running, other]);
  assert.deepEqual(inspected.actions, [{ type: "ArchiveAgent", agentId: running.id }]);
});

test("before an agent's archive the stage stops the stack in its issue's workspace, records the stop, and archives the agent also after a failed stop", async () => {
  const shared = await sharedWorkspace(8);
  const idle = roleAgent("idle", "Worker", { workspaceId: shared.id });
  const identity = { issue: 8, agentId: idle.id, operationId: idle.labels["yada.key"], workspaceId: null };
  const inspected = stackRun({ stack }, [idle], [shared], [idle]);
  assert.deepEqual(inspected.actions, [{ type: "StopStack", directory: shared.directory }]);
  const settled = (input: Record<string, unknown>) => {
    const stopped = archive.stepArchive(inspected.state, input as never);
    assert.deepEqual(stopped.actions, [{ type: "ArchiveAgent", agentId: idle.id }]);
    const finished = archive.stepArchive(stopped.state, { type: "AgentArchiveAnswered", agentId: idle.id, archivedAt: now, error: null });
    return finished.state.checkpoint === "Done" && finished.state.results;
  };
  assert.deepEqual(settled({ type: "StackStopped", directory: shared.directory, result: "stopped" }), [{ ...identity, result: "archived", stack: { result: "stopped" } }]);
  // A workspace without the marker has no stack to stop, and its result names none.
  assert.deepEqual(settled({ type: "StackStopped", directory: shared.directory, result: "absent" }), [{ ...identity, result: "archived" }]);
  assert.deepEqual(settled({ type: "StackStopFailed", directory: shared.directory, reason: "stack:down exited with status 1: STACK_STOP_FAILED" }),
    [{ ...identity, result: "archived", stack: { result: "failed", reason: "stack:down exited with status 1: STACK_STOP_FAILED" } }]);
  // A dry run plans the stop as it plans the archive.
  const planned = archive.stepArchive(inspected.state, { type: "StackStopped", directory: shared.directory, result: "planned" });
  const plan = archive.stepArchive(planned.state, { type: "ArchivePlanned", agentId: idle.id });
  assert.deepEqual(plan.state.checkpoint === "Done" && plan.state.results, [{ ...identity, result: "planned", stack: { result: "planned" } }]);
  // A stop that names another directory does not fit.
  assert.throws(() => archive.stepArchive(inspected.state, { type: "StackStopped", directory: "/elsewhere", result: "stopped" }), /cannot accept StackStopped/);
});

test("the stack stays while another agent in the workspace runs, outside an issue's Paseo-owned worktree, and without stack settings", async () => {
  const shared = await sharedWorkspace(8);
  const idle = roleAgent("idle", "Worker", { workspaceId: shared.id });
  const reviewer = roleAgent("reviewer", "Reviewer", { workspaceId: shared.id, status: "running", activeTurnId: "turn-1", updatedAt: now });
  assert.deepEqual(stackRun({ stack }, [idle], [shared], [idle, reviewer]).actions, [{ type: "ArchiveAgent", agentId: idle.id }]);
  // The record of the checkout itself, the owner's own stack, is never stopped.
  const local = roleAgent("local");
  assert.deepEqual(stackRun({ stack }, [local], [record("local")], [local]).actions, [{ type: "ArchiveAgent", agentId: local.id }]);
  assert.deepEqual(stackRun({}, [idle], [shared], [idle]).actions, [{ type: "ArchiveAgent", agentId: idle.id }]);
  // The hung agent itself runs: the stack stops before its archive.
  const hung = roleAgent("hung", "Worker", { workspaceId: shared.id, status: "running", activeTurnId: "turn-1", updatedAt: "2026-10-25T09:40:00.000Z" });
  assert.deepEqual(stackRun({ stack, hung: [hung.id] }, [hung], [shared], [hung]).actions, [{ type: "StopStack", directory: shared.directory }]);
});

test("the stack stops before the archive of a Done issue's workspace, which removes its directory", async () => {
  const shared = await sharedWorkspace(8);
  const gone = roleAgent("worker", "Worker", { workspaceId: shared.id, archivedAt: now });
  const inspected = stackRun({ stack, done: [8] }, [gone], [shared], []);
  assert.deepEqual(inspected.actions, [{ type: "StopStack", directory: shared.directory }]);
  const stopped = archive.stepArchive(inspected.state, { type: "StackStopped", directory: shared.directory, result: "stopped" });
  assert.deepEqual(stopped.actions, [{ type: "ArchiveWorkspace", workspaceId: shared.id }]);
  const finished = archive.stepArchive(stopped.state, { type: "WorkspaceArchiveAnswered", workspaceId: shared.id, archivedAt: now, error: null });
  assert.deepEqual(finished.state.checkpoint === "Done" && finished.state.results,
    [{ issue: 8, agentId: gone.id, operationId: gone.labels["yada.key"], workspaceId: shared.id, result: "archived", stack: { result: "stopped" } }]);
});
