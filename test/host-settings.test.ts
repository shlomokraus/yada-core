import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

// The host settings (Book chapter 3, "The local override", and chapter 11, "The host file"). The tracked policy of a project holds its
// rules. The local override projects/<name>/config.local.json holds only the locations of one host. The host file yada.local.json holds
// the timer's project list and its incident project. The modules load inside the tests, as they did while the tests were marked todo.
const startup = () => import("../src/startup.ts") as Promise<Record<string, any>>;
const timer = () => import("../src/timer.ts") as Promise<Record<string, any>>;
const runner = () => import("../src/timer-runner.ts") as Promise<Record<string, any>>;
const files = () => import("../src/project-files.ts") as Promise<Record<string, any>>;
const apps = () => import("../src/github-app.ts") as Promise<Record<string, any>>;
const logins = () => import("../src/github-login.ts") as Promise<Record<string, any>>;
const hooks = () => import("../src/timer-hooks.ts") as Promise<Record<string, any>>;

const roles = { Product: { provider: "claude" }, Architect: { provider: "claude" } };
const github = { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } };
const hook = (name: string, run: string[]) => ({ name, on: "timer-failing", timeoutSeconds: 30, run });

// A project of the app mode: two GitHub Apps, and a hook whose settings argument the local override gives.
const appProject = {
  github, owner: "alice",
  dispatch: {
    checkout: "/srv/tracked/one", baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile: "/srv/tracked/decisions-key", roles,
    githubApps: {
      author: { appId: 1, keyFile: "/srv/tracked/author.pem", login: "author-bot[bot]", userId: 11 },
      reviewer: { appId: 2, keyFile: "/srv/tracked/reviewer.pem", login: "reviewer-bot[bot]", userId: 12 },
    },
    hooks: [hook("alert", ["node", "projects/one/hooks/alert.ts", "--settings", "{settings}"]), hook("plain", ["node", "projects/one/hooks/plain.ts"])],
  },
};

// A project of the login mode: one login and no apps.
const loginProject = {
  github: { ...github, repository: "example/two" }, owner: "alice",
  dispatch: {
    checkout: "/srv/tracked/two", baseBranch: "main", agentLogin: "agent-login", decisionsKeyFile: "/srv/tracked/decisions-key", roles,
    githubLogin: { login: "agent-login", name: "Agent", email: "agent@example.com" },
  },
};

// The same project with a hook that needs no settings file, so it loads without a local override.
const plainProject = { ...appProject, dispatch: { ...appProject.dispatch, hooks: [appProject.dispatch.hooks[1]] } };

const hostLocal = {
  dispatch: {
    checkout: "/hosts/a/one", decisionsKeyFile: "/hosts/a/decisions-key",
    githubApps: { author: { keyFile: "/hosts/a/author.pem" } },
    hooks: { alert: { settings: "/hosts/a/alert.json" } },
  },
};

async function load(configuration: unknown, localOverride?: string | null, projectName = "one") {
  const { step } = await startup();
  const input = { type: "ProjectConfigRead", contents: JSON.stringify(configuration), ...localOverride === undefined ? {} : { localOverride } };
  return step({ phase: "Startup", checkpoint: "LoadProject", projectName }, input);
}

test("a legacy local override with only the board still loads and selects the board", async () => {
  const { state, actions } = await load(plainProject, JSON.stringify({ github: { boardOwner: "shared-org", project: 42 } }));
  assert.equal(state.checkpoint, "ProjectLoaded", state.reason);
  assert.deepEqual([state.configuration.github.boardOwner, state.configuration.github.project], ["shared-org", 42]);
  assert.deepEqual([actions[0].type, actions[0].boardOwner, actions[0].project], ["ReadBoard", "shared-org", 42]);
  // The tracked host locations stay when the local override does not set them.
  assert.equal(state.configuration.dispatch.checkout, "/srv/tracked/one");
});

