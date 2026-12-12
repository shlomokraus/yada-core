import assert from "node:assert/strict";
import test from "node:test";
import { blockedDecisions, readOnlyGitHub, reportDryRun } from "../src/dry-run.ts";
import { addComment, moveCard, readViewer } from "../src/github.ts";
import type { AgentRequest } from "./agent-request.ts";

const failed = (operation: AgentRequest) => `Agent ${operation.agentId} is not running (status idle) and the issue has no result receipt for operation ${operation.operationId}.`;

test("an Idle dry run reports the archive stage's time, keeps unplanned archive results, and lists each planned archive as an effect", () => {
  const archiveNow = "2026-10-24T08:00:09.000Z";
  const planned = { issue: 2, agentId: "agent-2a", operationId: "2a".repeat(32), workspaceId: "wks_2a", result: "planned" as const };
  const refused = { issue: 2, agentId: "agent-2b", operationId: "2b".repeat(32), workspaceId: null, result: "failed" as const, reason: "denied" };
  const facts = { repository: "example/one", checkout: "/srv/one", now: archiveNow, retired: [], done: [2] };
  const idle = { phase: "Idle" as const, projectName: "one" };
  const archiving = { ...facts, checkpoint: "Done" as const, results: [planned, refused], reason: null };
  const report = reportDryRun({ state: { ...idle, archive: { results: [planned, refused] } }, stages: { archiving }, blocked: null });
  assert.deepEqual(report, {
    dryRun: true, times: { dispatch: null, judging: null, archive: archiveNow }, ...idle, archive: { results: [refused] },
    effects: [{ kind: "archive", issue: 2, agentId: "agent-2a", operationId: "2a".repeat(32), workspaceId: "wks_2a" }],
  });
  assert.deepEqual(Object.keys(report), ["dryRun", "times", "phase", "projectName", "archive", "effects"]);
  const onlyPlanned = reportDryRun({ state: { ...idle, archive: { results: [planned] } }, stages: { archiving: { ...archiving, results: [planned] } }, blocked: null });
  assert.deepEqual(onlyPlanned, {
    dryRun: true, times: { dispatch: null, judging: null, archive: archiveNow }, ...idle,
    effects: [{ kind: "archive", issue: 2, agentId: "agent-2a", operationId: "2a".repeat(32), workspaceId: "wks_2a" }],
  });
  const blocked = reportDryRun({ state: idle, stages: { archiving: { ...archiving, results: [] } }, blocked: "paseo archive_agent_request" });
  assert.deepEqual(blocked, { dryRun: true, times: { dispatch: null, judging: null, archive: archiveNow }, ...idle, reason: "The dry run blocked a write: paseo archive_agent_request.", effects: [] });
});

test("the GitHub guard sends only query operations and blocks every mutation before it is sent", async () => {
  const sent: string[] = [];
  const blocked: string[] = [];
  const fake = (async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body).query.trim().split(/\s+/).slice(0, 2).join(" "));
    return new Response(JSON.stringify({ data: { viewer: { login: "agent-bot[bot]" } } }), { status: 200 });
  }) as unknown as typeof fetch;
  const connection = { url: "http://github.test/graphql", token: "t", fetch: readOnlyGitHub(fake, (what: string) => blocked.push(what)) };
  assert.equal(await readViewer(connection), "agent-bot[bot]");
  await assert.rejects(addComment(connection, "I_1", "Body"), { message: "The dry run does not send a GitHub mutation." });
  await assert.rejects(moveCard(connection, { projectId: "PVT", itemId: "PVTI_1", fieldId: "F", optionId: "o" }), { message: "The dry run does not send a GitHub mutation." });
  for (const body of [
    JSON.stringify({ query: "query A { viewer { login } } mutation B { x }", operationName: "B" }),
    JSON.stringify({ query: "mutation { x }" }),
    JSON.stringify({ query: "{ viewer { login } }" }),
    "not JSON",
    undefined,
  ]) {
    await assert.rejects(connection.fetch("http://github.test/graphql", { method: "POST", body }), { message: "The dry run does not send a GitHub mutation." });
  }
  assert.deepEqual(sent, ["query Viewer"]);
  assert.deepEqual(blocked, Array(7).fill("github mutation"));
});

