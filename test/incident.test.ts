import assert from "node:assert/strict";
import test from "node:test";

import {
  applyIncidentWrite, failingBody, incidentCandidate, incidentMarker, incidentStep, incidentTitle, incidentView, needsIncidentRead, recoveredMarker, recoveryBody,
} from "../src/incident.ts";
import * as incident from "../src/incident.ts";
import * as timer from "../src/timer.ts";

const commit = "c".repeat(40);
const at = (minute: number) => new Date(Date.UTC(2026, 9, 24, 8, minute)).toISOString();
const limits = { busyLimitMs: 600_000, passLimitMs: 600_000 };
const boardFailed = JSON.stringify({ phase: "Startup", checkpoint: "BoardReadFailed", projectName: "yada", reason: 'Cannot read the board for project "yada": GitHub returned HTTP 502.' });
const outcome = (minute: number, exitStatus: number, stdout = "") => ({
  kind: "pass", project: "yada", commit, startedAt: at(minute), endedAt: at(minute), exitStatus, signal: null, timedOut: false, stdout,
});

// The records of failed passes at minutes 0, 1, …, then the given further outcomes, folded as rounds fold them.
function records(failures: number, ...more: unknown[]) {
  const list: any[] = [];
  const outcomes = [...Array.from({ length: failures }, (_, minute) => outcome(minute, 1, boardFailed)), ...more];
  for (const item of outcomes) list.push(timer.classify(item, list.at(-1) ?? null, limits));
  return list;
}
const healthyAfter = (failures: number) => records(failures, outcome(failures, 0)).at(-1);
const busyOutput = JSON.stringify({ phase: "Startup", checkpoint: "ProjectLockFailed", projectName: "yada", reason: 'Cannot lock project "yada": Another Tracker run holds the project lock.' });

const marker = '<!-- yada-incident:v1 {"project":"yada"} -->';
const recovered = '<!-- yada-incident-recovered:v1 {"project":"yada"} -->';
const tenthBody = [
  marker,
  `@alice The YADA timer has failed 10 passes in a row for project "yada" since ${at(0)}.`,
  'Last result: exit status 1, BoardReadFailed: Cannot read the board for project "yada": GitHub returned HTTP 502.',
  "The timer log on the host has every pass. YADA will comment and close this issue when a pass succeeds again.",
].join("\n");

const issue = (number: number, body: string, { state = "OPEN", author = "agent-bot" } = {}) => ({ id: `I_${number}`, number, state, body, author });
const comment = (id: number, body: string, author: string | null = "agent-bot") => ({
  id: `IC_${id}`, url: `https://github.test/issues/20#issuecomment-${id}`, body, author, editor: null, createdAt: at(id), lastEditedAt: null,
});
const view = (open: boolean, phase: "failing" | "recovered") => ({ issue: { id: "I_20", number: 20, open, phase } });

test("the markers, the title, and the wording are exact", () => {
  assert.equal(incidentMarker("yada"), marker);
  assert.equal(recoveredMarker("yada"), recovered);
  assert.equal(incidentMarker('a"b'), '<!-- yada-incident:v1 {"project":"a\\"b"} -->');
  assert.equal(incidentTitle("yada"), "Tracker incident: project yada");
  assert.equal(failingBody(records(10).at(-1), "alice"), tenthBody);
  assert.equal(recoveryBody(healthyAfter(12)), `${recovered}\nThe YADA timer recovered for project "yada" at ${at(12)} after 12 failed passes.`);
  // A record without recovery data, after the record window lost the streak, names only the time.
  assert.equal(recoveryBody(records(0, outcome(30, 0))[0]), `${recovered}\nThe YADA timer recovered for project "yada" at ${at(30)}.`);
  // A reason that does not end a sentence gets the period; a skipped round has no exit status and no pass.
  const skipped = records(9, { kind: "skipped", project: "yada", commit, startedAt: at(9), endedAt: at(9), reason: "Code update failed: git fetch failed: fatal: unable to access" }).at(-1);
  assert.equal(failingBody(skipped, "alice").split("\n")[2], "Last result: exit status none, no pass: Code update failed: git fetch failed: fatal: unable to access.");
});