test("the local override replaces only the host locations, and the tracked value applies without it", async () => {
  const { state } = await load(appProject, JSON.stringify(hostLocal));
  assert.equal(state.checkpoint, "ProjectLoaded", state.reason);
  const { dispatch } = state.configuration;
  assert.equal(dispatch.checkout, "/hosts/a/one");
  assert.equal(dispatch.decisionsKeyFile, "/hosts/a/decisions-key");
  assert.deepEqual(dispatch.githubApps.author, { appId: 1, keyFile: "/hosts/a/author.pem", login: "author-bot[bot]", userId: 11 });
  assert.deepEqual(dispatch.githubApps.reviewer, appProject.dispatch.githubApps.reviewer);
  assert.deepEqual(dispatch.hooks.map((each: { run: string[] }) => each.run), [
    ["node", "projects/one/hooks/alert.ts", "--settings", "/hosts/a/alert.json"], ["node", "projects/one/hooks/plain.ts"],
  ]);
  assert.equal(dispatch.agentLogin, "agent-bot");
  // The same inputs give the same configuration.
  assert.deepEqual((await load(appProject, JSON.stringify(hostLocal))).state, state);
});

test("a hook with the {settings} argument needs its settings in the local override", async () => {
  const missing = await load(appProject);
  assert.equal(missing.state.checkpoint, "ProjectLoadFailed");
  assert.match(missing.state.reason, /dispatch\.hooks\.alert\.settings/);
  assert.deepEqual(missing.actions, []);
  const plain = await load(appProject, JSON.stringify({ dispatch: { hooks: { plain: { settings: "/hosts/a/plain.json" } } } }));
  assert.equal(plain.state.checkpoint, "ProjectLoadFailed");
  assert.match(plain.state.reason, /\{settings\}/);
});

// Host settings cannot change an identity, a gate, a policy, or a command: each other key fails before the board read and before a write.
test("an unknown or disallowed local key fails the load before any action", async () => {
  const disallowed: unknown[] = [
    { owner: "mallory" },
    { admitters: ["mallory"] },
    { answerLogin: "mallory" },
    { github: { repository: "other/repo", boardOwner: "shared-org", project: 42 } },
    { github: { boardOwner: "shared-org" } },
    { dispatch: { agentLogin: "mallory" } },
    { dispatch: { humanMerge: true } },
    { dispatch: { delivery: { requiredChecks: [] } } },
    { dispatch: { approvalRule: { words: "approve all", at: "2026-12-01T00:00:00Z" } } },
    { dispatch: { roles: { Worker: { provider: "claude" } } } },
    { dispatch: { githubLogin: { login: "mallory", name: "M", email: "m@example.com" } } },
    { dispatch: { githubApps: { author: { login: "mallory[bot]" } } } },
    { dispatch: { githubApps: { author: { appId: 9 } } } },
    { dispatch: { githubApps: { other: { keyFile: "/hosts/a/other.pem" } } } },
    { dispatch: { hooks: { alert: { run: ["sh", "-c", "true"] } } } },
    { dispatch: { hooks: { unknown: { settings: "/hosts/a/x.json" } } } },
    { dispatch: { hooks: [hook("alert", ["true"])] } },
    { dispatch: { checkout: "relative/one" } },
    { dispatch: { decisionsKeyFile: "" } },
    { dispatch: { githubApps: { author: { keyFile: "author.pem" } } } },
    { dispatch: { hooks: { alert: { settings: "alert.json" } } } },
    [],
    "text",
  ];
  for (const value of disallowed) {
    const { state, actions } = await load(appProject, JSON.stringify(value));
    assert.equal(state.checkpoint, "ProjectLoadFailed", JSON.stringify(value));
    assert.match(state.reason, /^Local configuration projects\/one\/config\.local\.json /, JSON.stringify(value));
    assert.deepEqual(actions, [], JSON.stringify(value));
  }
  for (const [value, reason] of [["{", /valid JSON/], [null, /Cannot read projects\/one\/config\.local\.json/]] as const) {
    const { state, actions } = await load(appProject, value);
    assert.equal(state.checkpoint, "ProjectLoadFailed");
    assert.match(state.reason, reason);
    assert.deepEqual(actions, []);
  }
});