test("the GitHub guard sends a REST read, a GET without a body, and blocks every other REST request before it is sent", async () => {
  const sent: string[] = [];
  const blocked: string[] = [];
  const fake = (async (url: string, init?: RequestInit) => {
    sent.push(`${init?.method} ${url}`);
    return Response.json({ total_count: 0, check_runs: [] });
  }) as unknown as typeof fetch;
  const guarded = readOnlyGitHub(fake, (what: string) => blocked.push(what));
  const url = `http://github.test/repos/example/one/commits/${"a".repeat(40)}/check-runs?per_page=100&page=1`;
  assert.deepEqual(await (await guarded(url, { method: "GET", headers: { Authorization: "bearer t" } })).json(), { total_count: 0, check_runs: [] });
  for (const init of [{ method: "POST" }, { method: "PATCH", body: "{}" }, { method: "DELETE" }, { method: "PUT" }, { method: "GET", body: "{}" }, undefined]) {
    await assert.rejects(guarded(url, init), { message: "The dry run does not send a GitHub mutation." });
  }
  assert.deepEqual(sent, [`GET ${url}`]);
  assert.deepEqual(blocked, Array(6).fill("github mutation"));
});

test("the Decisions API guard never sends a request", async () => {
  const blocked: string[] = [];
  const guarded = blockedDecisions((what: string) => blocked.push(what));
  await assert.rejects(guarded("https://api.openai.com/v1/decisions", { method: "POST", body: "{}" }), { message: "The dry run does not call the Decisions API." });
  assert.deepEqual(blocked, ["decisions request"]);
});

test("the GitHub guard blocks the merge before it is sent, and its outcome is unknown (#17 T-3)", async () => {
  const github = await import("../src/github.ts") as Record<string, any>;
  const sent: string[] = [];
  const blocked: string[] = [];
  const fake = (async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body).query.trim().split(/\s+/).slice(0, 2).join(" "));
    return Response.json({ data: { mergePullRequest: { pullRequest: { id: "PR_9", state: "MERGED" } } } });
  }) as unknown as typeof fetch;
  const connection = { url: "http://github.test/graphql", token: "t", fetch: readOnlyGitHub(fake, (what: string) => blocked.push(what)) };
  assert.deepEqual(await github.mergePullRequest(connection, { pullRequestId: "PR_9", expectedHeadOid: "a".repeat(40) }),
    { outcome: "unknown", reason: "The dry run does not send a GitHub mutation." });
  assert.deepEqual(sent, []);
  assert.deepEqual(blocked, ["github mutation"]);
});