test("the incident issue is the agent's issue whose body starts with the project's marker; the lowest number wins", () => {
  const issues = [
    issue(31, `${marker}\nlater copy`),
    issue(20, `${marker}\r\nfirst`, { state: "CLOSED" }),
    issue(12, `${marker}\nby someone else`, { author: "mallory" }),
    issue(8, '<!-- yada-incident:v1 {"project":"another"} -->\nanother project'),
    issue(5, `text first\n${marker}`),
  ];
  assert.equal(incidentCandidate(issues, "yada", "agent-bot").number, 20);
  assert.equal(incidentCandidate(issues, "another", "agent-bot").number, 8);
  assert.equal(incidentCandidate(issues, "third", "agent-bot"), null);
  assert.deepEqual(incidentView([], [], "yada", "agent-bot"), { issue: null });
  assert.deepEqual(incidentView(issues, [], "yada", "agent-bot"), { issue: { id: "I_20", number: 20, open: false, phase: "failing" } });
});

test("the phase is the newest marker by the agent among the body and the comments; other authors and projects do not count", () => {
  const issues = [issue(20, `${marker}\nbody`)];
  const phase = (comments: unknown[]) => incidentView(issues, comments, "yada", "agent-bot").issue.phase;
  assert.equal(phase([comment(1, `${recovered}\nrecovered`)]), "recovered");
  assert.equal(phase([comment(1, `${recovered}\nrecovered`), comment(2, `${marker}\nfailing again`)]), "failing");
  assert.equal(phase([comment(1, `${recovered}\r\nrecovered`), comment(2, `${marker}\ncopied`, "mallory"), comment(3, "Thanks!", "alice")]), "recovered");
  assert.equal(phase([comment(1, `${recovered}\nrecovered`, null)]), "failing");
  assert.equal(phase([comment(1, '<!-- yada-incident-recovered:v1 {"project":"another"} -->')]), "failing");
  assert.equal(phase([comment(1, `quoted\n${recovered}`)]), "failing");
});

test("each row of the incident table", () => {
  const tenth = records(10).at(-1);
  const healthy = healthyAfter(10);
  assert.deepEqual(incidentStep(tenth, { issue: null }, "alice"), { type: "CreateIssue", title: "Tracker incident: project yada", body: tenthBody });
  assert.deepEqual(incidentStep(tenth, view(false, "recovered"), "alice"), { type: "ReopenIssue", id: "I_20" });
  assert.deepEqual(incidentStep(tenth, view(true, "recovered"), "alice"), { type: "AddComment", id: "I_20", kind: "failing", body: tenthBody });
  assert.equal(incidentStep(tenth, view(true, "failing"), "alice"), null);
  // The owner closed the incident during the streak. YADA does not reopen it.
  assert.equal(incidentStep(tenth, view(false, "failing"), "alice"), null);
  assert.deepEqual(incidentStep(healthy, view(true, "failing"), "alice"), { type: "AddComment", id: "I_20", kind: "recovery", body: recoveryBody(healthy) });
  assert.deepEqual(incidentStep(healthy, view(false, "failing"), "alice"), { type: "AddComment", id: "I_20", kind: "recovery", body: recoveryBody(healthy) });
  assert.deepEqual(incidentStep(healthy, view(true, "recovered"), "alice"), { type: "CloseIssue", id: "I_20" });
  assert.equal(incidentStep(healthy, view(false, "recovered"), "alice"), null);
  assert.equal(incidentStep(healthy, { issue: null }, "alice"), null);
  for (const record of [records(0, outcome(0, 1, busyOutput))[0], records(9).at(-1)]) {
    for (const current of [{ issue: null }, view(true, "failing"), view(false, "failing"), view(true, "recovered"), view(false, "recovered")]) {
      assert.equal(incidentStep(record, current, "alice"), null, `${record.classification} ${record.streak} ${JSON.stringify(current)}`);
    }
  }
});