test("both auth modes: the app mode takes the local key file, and the login mode takes no app from the local override", async () => {
  const { projectRequest } = await apps();
  const { projectLogin } = await logins();
  const request = projectRequest("one", JSON.stringify(appProject), JSON.stringify(hostLocal));
  assert.equal(request.keyFile, "/hosts/a/author.pem");
  assert.equal(request.appId, 1);
  assert.equal(projectRequest("one", JSON.stringify(appProject), JSON.stringify({ dispatch: { hooks: hostLocal.dispatch.hooks } })).keyFile, "/srv/tracked/author.pem");
  const login = JSON.stringify(loginProject);
  assert.equal(projectLogin("two", login, JSON.stringify({ dispatch: { checkout: "/hosts/b/two" } })), "agent-login");
  assert.ok(projectRequest("two", login, JSON.stringify({ dispatch: { githubApps: { author: { keyFile: "/hosts/b/author.pem" } } } })) instanceof Error);
  const loaded = await load(loginProject, JSON.stringify({ dispatch: { checkout: "/hosts/b/two" } }), "two");
  assert.equal(loaded.state.configuration.dispatch.checkout, "/hosts/b/two");
  assert.deepEqual(loaded.state.configuration.dispatch.githubLogin, loginProject.dispatch.githubLogin);
});

test("a local dispatch setting needs a tracked dispatch", async () => {
  const { state } = await load({ github, owner: "alice" }, JSON.stringify({ dispatch: { checkout: "/hosts/a/one" } }));
  assert.equal(state.checkpoint, "ProjectLoadFailed");
  assert.match(state.reason, /dispatch/);
});

test("the host file gives the timer's projects and incident project, and rejects other keys", async () => {
  const { timerHost } = await timer();
  assert.deepEqual(timerHost(null), { projects: null, incidentProject: null });
  assert.deepEqual(timerHost('{"timer":{"projects":["one","two"],"incidentProject":"one"}}'), { projects: ["one", "two"], incidentProject: "one" });
  assert.deepEqual(timerHost('{"timer":{"projects":["two"]}}'), { projects: ["two"], incidentProject: null });
  for (const text of [
    "{", "[]", '{"other":1}', '{"timer":{"projects":[]}}', '{"timer":{"projects":["../x"]}}', '{"timer":{"projects":["one","one"]}}',
    '{"timer":{"incidentProject":""}}', '{"timer":{"owner":"mallory"}}', '{"timer":{"projects":"one"}}',
  ]) {
    const result = timerHost(text);
    assert.equal(typeof result, "string", text);
    assert.match(result, /^yada\.local\.json /, text);
  }
});

test("the timer's project list: YADA_TIMER_PROJECTS, then the host file, and without both no pass runs", async () => {
  const { timerProjectList } = await timer();
  assert.deepEqual(timerProjectList("two", ["one"]), { ok: true, projects: ["two"] });
  assert.deepEqual(timerProjectList(undefined, ["one"]), { ok: true, projects: ["one"] });
  const none = timerProjectList(undefined, null);
  assert.equal(none.ok, false);
  assert.match(none.reason, /timer\.projects .*yada\.local\.json.*YADA_TIMER_PROJECTS/);
});

test("the incident target is the host file's incident project, and none without it", async () => {
  const { incidentTarget } = await runner();
  const one = JSON.stringify(plainProject);
  assert.deepEqual(incidentTarget("one", one), { repository: "example/one", owner: "alice", agentLogin: "agent-bot" });
  assert.equal(incidentTarget("one", null), 'Cannot read configuration for project "one".');
  assert.match(incidentTarget(null, one), /timer\.incidentProject/);
  assert.match(incidentTarget(null, null, "1"), /YADA_TIMER_NO_INCIDENTS=1/);
  assert.match(incidentTarget("one", one, undefined, "{"), /config\.local\.json/);
});