test("a hub-mode dry run reports the pass's time, keeps each event's result, and lists the planned role creation, without its prompt or environment, before the planned archives", () => {
  const hubNow = "2026-10-26T12:00:00.000Z";
  const event = (start: string) => ({ role: "Worker", eventId: "IC_work", url: "https://github.test/issues/1#IC_work", operationId: "a1".repeat(32), agentId: "agent-a1", start });
  const issues = [
    { issue: 1, checkpoint: "Hub" as const, events: [{ ...event("exists"), eventId: "IC_old", operationId: "b2".repeat(32), agentId: "agent-b2" }, event("planned")] },
    { issue: 2, checkpoint: "Unknown" as const, reason: "Cannot read the role events of issue example/one#2." },
  ];
  const creation = { issue: 1, role: "Worker" as const, operationId: "a1".repeat(32), agentId: "agent-a1", title: "YADA #1 Worker", eventId: "IC_work", workspaceId: "wks_0123456789abcdef" };
  const hub = { issues, actions: [], now: hubNow, creation } as never;
  const planned = { issue: 3, agentId: "agent-3a", operationId: "3a".repeat(32), workspaceId: "wks_3a", result: "planned" as const };
  const archiving = {
    repository: "example/one", checkout: "/srv/one", now: hubNow, retired: [], done: [], limits: {}, checkpoint: "Done" as const, results: [planned], reason: null,
  };
  const state = { phase: "Ready" as const, projectName: "widget", issues, archive: { results: [planned] } } as never;
  const report = reportDryRun({ state, stages: { hub, archiving } as never, blocked: null });
  assert.deepEqual(report, {
    dryRun: true, times: { dispatch: hubNow, judging: null, archive: hubNow }, phase: "Ready", projectName: "widget", issues,
    effects: [
      { kind: "role-creation", ...creation },
      { kind: "archive", issue: 3, agentId: "agent-3a", operationId: "3a".repeat(32), workspaceId: "wks_3a" },
    ],
  });
  assert.deepEqual(Object.keys(report.effects[0]), ["kind", "issue", "role", "operationId", "agentId", "title", "eventId", "workspaceId"]);
  // A creation that is not planned, such as one whose start failed, is no effect; a pass without the archive stage has a null time.
  const failedIssues = [{ issue: 1, checkpoint: "StartFailed" as const, reason: "boom", events: [{ ...event("failed"), reason: "boom" }] }];
  const failed = reportDryRun({
    state: { phase: "Ready", projectName: "widget", issues: failedIssues, reason: 'Cannot dispatch for project "widget": refused' } as never,
    stages: { hub: { issues: failedIssues, actions: [], now: hubNow, creation, reason: 'Cannot dispatch for project "widget": refused' }, archiving: null } as never, blocked: null,
  });
  assert.deepEqual(failed, {
    dryRun: true, times: { dispatch: hubNow, judging: null, archive: null }, phase: "Ready", projectName: "widget", issues: failedIssues,
    reason: 'Cannot dispatch for project "widget": refused', effects: [],
  });
});

test("a hub-mode dry run lists the planned message to a living agent by its identity, without its text", () => {
  const hubNow = "2026-10-26T12:00:00.000Z";
  const planned = {
    role: "Product", eventId: "IC_again", url: "https://github.test/issues/1#IC_again", operationId: "a1".repeat(32), agentId: "agent-pm", messageId: "message-a1",
    start: "planned",
  };
  const issues = [{ issue: 1, checkpoint: "Hub" as const, events: [planned] }];
  const message = { issue: 1, role: "Product" as const, operationId: "a1".repeat(32), agentId: "agent-pm", messageId: "message-a1", eventId: "IC_again" };
  const hub = { issues, actions: [], now: hubNow, creation: null, message } as never;
  const report = reportDryRun({ state: { phase: "Ready", projectName: "yada", issues } as never, stages: { hub, archiving: null } as never, blocked: null });
  assert.deepEqual(report.effects, [{ kind: "message", issue: 1, agentId: "agent-pm", messageId: "message-a1", operationId: "a1".repeat(32) }]);
  assert.deepEqual(Object.keys(report.effects[0]), ["kind", "issue", "agentId", "messageId", "operationId"]);
});

test("an audit dry run lists the planned folder and the Auditor's creation after the flow's writes and before the planned archives", () => {
  const auditNow = "2026-10-29T13:00:00.000Z";
  const folder = "/audits/yada/5";
  const result = { issue: 5, operationId: "a5".repeat(32), agentId: "agent-a5", folder, start: "planned" as const };
  const creation = { issue: 5, operationId: "a5".repeat(32), agentId: "agent-a5", title: "YADA #5 Auditor", folder };
  const planned = { issue: 3, agentId: "agent-3a", operationId: "3a".repeat(32), workspaceId: "wks_3a", result: "planned" as const };
  const archiving = {
    repository: "example/one", checkout: "/srv/one", now: auditNow, retired: [], done: [5], limits: {}, checkpoint: "Done" as const, results: [planned], reason: null,
  };
  const idle = { phase: "Idle" as const, projectName: "yada" };
  const report = reportDryRun({
    state: { ...idle, audit: { results: [result] }, archive: { results: [planned] } } as never,
    stages: { audit: { now: auditNow, results: [result], creation }, archiving } as never, blocked: null,
  });
  assert.deepEqual(report, {
    dryRun: true, times: { dispatch: null, judging: null, archive: auditNow }, ...idle, audit: { results: [result] },
    effects: [
      { kind: "audit-folder", issue: 5, folder },
      { kind: "audit-creation", issue: 5, operationId: "a5".repeat(32), agentId: "agent-a5", title: "YADA #5 Auditor" },
      { kind: "archive", issue: 3, agentId: "agent-3a", operationId: "3a".repeat(32), workspaceId: "wks_3a" },
    ],
  });
  // A start that is not planned is no effect.
  const exists = reportDryRun({
    state: { ...idle, audit: { results: [{ ...result, start: "exists" }] } } as never,
    stages: { audit: { now: auditNow, results: [{ ...result, start: "exists" }], creation: null }, archiving: null } as never, blocked: null,
  });
  assert.deepEqual(exists.effects, []);
});