test("a busy pass after an incident posts nothing, and only healthy records and failures at the threshold need a read", () => {
  const busyInStreak = records(10, outcome(10, 1, busyOutput)).at(-1);
  assert.equal(busyInStreak.classification, "busy");
  assert.equal(busyInStreak.streak, 10);
  assert.equal(incidentStep(busyInStreak, { issue: null }, "alice"), null);
  assert.deepEqual([busyInStreak, records(9).at(-1), records(10).at(-1), healthyAfter(1), records(0, outcome(0, 3))[0]].map((record) => needsIncidentRead(record)), [false, false, true, true, true]);
});

// A small GitHub of incident issues and their markers, driven through incidentStep and applyIncidentWrite as a round drives them.
// crash stops the round after the given number of confirmed writes. fail makes the next write fail. writes lists every write.
function incidents() {
  const state = { issue: null as null | { open: boolean; markers: string[] }, writes: [] as string[], fail: 0 };
  const current = () => state.issue ? { issue: { id: "I_20", number: 20, open: state.issue.open, phase: state.issue.markers.at(-1) === recovered ? "recovered" : "failing" } } : { issue: null };
  function round(record: unknown, crash = Infinity) {
    let seen = current();
    for (let writes = 0; writes < 3 && writes < crash; writes += 1) {
      const action = incidentStep(record, seen, "alice");
      if (!action) break;
      if (state.fail > 0) {
        state.fail -= 1;
        break;
      }
      state.writes.push(action.type === "AddComment" ? `${action.type} ${action.kind}` : action.type);
      if (action.type === "CreateIssue") state.issue = { open: true, markers: [action.body.split("\n")[0]] };
      if (action.type === "ReopenIssue") state.issue!.open = true;
      if (action.type === "CloseIssue") state.issue!.open = false;
      if (action.type === "AddComment") state.issue!.markers.push(action.body.split("\n")[0]);
      seen = applyIncidentWrite(seen, action, action.type === "CreateIssue" ? { id: "I_20", number: 20 } : null);
      assert.deepEqual(seen, current(), "The applied write must give the view that a fresh read gives.");
    }
  }
  return { state, round };
}

test("9 failures post nothing, the 10th opens one incident, and 50 more failures post nothing (AC-8, AC-9)", () => {
  const github = incidents();
  const list = records(60);
  for (const record of list.slice(0, 9)) github.round(record);
  assert.deepEqual(github.state.writes, []);
  github.round(list[9]);
  assert.deepEqual(github.state.writes, ["CreateIssue"]);
  for (const record of list.slice(10)) github.round(record);
  assert.deepEqual(github.state.writes, ["CreateIssue"]);
});

test("a recovery posts one comment and closes the incident, and later healthy passes post nothing (AC-10)", () => {
  const github = incidents();
  const list = records(12, outcome(12, 3), outcome(13, 0), outcome(14, 0));
  for (const record of list) github.round(record);
  assert.deepEqual(github.state.writes, ["CreateIssue", "AddComment recovery", "CloseIssue"]);
  assert.equal(github.state.issue!.open, false);
});

test("a new streak reopens the incident with one comment, also after a stop between the reopen and its comment", () => {
  for (const crash of [Infinity, 1]) {
    const github = incidents();
    for (const record of records(10, outcome(10, 0))) github.round(record);
    const second = records(10, outcome(10, 0), ...Array.from({ length: 12 }, (_, index) => outcome(11 + index, 1, boardFailed)));
    for (const record of second.slice(11, 20)) github.round(record);
    github.round(second[20], crash);
    for (const record of second.slice(21)) github.round(record);
    assert.deepEqual(github.state.writes, ["CreateIssue", "AddComment recovery", "CloseIssue", "ReopenIssue", "AddComment failing"], `crash ${crash}`);
    assert.equal(github.state.issue!.open, true);
  }
});