async function root(t: TestContext, entries: Record<string, string>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "yada-host-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(entries)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), text);
  }
  return directory;
}

// Two hosts run the same projects from two roots. Each root has its own host file and local overrides, and neither sees the other's.
test("two host roots read their own project lists, local overrides, and hook settings", async (t) => {
  const { readProjectFiles } = await files();
  const { readTimerHost } = await runner();
  const { timerHookSettings } = await hooks();
  const { projectRequest } = await apps();
  const tracked = { "projects/one/config.json": JSON.stringify(appProject), "projects/two/config.json": JSON.stringify(loginProject) };
  const a = await root(t, {
    ...tracked, "yada.local.json": '{"timer":{"projects":["one"],"incidentProject":"one"}}',
    "projects/one/config.local.json": JSON.stringify(hostLocal),
  });
  const b = await root(t, {
    ...tracked, "yada.local.json": '{"timer":{"projects":["two"]}}',
    "projects/one/config.local.json": JSON.stringify({ dispatch: { githubApps: { author: { keyFile: "/hosts/b/author.pem" } }, hooks: { alert: { settings: "/hosts/b/alert.json" } } } }),
    "projects/two/config.local.json": JSON.stringify({ dispatch: { checkout: "/hosts/b/two" } }),
  });
  assert.deepEqual(await readTimerHost(a), { projects: ["one"], incidentProject: "one" });
  assert.deepEqual(await readTimerHost(b), { projects: ["two"], incidentProject: null });
  const keyFile = async (directory: string) => {
    const read = await readProjectFiles(join(directory, "projects"), "one");
    return projectRequest("one", read.contents, read.localOverride).keyFile;
  };
  assert.equal(await keyFile(a), "/hosts/a/author.pem");
  assert.equal(await keyFile(b), "/hosts/b/author.pem");
  const settings = async (directory: string) => {
    const read = await readProjectFiles(join(directory, "projects"), "one");
    return timerHookSettings(read.contents, "one", read.localOverride)[0].run.at(-1);
  };
  assert.equal(await settings(a), "/hosts/a/alert.json");
  assert.equal(await settings(b), "/hosts/b/alert.json");
  assert.deepEqual(await readProjectFiles(join(a, "projects"), "two"), { status: "read", contents: JSON.stringify(loginProject) });
  assert.deepEqual(await readProjectFiles(join(a, "projects"), "missing"), { status: "missing" });
  // A host without the host file has no list, and an unreadable host file is a reason.
  const bare = await root(t, tracked);
  assert.deepEqual(await readTimerHost(bare), { projects: null, incidentProject: null });
  await mkdir(join(bare, "yada.local.json"));
  assert.equal(typeof await readTimerHost(bare), "string");
  // An unreadable local override is null, so the load fails with its read reason.
  await mkdir(join(bare, "projects", "one", "config.local.json"));
  assert.deepEqual(await readProjectFiles(join(bare, "projects"), "one"), { status: "read", contents: JSON.stringify(appProject), localOverride: null });
});

test("the portable core names no host home path, key, or token, and the host files are ignored by git", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const source = new URL("../src/", import.meta.url);
  for (const name of await readdir(source)) {
    if (!name.endsWith(".ts")) continue;
    const text = await readFile(new URL(name, source), "utf8");
    assert.doesNotMatch(text, /["'`]\/(home|Users)\/[^"'`]/, name);
    assert.doesNotMatch(text, /\bgh[opsu]_[A-Za-z0-9]{20,}/, name);
  }
  const ignored = await readFile(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(ignored, /^\/yada\.local\.json$/m);
  assert.match(ignored, /^\/projects\/\*\/config\.local\.json$/m);
});