test("an audit dry run lists the planned outputs of an ended Auditor: a backlog issue with its repository, or the record line and the comment", () => {
  const auditNow = "2026-10-29T13:00:00.000Z";
  const result = { issue: 5, operationId: "a5".repeat(32), agentId: "agent-a5", folder: "/audits/yada/5", start: "exists" as const };
  const idle = { phase: "Idle" as const, projectName: "yada" };
  const effects = (outputs: unknown[]) => reportDryRun({
    state: { ...idle, audit: { results: [{ ...result, outputs }] } } as never,
    stages: { audit: { now: auditNow, results: [{ ...result, outputs }], creation: null }, archiving: null } as never, blocked: null,
  }).effects;
  assert.deepEqual(effects([{ write: "issue", result: "planned", title: "[agent-audit] first", repository: "example/yada" }]),
    [{ kind: "audit-issue", issue: 5, title: "[agent-audit] first", repository: "example/yada" }]);
  assert.deepEqual(effects([{ write: "record", result: "planned" }, { write: "comment", result: "planned" }]), [
    { kind: "audit-record", issue: 5 }, { kind: "audit-comment", issue: 5 },
  ]);
  // A write that is not planned is no effect.
  assert.deepEqual(effects([{ write: "issue", result: "failed", reason: "No." }]), []);
});

test("a hub-mode dry run lists a planned blocker notice as a notice effect before the card moves, and a held issue plans no effect", () => {
  const hubNow = "2026-10-26T12:00:00.000Z";
  const issues = [
    { issue: 1, checkpoint: "Held" as const, reason: "It waits for #7." },
    { issue: 2, checkpoint: "Hub" as const, events: [] },
  ];
  const hub = { issues, actions: [], now: hubNow, creation: null } as never;
  const flow = {
    now: hubNow, posting: null, moves: [{ issue: 2, itemId: "PVTI_2", board: { from: "Planned", to: "Stuck", result: "planned" } }],
    issues: [
      { issue: 1, step: null, report: { write: null, reason: "It waits for #7." } },
      { issue: 2, step: { action: { type: "Notice", id: "n-0123456789abcdef", body: "<!-- yada-notice:v1 {} -->" } }, report: { write: "notice", id: "n-0123456789abcdef", result: "planned", url: null } },
    ],
  } as never;
  const state = { phase: "Ready" as const, projectName: "widget", issues } as never;
  const report = reportDryRun({ state, stages: { hub, flow, archiving: null } as never, blocked: null });
  assert.deepEqual(report.effects, [
    { kind: "notice", issue: 2, noticeId: "n-0123456789abcdef" },
    { kind: "move", issue: 2, itemId: "PVTI_2", from: "Planned", to: "Stuck" },
  ]);
});