test("a stop between the recovery comment and the close completes the close in the next round without a second comment", () => {
  const github = incidents();
  const list = records(10, outcome(10, 0), outcome(11, 0));
  for (const record of list.slice(0, 10)) github.round(record);
  github.round(list[10], 1);
  assert.deepEqual(github.state.writes, ["CreateIssue", "AddComment recovery"]);
  github.round(list[11]);
  assert.deepEqual(github.state.writes, ["CreateIssue", "AddComment recovery", "CloseIssue"]);
});

test("a failed incident post is retried by later failing passes and appears once (AC-11)", () => {
  const github = incidents();
  const list = records(14);
  for (const record of list.slice(0, 9)) github.round(record);
  github.state.fail = 2;
  github.round(list[9]);
  github.round(list[10]);
  assert.deepEqual(github.state.writes, []);
  github.round(list[11]);
  for (const record of list.slice(12)) github.round(record);
  assert.deepEqual(github.state.writes, ["CreateIssue"]);
  assert.match(github.state.issue!.markers[0], /yada-incident:v1/);
});

test("after a restart that lost the records, an open incident posts nothing while passes fail and recovers once (AC-12)", () => {
  const github = incidents();
  for (const record of records(10)) github.round(record);
  // The restart: the fold starts again from no previous record. The incident issue is the authority.
  const restarted = records(15, outcome(15, 0), outcome(16, 0));
  for (const record of restarted.slice(0, 15)) github.round(record);
  assert.deepEqual(github.state.writes, ["CreateIssue"]);
  const lost = records(0, outcome(20, 0))[0];
  github.round(lost);
  assert.deepEqual(github.state.writes, ["CreateIssue", "AddComment recovery", "CloseIssue"]);
  github.round(records(0, outcome(21, 0))[0]);
  assert.deepEqual(github.state.writes, ["CreateIssue", "AddComment recovery", "CloseIssue"]);
});

test("a StartUncertain issue that resolves in the next pass reports no incident (AC-13)", () => {
  const github = incidents();
  for (const record of records(1, outcome(1, 0))) github.round(record);
  assert.deepEqual(github.state.writes, []);
});

test("applying a write needs the incident issue, and a created one needs its ID and number", () => {
  assert.throws(() => applyIncidentWrite({ issue: null }, { type: "CloseIssue", id: "I_20" }), /needs an incident issue/);
  assert.throws(() => applyIncidentWrite({ issue: null }, { type: "CreateIssue", title: "t", body: "b" }), /needs its ID and number/);
});

// The incident file (#254 C-5): the views of the last read, which count for 60 minutes from readAt.
const readAt = "2026-10-24T08:00:00.000Z";
const views = (entries: Record<string, unknown>) => new Map(Object.entries(entries));
const fileText = (fields: Record<string, unknown>) => JSON.stringify({ version: 1, readAt, views: { yada: { issue: null } }, ...fields });

