import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { RoleEvent } from "../src/events.ts";
import { hubMcpConfig } from "../src/hub-mcp-config.ts";
import { derivedAgentId, derivedMessageId } from "../src/request.ts";
import type { DispatchConfiguration, ProjectConfiguration } from "../src/startup.ts";

// The pure rules of agents started by hand (Book chapter 17): the command line, the brief, the first message, and the prompt output.
// The module loads inside the tests, as it did while they were marked todo.
const module = () => import("../src/agent.ts");
const projects = ["widget", "yada"];
const agentRolesList = ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"] as const;
const usage = "Usage: node src/agent-cli.ts prompt <project> <role> [--brief <file>] | run <project> <role> --brief <file> [--base <ref>] [--branch <name>]";
const lead = "A person started you by hand, not a GitHub event. You have no event context, no command, and no context from YADA, and YADA "
  + "does not track this run. The brief below is your task: it takes the place of the issue text and of the brief of your command. "
  + "Where your prompt reads the event context, your command, or the context from YADA, use the brief.";

test("the prompt command names a project, a role without regard to case, and at most one brief file", async () => {
  const { agentCommand } = await module();
  assert.deepEqual(agentCommand(["prompt", "widget", "worker"], projects), { command: "prompt", project: "widget", role: "Worker", brief: null });
  assert.deepEqual(agentCommand(["prompt", "yada", "ARCHITECT", "--brief", "x.md"], projects), { command: "prompt", project: "yada", role: "Architect", brief: "x.md" });
  assert.deepEqual(agentCommand(["prompt", "yada", "Documenter", "--brief", "-x.md"], projects), { command: "prompt", project: "yada", role: "Documenter", brief: "-x.md" });
  const roles = ["product", "architect", "worker", "reviewer", "fixer", "documenter"];
  assert.deepEqual(roles.map((role) => (agentCommand(["prompt", "widget", role], projects) as { role: string }).role),
    ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"]);
});

test("an incorrect command line is the usage error", async () => {
  const { agentCommand } = await module();
  for (const args of [[], ["prompt"], ["prompt", "widget"], ["prompt", "widget", "worker", "extra"], ["prompt", "widget", "worker", "--brief"],
    ["prompt", "widget", "worker", "--brief", "a.md", "--brief", "b.md"], ["prompt", "widget", "worker", "--base", "main"], ["show", "widget", "worker"],
    ["prompt", "--brief", "a.md", "widget", "worker"], ["prompt", "widget", "worker", "--brief=a.md"]]) {
    assert.deepEqual(agentCommand(args, projects), new Error(usage), args.join(" "));
  }
});

test("a project is unknown unless it is a plain name of the list, and a role unless it is one of the six roles", async () => {
  const { agentCommand } = await module();
  const unknown = (name: string) => new Error(`Unknown project "${name}". The projects are widget, yada.`);
  for (const name of ["missing", "../widget", "widget/x", "Widget!", "Widget", "-widget", ""]) {
    assert.deepEqual(agentCommand(["prompt", name, "worker"], projects), unknown(name), name);
  }
  assert.deepEqual(agentCommand(["prompt", "x", "worker"], ["yada", "widget"]), new Error('Unknown project "x". The projects are widget, yada.'));
  const role = (name: string) => new Error(`Unknown role "${name}". The roles are product, architect, worker, reviewer, fixer, documenter.`);
  for (const name of ["auditor", "Auditor", "work", ""]) assert.deepEqual(agentCommand(["prompt", "widget", name], projects), role(name), name);
});

test("a brief is the text of its file, and a missing or blank file is an error", async () => {
  const { briefText } = await module();
  assert.equal(briefText("x.md", "Do it.\n"), "Do it.\n");
  assert.deepEqual(briefText("x.md", null), new Error("Cannot read the brief x.md."));
  assert.deepEqual(briefText("x.md", ""), new Error("The brief x.md is empty."));
  assert.deepEqual(briefText("x.md", " \n\n"), new Error("The brief x.md is empty."));
});

test("the first message of an agent started by hand is the lead and the brief without its trailing newlines", async () => {
  const { manualFirstMessage } = await module();
  assert.equal(manualFirstMessage({ brief: "Fix the parser.\n\nKeep it small.\n\n" }), `${lead}\n\nBrief:\nFix the parser.\n\nKeep it small.`);
  assert.equal(manualFirstMessage({ brief: "One line" }), `${lead}\n\nBrief:\nOne line`);
});

test("the prompt output is the prompt, and with a brief the prompt, the First message heading, and the message", async () => {
  const { promptOutput } = await module();
  assert.equal(promptOutput("# Prompt\n\ntext\n", null), "# Prompt\n\ntext\n");
  assert.equal(promptOutput("# Prompt\n\ntext\n\n", "Message"), "# Prompt\n\ntext\n\n# First message\n\nMessage\n");
});

// The run command (Book chapter 17): its command line, the run lines of its first message, and its pure creations.
const githubApps = {
  author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
  reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
};
const claude = { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" };
const dispatch: DispatchConfiguration = {
  checkout: "/srv/yada", baseBranch: "main", agentLogin: "example-author", decisionsKeyFile: "/srv/keys/decisions.key",
  roles: {
    Product: { ...claude, thinkingOptionId: "xhigh", github: { app: "reviewer", permissions: { contents: "read", issues: "write" } } },
    Architect: claude,
    Worker: { ...claude, thinkingOptionId: "medium", maxRuntime: "3h", idleTimeout: "20m", github: { app: "author" } },
    Reviewer: { ...claude, idleTimeout: "10m", github: { app: "reviewer", permissions: { contents: "read", pull_requests: "write" } } },
    Fixer: { provider: "codex", model: "gpt-5.5", modeId: "full-access", thinkingOptionId: "high" },
    Documenter: claude,
  },
  githubApps, hub: true,
};
const configuration: ProjectConfiguration = { github: { repository: "example-org/automation", project: 2 }, owner: "widget-owner", admitters: [], dispatch };
const runId = "7d3f6c1e-2b4a-4c8d-9e0f-1a2b3c4d5e6f";
const base = "a".repeat(40);
const start = (overrides: Record<string, unknown> = {}) => ({
  projectName: "yada", configuration, role: "Worker", prompt: "# Worker\n\nYour task is in your first message.\n", brief: "Report the version.\n",
  runId, root: "/opt/yada", path: "/usr/bin:/bin", directory: "/srv/worktrees/manual", base, branch: null, ...overrides,
} as never);
const sha = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

test("the run command names a project, a role, one brief file, and at most one base and one branch, in any order", async () => {
  const { agentCommand } = await module();
  const run = (brief: string, base: string | null = null, branch: string | null = null) => ({ command: "run", project: "yada", role: "Worker", brief, base, branch });
  assert.deepEqual(agentCommand(["run", "yada", "worker", "--brief", "b.md"], projects), run("b.md"));
  assert.deepEqual(agentCommand(["run", "yada", "Worker", "--branch", "yada/x", "--brief", "b.md", "--base", "origin/main"], projects), run("b.md", "origin/main", "yada/x"));
  assert.deepEqual(agentCommand(["run", "yada", "worker", "--brief", "-b.md", "--base", "a1b2c3"], projects), run("-b.md", "a1b2c3"));
  // prompt keeps its form without a base or a branch.
  assert.deepEqual(agentCommand(["prompt", "yada", "worker", "--brief", "b.md"], projects), { command: "prompt", project: "yada", role: "Worker", brief: "b.md" });
});

test("a run without a brief, a repeated or empty flag, or a base or branch that starts with a dash is the usage error", async () => {
  const { agentCommand } = await module();
  for (const args of [["run", "yada", "worker"], ["run", "yada", "worker", "--base", "main"], ["run", "yada", "worker", "--brief", "b.md", "--base"],
    ["run", "yada", "worker", "--brief", "b.md", "--base", "a", "--base", "b"], ["run", "yada", "worker", "--brief", "a.md", "--brief", "b.md"],
    ["run", "yada", "worker", "--brief", "b.md", "--base", "-x"], ["run", "yada", "worker", "--brief", "b.md", "--branch", "--base"],
    ["run", "yada", "worker", "--brief", "b.md", "--other", "x"], ["run", "yada", "worker", "--brief", "b.md", "extra"],
    ["prompt", "yada", "worker", "--branch", "x"], ["run", "--brief", "b.md", "yada", "worker"]]) {
    assert.deepEqual(agentCommand(args, projects), new Error(usage), args.join(" "));
  }
  assert.deepEqual(agentCommand(["run", "missing", "worker", "--brief", "b.md"], projects), new Error('Unknown project "missing". The projects are widget, yada.'));
});

test("the first message of a run names the worktree, its base commit, and the role limits before the brief", async () => {
  const { manualFirstMessage } = await module();
  const run = { directory: "/srv/worktrees/manual", base, idleTimeout: "20m", maxRuntime: "3h" };
  assert.equal(manualFirstMessage({ brief: "Fix it.\n\n", run }),
    `${lead}\n\nWorktree: /srv/worktrees/manual\nBase commit: ${base}\nRole limits: idleTimeout 20m, maxRuntime 3h.\n\nBrief:\nFix it.`);
});

test("a run's creations are a new workspace off the base branch and the role's agent in it, keyed by the run ID", async () => {
  const { manualStart, manualLead: shownLead } = await module();
  const key = sha(["yada.manual.v1", "example-org/automation", "Worker", runId]);
  const workspaceKey = sha(["yada.manual-workspace.v1", "example-org/automation", "Worker", runId]);
  const branch = `yada/manual-worker-${key.slice(0, 8)}`;
  const started = manualStart(start()) as { workspace: unknown; branch: string; agent: Record<string, unknown> };
  assert.deepEqual(started.workspace, {
    idempotencyKey: workspaceKey, workspaceId: `wks_${workspaceKey.slice(0, 16)}`, cwd: "/srv/yada", refName: "origin/main", branchName: branch,
    worktreeSlug: branch.replace(/[^a-z0-9]+/g, "-"),
  });
  assert.equal(started.branch, branch);
  const { env, mcpServers, toolPolicy, ...agent } = started.agent;
  assert.deepEqual(agent, {
    idempotencyKey: key, agentId: derivedAgentId(key), clientMessageId: derivedMessageId(key), provider: "claude", model: "claude-opus-5-5",
    modeId: "bypassPermissions", thinkingOptionId: "medium", cwd: "/srv/worktrees/manual", systemPrompt: "# Worker\n\nYour task is in your first message.\n",
    initialPrompt: `${shownLead}\n\nWorktree: /srv/worktrees/manual\nBase commit: ${base}\nRole limits: idleTimeout 20m, maxRuntime 3h.\n\nBrief:\nReport the version.`,
    workspaceId: `wks_${workspaceKey.slice(0, 16)}`, labels: { "yada.manual.project": "example-org/automation", "yada.manual.role": "Worker" }, title: "YADA manual Worker",
  });
  assert.equal((env as Record<string, string>).YADA_GITHUB_APP_ID, "10101");
  assert.deepEqual({ mcpServers, toolPolicy }, hubMcpConfig("/opt/yada"));
  // A named branch replaces the default only for the agent's branch: the workspace keeps its own new branch.
  const named = manualStart(start({ branch: "yada/fix-parser" })) as { workspace: { branchName: string }; branch: string };
  assert.deepEqual([named.workspace.branchName, named.branch], [branch, "yada/fix-parser"]);
  // Another run ID gives another workspace and agent.
  const other = manualStart(start({ runId: "other" })) as { workspace: { workspaceId: string }; agent: { agentId: string } };
  assert.notEqual(other.workspace.workspaceId, `wks_${workspaceKey.slice(0, 16)}`);
  assert.notEqual(other.agent.agentId, derivedAgentId(key));
});

test("a run's role without limits states the defaults of the Paseo Hub", async () => {
  const { manualStart } = await module();
  const { initialPrompt } = (manualStart(start({ role: "Architect" })) as { agent: { initialPrompt: string } }).agent;
  assert.match(initialPrompt, /\nRole limits: idleTimeout 5m, maxRuntime 1h\.\n/);
  const reviewer = (manualStart(start({ role: "Reviewer" })) as { agent: { initialPrompt: string } }).agent.initialPrompt;
  assert.match(reviewer, /\nRole limits: idleTimeout 10m, maxRuntime 1h\.\n/);
});

test("a run's agent has the same role settings as the hub-mode start of that role", async () => {
  const { manualStart } = await module();
  const { roleCreation } = await import("../src/role-start.ts");
  const fields = ["provider", "model", "modeId", "thinkingOptionId", "mcpServers", "toolPolicy", "env"] as const;
  const pick = (creation: Record<string, unknown>) => Object.fromEntries(fields.filter((field) => field in creation).map((field) => [field, creation[field]]));
  for (const role of agentRolesList) {
    const event = {
      role, id: "IC_one", issue: 1, kind: "issue_comment_created", createdAt: "2026-11-01T00:00:00Z", author: "widget-owner", url: "https://github.com/example-org/automation/issues/1#c",
      item: { type: "issue", number: 1, url: "https://github.com/example-org/automation/issues/1", title: "One", body: "Body", author: "widget-owner" },
    } as RoleEvent;
    const hub = roleCreation({
      projectName: "yada", configuration, issue: 1, event, prompt: "# P\n", root: "/opt/yada", path: "/usr/bin:/bin", base,
      workspace: { id: "wks_1", directory: "/srv/w" }, first: { context: "", itemText: true },
    } as never) as Record<string, unknown>;
    const manual = (manualStart(start({ role })) as { agent: Record<string, unknown> }).agent;
    assert.deepEqual(pick(manual), pick(hub), role);
  }
});

test("a run's prompts hold no value of the GitHub app environment", async () => {
  const { manualStart } = await module();
  for (const role of agentRolesList) {
    const { agent } = manualStart(start({ role })) as { agent: { systemPrompt: string; initialPrompt: string; env: Record<string, string> } };
    for (const [name, value] of Object.entries(agent.env).filter(([name]) => name.startsWith("YADA_GITHUB_"))) {
      assert.ok(!agent.systemPrompt.includes(value) && !agent.initialPrompt.includes(value), `${role} ${name}`);
    }
    assert.ok(Object.keys(agent.labels ?? {}).every((label) => label.startsWith("yada.manual.")), role);
  }
});

test("a run's creation fails like the hub-mode start for a project without dispatch, a role without an agent, or a base that is not a commit", async () => {
  const { manualStart } = await module();
  assert.deepEqual(manualStart(start({ configuration: { ...configuration, dispatch: null } })), new Error("The project has no dispatch settings."));
  const { Documenter: _documenter, ...roles } = dispatch.roles;
  assert.deepEqual(manualStart(start({ role: "Documenter", configuration: { ...configuration, dispatch: { ...dispatch, roles } } })),
    new Error("The project configures no Documenter agent."));
  assert.deepEqual(manualStart(start({ base: "main" })), new Error('The base commit "main" is not a 40-hex commit.'));
});