test("a planned card archive leaves the printed cardArchive results and follows the archive effects; a failed one and a reason stay", () => {
  const archiveNow = "2026-10-24T08:00:09.000Z";
  const planned = { issue: 2, agentId: "agent-2a", operationId: "2a".repeat(32), workspaceId: "wks_2a", result: "planned" as const };
  const archiving = { repository: "example/one", checkout: "/srv/one", now: archiveNow, retired: [], done: [2], checkpoint: "Done" as const, results: [planned], reason: null };
  const card = (issue: number, result: string, reason?: string) => ({ issue, itemId: `PVTI_${issue}`, result, ...reason === undefined ? {} : { reason } });
  const cards = [card(3, "planned"), card(4, "failed", "No read."), card(5, "planned")];
  const cardArchive = { repository: "example/one", checkout: "/srv/one", projectId: "PVT_one", checkpoint: "Done", results: cards, reason: null };
  const idle = { phase: "Idle" as const, projectName: "one" };
  const report = reportDryRun({ state: { ...idle, archive: { results: [planned] }, cardArchive: { results: cards } } as never, stages: { archiving, cardArchive } as never, blocked: null });
  assert.deepEqual(report, {
    dryRun: true, times: { dispatch: null, judging: null, archive: archiveNow }, ...idle, cardArchive: { results: [card(4, "failed", "No read.")] },
    effects: [
      { kind: "archive", issue: 2, agentId: "agent-2a", operationId: "2a".repeat(32), workspaceId: "wks_2a" },
      { kind: "card-archive", issue: 3, itemId: "PVTI_3" }, { kind: "card-archive", issue: 5, itemId: "PVTI_5" },
    ],
  });
  const onlyPlanned = reportDryRun({
    state: { ...idle, cardArchive: { results: [card(3, "planned")], reason: "Cannot archive done cards: Paseo is down." } } as never,
    stages: { archiving: { ...archiving, results: [] }, cardArchive: { ...cardArchive, results: [card(3, "planned")] } } as never, blocked: null,
  });
  assert.deepEqual(onlyPlanned, {
    dryRun: true, times: { dispatch: null, judging: null, archive: archiveNow }, ...idle, cardArchive: { results: [], reason: "Cannot archive done cards: Paseo is down." },
    effects: [{ kind: "card-archive", issue: 3, itemId: "PVTI_3" }],
  });
});

// The flow's retarget of a stacked pull request (Book chapter 22, "The stack of a sub-issue"): a dry run plans it and names the pull
// request and the new base.
test("a dry run of the flow plans the retarget of a stacked pull request with its pull request and base", async () => {
  const { reportDryRun } = await import("../src/dry-run.ts");
  const step = { action: { type: "Retarget", pullRequest: { id: "PR_40", number: 40, url: "https://github.test/pull/40" }, base: "dev" } };
  const flow = { now: "2026-11-24T12:00:00Z", issues: [{ issue: 12, step, report: { write: "retarget", id: "https://github.test/pull/40", result: "planned" } }], moves: [] };
  const report = reportDryRun({ state: { phase: "Ready", projectName: "one", issues: [] } as never, stages: { hub: { now: "2026-11-24T12:00:00Z", issues: [] }, flow, archiving: null } as never, blocked: null });
  assert.deepEqual(report.effects, [{ kind: "retarget", issue: 12, pullRequestId: "PR_40", base: "dev" }]);
});

test("a startup failure and Idle report null times and no effect, a blocked write becomes the top-level reason after the issues, and the same states give a byte-identical report", () => {
  const none = { dispatch: null, judging: null, archive: null };
  const failure = { phase: "Startup" as const, checkpoint: "BoardReadFailed" as const, projectName: "one", reason: "HTTP 502." };
  assert.deepEqual(reportDryRun({ state: failure, stages: null, blocked: null }), { dryRun: true, times: none, ...failure, effects: [] });
  const idle = { phase: "Idle" as const, projectName: "one" };
  assert.deepEqual(reportDryRun({ state: idle, stages: null, blocked: null }), { dryRun: true, times: none, ...idle, effects: [] });
  const hubNow = "2026-10-26T12:00:00.000Z";
  const issues = [{ issue: 1, checkpoint: "Hub" as const, events: [] }];
  const input = () => ({
    state: { phase: "Ready", projectName: "one", issues } as never, stages: { hub: { issues, actions: [], now: hubNow, creation: null }, archiving: null } as never,
    blocked: "github mutation",
  });
  const report = reportDryRun(input());
  assert.deepEqual(Object.keys(report), ["dryRun", "times", "phase", "projectName", "issues", "reason", "effects"]);
  assert.equal((report as { reason?: string }).reason, "The dry run blocked a write: github mutation.");
  assert.equal(JSON.stringify(reportDryRun(input())), JSON.stringify(report));
});