test("the incident file counts when it is well formed, at or after its readAt, and under 60 minutes old", () => {
  const stored = views({ yada: view(true, "failing"), another: { issue: null } });
  const text = incident.incidentFileText(readAt, stored);
  assert.deepEqual(JSON.parse(text), { version: 1, readAt, views: { yada: view(true, "failing"), another: { issue: null } } });
  assert.deepEqual(incident.incidentViews(text, readAt), stored);
  assert.deepEqual(incident.incidentViews(text, "2026-10-24T08:59:59.999Z"), stored);
  assert.equal(incident.incidentViews(text, "2026-10-24T09:00:00.000Z"), null);
  // A readAt in the future, after a clock change, does not count.
  assert.equal(incident.incidentViews(text, "2026-10-24T07:59:59.999Z"), null);
  assert.equal(incident.incidentViews(null, readAt), null);
  for (const malformed of [
    "", "{", "null", "[]", fileText({ version: 2 }), fileText({ readAt: 1 }), fileText({ readAt: "soon" }), fileText({ views: null }), fileText({ views: [] }),
    fileText({ views: { yada: null } }), fileText({ views: { yada: {} } }), fileText({ views: { yada: { issue: { ...view(true, "failing").issue, phase: "closed" } } } }),
    fileText({ views: { yada: { issue: { ...view(true, "failing").issue, open: "yes" } } } }), fileText({ views: { yada: { issue: { ...view(true, "failing").issue, number: "20" } } } }),
    fileText({ views: { yada: { issue: { ...view(true, "failing").issue, id: 20 } } } }),
  ]) {
    assert.equal(incident.incidentViews(malformed, readAt), null, malformed);
  }
});

test("a record causes an incident read only without a counted file, without the project's view, or when its view gives a write", () => {
  const tenth = records(10).at(-1);
  const healthy = healthyAfter(10);
  const ninth = records(9).at(-1);
  const busy = records(10, outcome(10, 1, busyOutput)).at(-1);
  const pairs = [{ issue: null }, view(true, "failing"), view(false, "failing"), view(true, "recovered"), view(false, "recovered")];
  const due = (record: unknown) => pairs.map((current) => incident.incidentReadDue(record, views({ yada: current }), "alice"));
  assert.deepEqual(due(tenth), [true, false, false, true, true]);
  assert.deepEqual(due(healthy), [false, true, true, true, false]);
  assert.deepEqual(due(ninth), [false, false, false, false, false]);
  assert.deepEqual(due(busy), [false, false, false, false, false]);
  for (const missing of [null, views({}), views({ another: view(true, "failing") })]) {
    assert.deepEqual([tenth, healthy, ninth, busy].map((record) => incident.incidentReadDue(record, missing, "alice")), [true, true, false, false]);
  }
  // The threshold of the round applies to both rules.
  assert.equal(incident.incidentReadDue(ninth, views({ yada: { issue: null } }), "alice", 9), true);
});

test("a stall alert comments on the lowest open stall issue by the login, or else opens one, and mentions the owner (#620)", () => {
  const { stallAlertStep, stallBody, stallMarker } = incident;
  const body = stallBody("alice", 37, "2026-11-11T08:12:05.000Z", 300_000);
  assert.equal(body, [
    "<!-- yada-timer-stall:v1 -->",
    "@alice Round 37 of the YADA timer has written no log line for 300 s, since 2026-11-11T08:12:05.000Z. A pass or the round can hang.",
    "The loop stops the round at the round limit. Check the timer log on the host and `npm run timer:status`. Close this issue when the timer runs again.",
  ].join("\n"));
  assert.equal(stallMarker, "<!-- yada-timer-stall:v1 -->");
  const issue = (number: number, state: string, author: string | null, text = body) => ({ id: `I_${number}`, number, state, body: text, author });
  assert.deepEqual(stallAlertStep([], "agent-bot", body), { type: "CreateIssue", title: "Timer stall", body });
  // Closed issues, issues by others, and other markers do not count.
  assert.deepEqual(stallAlertStep([
    issue(5, "CLOSED", "agent-bot"), issue(6, "OPEN", "someone"), issue(7, "OPEN", "agent-bot", '<!-- yada-incident:v1 {"project":"yada"} -->\nx'),
  ], "agent-bot", body), { type: "CreateIssue", title: "Timer stall", body });
  assert.deepEqual(stallAlertStep([issue(9, "OPEN", "agent-bot"), issue(8, "OPEN", "agent-bot", "<!-- yada-timer-stall:v1 -->\r\nolder")], "agent-bot", body),
    { type: "AddComment", id: "I_8", body });
});
