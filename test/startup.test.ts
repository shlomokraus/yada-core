import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as startup from "../src/startup.ts";
import { doneIssues, start, step } from "../src/startup.ts";
import type { BoardItem, BoardMetadata, LoadProjectState, ProjectLoadedState } from "../src/startup.ts";

const loadOne: LoadProjectState = Object.freeze({
  phase: "Startup",
  checkpoint: "LoadProject",
  projectName: "one",
});

const loadedOne: ProjectLoadedState = Object.freeze({
  phase: "Startup",
  checkpoint: "ProjectLoaded",
  projectName: "one",
  configuration: { github: { repository: "example/one", project: 7 }, owner: "alice", admitters: [], dispatch: null },
});

function failedOne(reason: string) {
  return {
    state: { phase: "Startup", checkpoint: "ProjectLoadFailed", projectName: "one", reason },
    actions: [],
  };
}

function issue(
  number: number,
  status: string | null,
  { labels = [], parent = null, fields, labelChanges = [] }: {
    labels?: string[] | null; parent?: number | null; fields?: Record<string, string>; labelChanges?: BoardItem["labelChanges"];
  } = {},
): BoardItem {
  return { issue: number, issueId: `I_${number}`, itemId: `PVTI_${number}`, status, labels, labelChanges, parent, ...fields ? { fields } : {} } as BoardItem;
}

// The Ready entry of an admitted issue from issue(): its parent, its node ID, and its card. The admission time and the first step come
// from its admission record.
function admittedEntry(number: number, status: string, parent: number | null = null) {
  return { issue: number, parent, issueId: `I_${number}`, itemId: `PVTI_${number}`, status };
}

// The board's node ID and its Status field, as the board read returns them.
const board: BoardMetadata = {
  projectId: "PVT_one",
  status: { fieldId: "PVTSSF_status", options: [{ id: "o-planned", name: "Planned" }, { id: "o-work", name: "In work" }, { id: "o-stuck", name: "Stuck" }, { id: "o-done", name: "Done" }] },
};

// The owner's statement of the board writers in a test configuration, for the owner alice and no admitters (#330 C-6).
const writers = { owner: "alice", admitters: [], date: "2026-10-31" };
// The board's workflows as the board read gives them: only the permitted default is enabled.
const workflows = { totalCount: 2, nodes: [{ name: "Auto-add sub-issues to project", enabled: true }, { name: "Item closed", enabled: false }] };

test("the project configuration passes excluded Project IDs to the board reader", () => {
  const contents = JSON.stringify({ github: { repository: "example/one", project: 7, excludedProjectIds: ["PVT_live"], boardWriters: writers }, owner: "alice" });
  const loaded = step(loadOne, { type: "ProjectConfigRead", contents });
  assert.deepEqual(loaded.actions, [{ type: "ReadBoard", repository: "example/one", project: 7, excludedProjectIds: ["PVT_live"] }]);
  assert.deepEqual((loaded.state as ProjectLoadedState).configuration.github.excludedProjectIds, ["PVT_live"]);
  assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents: contents.replace('["PVT_live"]', '[17]') }),
    failedOne('Configuration for project "one" needs github.excludedProjectIds as a list of project IDs.'));
});

test("github.blockerRepositories lists other repositories of the owner, and needs dispatch.githubApps", () => {
  const config = (blockerRepositories: unknown, dispatch?: unknown) =>
    JSON.stringify({ github: { repository: "example/one", project: 7, blockerRepositories, boardWriters: writers }, owner: "alice", ...dispatch ? { dispatch } : {} });
  const needs = failedOne('Configuration for project "one" needs github.blockerRepositories as a list of other repositories of the owner of github.repository in owner/repo form.');
  for (const value of [["example/one"], ["other/two"], ["two"], [17], "example/two", ["example/two", "example/two"]]) {
    assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents: config(value) }), needs, JSON.stringify(value));
  }
  assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents: config(["example/two"]) }),
    failedOne('Configuration for project "one" needs dispatch.githubApps or dispatch.githubLogin when github.blockerRepositories is set.'));
  // With GitHub Apps the list loads, after dispatch is read.
  const loaded = step(loadOne, { type: "ProjectConfigRead", contents: config(["example/two"], { ...dispatchSettings, githubApps: toolsGithubApps }) });
  assert.deepEqual((loaded.state as ProjectLoadedState).configuration.github.blockerRepositories, ["example/two"]);
  // An empty list is the default: no setting.
  const empty = step(loadOne, { type: "ProjectConfigRead", contents: config([]) });
  assert.equal("blockerRepositories" in (empty.state as ProjectLoadedState).configuration.github, false);
});

test("a card in a board's Blocked column remains admitted", () => {
  const loaded = step(loadedOne, { type: "BoardRead", items: [issue(1, "Blocked")], board, workflows });
  assert.equal(loaded.state.phase, "Ready");
  if (loaded.state.phase === "Ready") assert.deepEqual(loaded.state.issues, [admittedEntry(1, "Blocked")]);
});

test("answerLogin is optional, but when present it must be a non-empty login", () => {
  const contents = JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", answerLogin: "alice" });
  const loaded = step(loadOne, { type: "ProjectConfigRead", contents });
  assert.equal((loaded.state as ProjectLoadedState).configuration.answerLogin, "alice");
  assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents: contents.replace('"answerLogin":"alice"', '"answerLogin":""') }),
    failedOne('Configuration for project "one" needs answerLogin as a GitHub login.'));
});

test("start requests the named project's lock before any read", () => {
  assert.deepEqual(start("one"), {
    state: { phase: "Startup", checkpoint: "AcquireProjectLock", projectName: "one" },
    actions: [{ type: "AcquireProjectLock", projectName: "one" }],
  });
});

test("acquiring the project lock allows its configuration to be read", () => {
  assert.deepEqual(step(start("one").state, { type: "ProjectLockAcquired" }), {
    state: loadOne,
    actions: [{ type: "ReadProjectConfig", projectName: "one" }],
  });
});

test("a lock failure stops startup without reading configuration or GitHub", () => {
  assert.deepEqual(step(start("one").state, {
    type: "ProjectLockFailed", reason: "Another Tracker run holds the project lock.",
  }), {
    state: {
      phase: "Startup", checkpoint: "ProjectLockFailed", projectName: "one",
      reason: 'Cannot lock project "one": Another Tracker run holds the project lock.',
    },
    actions: [],
  });
});

test("a project name that could leave the projects directory fails without a read", () => {
  assert.deepEqual(start("../outside"), {
    state: {
      phase: "Startup",
      checkpoint: "ProjectLoadFailed",
      projectName: "../outside",
      reason: "Project name must start with a letter or digit and contain only letters, digits, underscores, or hyphens.",
    },
    actions: [],
  });
});

test("a valid configuration moves LoadProject to ProjectLoaded and requests its board", () => {
  const contents = JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: writers },
    owner: "alice",
    unused: true,
  });

  assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents }), {
    state: loadedOne,
    actions: [{ type: "ReadBoard", repository: "example/one", project: 7 }],
  });
});

test("admitters list further board writers besides the owner, and default to none", () => {
  const contents = JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: { ...writers, admitters: ["bob", "lead-bot"] } }, owner: "alice", admitters: ["lead-bot", "bob"] });
  assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents }), {
    state: { ...loadedOne, configuration: { ...loadedOne.configuration, admitters: ["lead-bot", "bob"] } },
    actions: [{ type: "ReadBoard", repository: "example/one", project: 7 }],
  });
});

test("a failed read ends in ProjectLoadFailed without selecting another project", () => {
  assert.deepEqual(
    step(loadOne, { type: "ProjectConfigReadFailed" }),
    failedOne('Cannot read configuration for project "one".'),
  );
});

test("malformed JSON ends in ProjectLoadFailed", () => {
  assert.deepEqual(
    step(loadOne, { type: "ProjectConfigRead", contents: '{"github":' }),
    failedOne('Configuration for project "one" must be valid JSON.'),
  );
});

test("a missing or invalid configuration field ends in ProjectLoadFailed", () => {
  const repository = 'Configuration for project "one" needs github.repository in owner/repo form.';
  const project = 'Configuration for project "one" needs github.project as a project number.';
  const owner = 'Configuration for project "one" needs owner as a GitHub login.';
  const admitters = 'Configuration for project "one" needs admitters as a list of GitHub logins.';
  const cases: [unknown, string][] = [
    [null, repository],
    [{ github: { project: 7 }, owner: "alice" }, repository],
    [{ github: { repository: "one", project: 7 }, owner: "alice" }, repository],
    [{ github: { repository: "example/one" }, owner: "alice" }, project],
    [{ github: { repository: "example/one", project: "7" }, owner: "alice" }, project],
    [{ github: { repository: "example/one", project: 0 }, owner: "alice" }, project],
    [{ github: { repository: "example/one", project: 7, boardWriters: writers } }, owner],
    [{ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "" }, owner],
    [{ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", admitters: "lead-bot" }, admitters],
    [{ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", admitters: ["lead-bot", ""] }, admitters],
    [{ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", admitters: [7] }, admitters],
  ];

  for (const [configuration, reason] of cases) {
    assert.deepEqual(
      step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify(configuration) }),
      failedOne(reason),
    );
  }
});

const dispatchSettings = {
  checkout: "/srv/one",
  baseBranch: "main",
  agentLogin: "agent-bot",
  decisionsKeyFile: "/srv/keys/decisions.key",
  roles: { Product: { provider: "claude" }, Architect: { provider: "codex", model: "gpt-5", modeId: "auto" } },
};

test("dispatch settings load with the agent login, the Decisions API key file, and each role's Paseo provider, model, and mode", () => {
  const contents = JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: dispatchSettings });
  assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents }), {
    state: {
      ...loadedOne,
      configuration: {
        ...loadedOne.configuration,
        dispatch: {
          checkout: "/srv/one",
          baseBranch: "main",
          agentLogin: "agent-bot",
          decisionsKeyFile: "/srv/keys/decisions.key",
          roles: {
            Product: { provider: "claude", model: null, modeId: null },
            Architect: { provider: "codex", model: "gpt-5", modeId: "auto" },
          },
        },
      },
    },
    actions: [{ type: "ReadBoard", repository: "example/one", project: 7 }],
  });
});

test("an invalid dispatch setting ends in ProjectLoadFailed", () => {
  const checkout = 'Configuration for project "one" needs dispatch.checkout as an absolute path.';
  const branch = 'Configuration for project "one" needs dispatch.baseBranch as a branch name.';
  const login = 'Configuration for project "one" needs dispatch.agentLogin as a GitHub login.';
  const keyFile = 'Configuration for project "one" needs dispatch.decisionsKeyFile as an absolute path.';
  const provider = (role: string) => `Configuration for project "one" needs dispatch.roles.${role}.provider as a Paseo provider.`;
  const optional = (role: string, field: string) => `Configuration for project "one" needs dispatch.roles.${role}.${field} as a non-empty string when present.`;
  const roles = dispatchSettings.roles;
  const cases: [unknown, string][] = [
    [null, checkout],
    [[], checkout],
    [{ ...dispatchSettings, checkout: "relative/path" }, checkout],
    [{ ...dispatchSettings, checkout: "" }, checkout],
    [{ ...dispatchSettings, baseBranch: undefined }, branch],
    [{ ...dispatchSettings, baseBranch: "" }, branch],
    [{ ...dispatchSettings, baseBranch: "--upload-pack=x" }, branch],
    [{ ...dispatchSettings, baseBranch: "two words" }, branch],
    [{ ...dispatchSettings, agentLogin: undefined }, login],
    [{ ...dispatchSettings, agentLogin: "" }, login],
    [{ ...dispatchSettings, agentLogin: ["agent-bot"] }, login],
    [{ ...dispatchSettings, agentLogin: undefined, roles: undefined }, login],
    [{ ...dispatchSettings, agentLogin: undefined, decisionsKeyFile: undefined }, login],
    [{ ...dispatchSettings, decisionsKeyFile: undefined }, keyFile],
    [{ ...dispatchSettings, decisionsKeyFile: "" }, keyFile],
    [{ ...dispatchSettings, decisionsKeyFile: "decisions.key" }, keyFile],
    [{ ...dispatchSettings, decisionsKeyFile: ["/srv/keys/decisions.key"] }, keyFile],
    [{ ...dispatchSettings, decisionsKeyFile: undefined, roles: undefined }, keyFile],
    [{ ...dispatchSettings, roles: undefined }, provider("Product")],
    [{ ...dispatchSettings, roles: { Architect: roles.Architect } }, provider("Product")],
    [{ ...dispatchSettings, roles: { Product: roles.Product } }, provider("Architect")],
    [{ ...dispatchSettings, roles: { ...roles, Product: { provider: "" } } }, provider("Product")],
    [{ ...dispatchSettings, roles: { ...roles, Product: { provider: "claude", model: "" } } }, optional("Product", "model")],
    [{ ...dispatchSettings, roles: { ...roles, Architect: { provider: "codex", modeId: 3 } } }, optional("Architect", "modeId")],
  ];
  for (const [dispatch, reason] of cases) {
    const contents = JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch });
    assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents }), failedOne(reason), JSON.stringify(dispatch));
  }
});

test("a role's Paseo thinking option loads only when present, also for a delivery role", () => {
  const roles = { Product: { provider: "claude", thinkingOptionId: "low" }, Architect: dispatchSettings.roles.Architect, ...deliveryRoleSettings, Reviewer: { provider: "claude", thinkingOptionId: "max" } };
  const contents = JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { ...dispatchSettings, roles, delivery: { requiredChecks: ["test"] } } });
  const loaded = step(loadOne, { type: "ProjectConfigRead", contents }).state;
  assert.deepEqual(loaded.phase === "Startup" && loaded.checkpoint === "ProjectLoaded" && loaded.configuration.dispatch?.roles, {
    Product: { provider: "claude", model: null, modeId: null, thinkingOptionId: "low" },
    Architect: { provider: "codex", model: "gpt-5", modeId: "auto" },
    Worker: { provider: "claude", model: null, modeId: "auto" },
    Reviewer: { provider: "claude", model: null, modeId: null, thinkingOptionId: "max" },
    Fixer: { provider: "claude", model: null, modeId: null },
    Documenter: { provider: "claude", model: null, modeId: null },
  });

  const optional = (role: string) => `Configuration for project "one" needs dispatch.roles.${role}.thinkingOptionId as a non-empty string when present.`;
  const cases: [object, string, unknown?][] = [
    [{ ...dispatchSettings.roles, Product: { provider: "claude", thinkingOptionId: "" } }, optional("Product")],
    [{ ...dispatchSettings.roles, Architect: { provider: "codex", thinkingOptionId: 3 } }, optional("Architect")],
    [{ ...dispatchSettings.roles, ...deliveryRoleSettings, Fixer: { provider: "claude", thinkingOptionId: null } }, optional("Fixer"), { requiredChecks: ["test"] }],
  ];
  for (const [roles, reason, delivery] of cases) {
    const contents = JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { ...dispatchSettings, roles, delivery } });
    assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents }), failedOne(reason), JSON.stringify(roles));
  }
});

test("a role's run limits and GitHub app load only when present, also for a delivery role", () => {
  const reviewing = { app: "reviewer", permissions: { contents: "read", issues: "write" } };
  const roles = {
    Product: { provider: "claude", maxRuntime: "1h", idleTimeout: "15m", github: reviewing }, Architect: { ...dispatchSettings.roles.Architect, idleTimeout: "90s" },
    ...deliveryRoleSettings, Worker: { provider: "claude", maxRuntime: "3h", github: { app: "author" } }, Fixer: { provider: "claude", github: { app: "reviewer", permissions: {} } },
  };
  const contents = JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { ...dispatchSettings, roles, delivery: { requiredChecks: ["test"] } } });
  const loaded = step(loadOne, { type: "ProjectConfigRead", contents }).state;
  assert.deepEqual(loaded.phase === "Startup" && loaded.checkpoint === "ProjectLoaded" && loaded.configuration.dispatch?.roles, {
    Product: { provider: "claude", model: null, modeId: null, maxRuntime: "1h", idleTimeout: "15m", github: reviewing },
    Architect: { provider: "codex", model: "gpt-5", modeId: "auto", idleTimeout: "90s" },
    Worker: { provider: "claude", model: null, modeId: null, maxRuntime: "3h", github: { app: "author" } },
    Reviewer: { provider: "codex", model: "gpt-5", modeId: null },
    Fixer: { provider: "claude", model: null, modeId: null, github: { app: "reviewer", permissions: {} } },
    Documenter: { provider: "claude", model: null, modeId: null },
  });

  const reason = (field: string) => `Configuration for project "one" needs dispatch.roles.${field}.`;
  const duration = (role: string, field: string) => reason(`${role}.${field} as a duration such as 15m or 3h when present`);
  const app = (role: string) => reason(`${role}.github.app as author or reviewer`);
  const permissions = (role: string) => reason(`${role}.github.permissions as permission names mapped to read or write when present`);
  const product = (settings: object) => ({ ...dispatchSettings.roles, Product: { provider: "claude", ...settings } });
  const cases: [object, string, unknown?][] = [
    ...["", "15", "0m", "1d", "1.5h", " 1h", "1h ", "15M"].map((value): [object, string] => [product({ maxRuntime: value }), duration("Product", "maxRuntime")]),
    [product({ maxRuntime: 3600 }), duration("Product", "maxRuntime")],
    [product({ maxRuntime: null }), duration("Product", "maxRuntime")],
    [{ ...dispatchSettings.roles, Architect: { provider: "codex", idleTimeout: "10 m" } }, duration("Architect", "idleTimeout")],
    // The limits are checked after the Paseo settings, and maxRuntime before idleTimeout.
    [product({ thinkingOptionId: "", maxRuntime: "x" }), reason("Product.thinkingOptionId as a non-empty string when present")],
    [product({ maxRuntime: "x", idleTimeout: "y" }), duration("Product", "maxRuntime")],
    ...[null, "reviewer", [], {}, { app: "owner" }, { app: "" }, { permissions: {} }].map((github): [object, string] => [product({ github }), app("Product")]),
    ...[null, [], "read", { contents: "admin" }, { contents: 1 }, { "": "read" }, { contents: "" }].map((value): [object, string] =>
      [product({ github: { app: "reviewer", permissions: value } }), permissions("Product")]),
    [product({ idleTimeout: "x", github: "reviewer" }), duration("Product", "idleTimeout")],
    [{ ...dispatchSettings.roles, ...deliveryRoleSettings, Fixer: { provider: "claude", github: { app: "author", permissions: { contents: "admin" } } } }, permissions("Fixer"), { requiredChecks: ["test"] }],
    [{ ...dispatchSettings.roles, ...deliveryRoleSettings, Documenter: { provider: "claude", maxRuntime: "2 h" } }, duration("Documenter", "maxRuntime"), { requiredChecks: ["test"] }],
  ];
  for (const [roles, expected, delivery] of cases) {
    const contents = JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { ...dispatchSettings, roles, delivery } });
    assert.deepEqual(step(loadOne, { type: "ProjectConfigRead", contents }), failedOne(expected), JSON.stringify(roles));
  }
});

test("Ready lists each issue with its card in an admitted column, with its node ID and its card", () => {
  const items = [issue(1, "Planned"), issue(2, "Done"), issue(3, null)];

  assert.deepEqual(step(loadedOne, { type: "BoardRead", items, board, workflows }), {
    state: { phase: "Ready", projectName: "one", issues: [admittedEntry(1, "Planned")], board, done: [2] },
    actions: [],
  });
});

test("Ready gives an issue the model and effort choices of its card's <Role> model and <Role> effort fields, and none without one", () => {
  const fields = {
    "Worker model": "claude-sonnet-5", "Worker effort": "high", "Reviewer effort": "max", "Product model": "claude-fable-5-1",
    Priority: "P1", "Mapper model": "other", "worker model": "other", "Architect Effort": "other",
  };
  const items = [issue(1, "Planned", { fields }), issue(2, "Planned", { fields: { Priority: "P1" } }), issue(3, "Planned")];
  assert.deepEqual(step(loadedOne, { type: "BoardRead", items, board, workflows }).state, {
    phase: "Ready", projectName: "one", board, done: [],
    issues: [
      {
        ...admittedEntry(1, "Planned"),
        agents: { Product: { model: "claude-fable-5-1" }, Worker: { model: "claude-sonnet-5", thinkingOptionId: "high" }, Reviewer: { thinkingOptionId: "max" } },
      },
      admittedEntry(2, "Planned"),
      admittedEntry(3, "Planned"),
    ],
  });
});

test("an issue's choice replaces the role's configured model or thinking option, each on its own", () => {
  const configured = { provider: "codex", model: "gpt-5", modeId: "auto" };
  assert.deepEqual(startup.roleAgent(configured, undefined), configured);
  assert.deepEqual(startup.roleAgent(configured, {}), configured);
  assert.deepEqual(startup.roleAgent(configured, { thinkingOptionId: "high" }), { ...configured, thinkingOptionId: "high" });
  assert.deepEqual(startup.roleAgent({ ...configured, thinkingOptionId: "low" }, { model: "gpt-6" }), { ...configured, model: "gpt-6", thinkingOptionId: "low" });
  assert.deepEqual(startup.roleAgent({ ...configured, model: null, thinkingOptionId: "low" }, { model: "gpt-6", thinkingOptionId: "max" }), { ...configured, model: "gpt-6", thinkingOptionId: "max" });
});

test("Ready lists the issues whose card is in Done, in board order, whoever moved them; an issue without a Status is not Done", () => {
  const items = [issue(1, "Planned"), issue(2, "Done"), issue(3, null), issue(4, "Done"), issue(5, "Done")];
  const ready = step(loadedOne, { type: "BoardRead", items, board, workflows }).state;
  assert.deepEqual(ready.phase === "Ready" && ready.done, [2, 4, 5]);
});

test("doneIssues lists the issues whose card is in Done, in board order, also on an idle board", () => {
  const items = [issue(2, "Done"), issue(3, null), issue(4, "Done"), issue(1, "Backlog"), issue(5, "Done")];
  assert.deepEqual(doneIssues(items), [2, 4, 5]);
  assert.deepEqual(step(loadedOne, { type: "BoardRead", items, board, workflows }).state, { phase: "Idle", projectName: "one" });
});

// The first step of every combination of the labels bug, skip-pm, and skip-architect, with and without a parent, and with and
// without delivery (skip labels L-1, L-3 to L-6, L-8).
test("firstStep selects Product, Architect, or the Worker from the labels at the admission, the parent, and delivery", () => {
  const { firstStep } = startup as any;
  const needs = { reason: 'The label skip-architect needs dispatch.delivery in project "one".' };
  const facts = (labels: string[], parent: number | null = null) => ({ repository: "example/one", issue: 4, parent, labels });
  const cases: [string[], number | null, boolean, unknown][] = [
    [[], null, true, { step: "Product" }],
    [[], null, false, { step: "Product" }],
    [["bug"], null, true, { step: "Worker" }],
    [["skip-pm"], null, false, { step: "Architect" }],
    [["bug", "skip-pm"], null, true, { step: "Worker" }],
    [[], 9, false, { step: "Architect" }],
    // L-4: skip-architect alone runs the Product chain and then the Worker.
    [["skip-architect"], null, true, { step: "Product", skipsArchitect: true }],
    // L-5: skipping Product and the Architect starts at the Worker.
    [["skip-pm", "skip-architect"], null, true, { step: "Worker" }],
    [["bug", "skip-architect"], null, true, { step: "Worker" }],
    [["skip-architect"], 9, true, { step: "Worker" }],
    [["bug", "skip-pm", "skip-architect"], 9, true, { step: "Worker" }],
    // L-6: skip-architect without delivery fails the request and never falls back to the Architect.
    [["skip-architect"], null, false, { step: "Product", ...needs }],
    [["skip-pm", "skip-architect"], null, false, { step: "Worker", ...needs }],
    [["bug", "skip-architect"], 9, false, { step: "Worker", ...needs }],
    // Label names are compared case-sensitively, and other labels change nothing.
    [["Skip-PM", "skip_architect", "product:done", "enhancement"], null, true, { step: "Product" }],
  ];
  for (const [labels, parent, delivery, expected] of cases) {
    assert.deepEqual(firstStep(facts(labels, parent), delivery, "one"), expected, JSON.stringify({ labels, parent, delivery }));
  }
  // Labels whose state at the admission is unknown fail the request with the reason, whatever the other facts.
  for (const delivery of [true, false]) {
    assert.deepEqual(firstStep({ repository: "example/one", issue: 4, parent: 9, labels: null }, delivery, "one"), {
      step: "Product", reason: "Issue example/one#4 has more than 50 labels or more than 100 label changes. Its labels at the admission are unknown.",
    });
  }
});

test("the Tracker is Idle when no card is in an admitted column", () => {
  const boards: Record<string, BoardItem[]> = {
    "an empty board": [],
    "only finished, unplaced, or backlog issues": [issue(1, "Done"), issue(2, null), issue(3, "Backlog")],
  };

  for (const [name, items] of Object.entries(boards)) {
    assert.deepEqual(
      step(loadedOne, { type: "BoardRead", items, board, workflows }),
      { state: { phase: "Idle", projectName: "one" }, actions: [] },
      name,
    );
  }
});

test("a failed board read ends in BoardReadFailed with the reason", () => {
  assert.deepEqual(step(loadedOne, { type: "BoardReadFailed", reason: "GitHub returned HTTP 401." }), {
    state: {
      phase: "Startup",
      checkpoint: "BoardReadFailed",
      projectName: "one",
      reason: 'Cannot read the board for project "one": GitHub returned HTTP 401.',
    },
    actions: [],
  });
});

test("an input for another checkpoint is rejected", () => {
  assert.throws(() => step(loadOne, { type: "BoardRead", items: [], board, workflows }), {
    message: "Startup cannot accept BoardRead at LoadProject.",
  });
});

const deliveryRoleSettings = { Worker: { provider: "claude", modeId: "auto" }, Reviewer: { provider: "codex", model: "gpt-5" }, Fixer: { provider: "claude" }, Documenter: { provider: "claude" } };

test("delivery settings load with the required checks, the review rounds with their default of 3, and the four delivery roles after Architect", () => {
  const load = (delivery: unknown, roles: object = { ...dispatchSettings.roles, ...deliveryRoleSettings }) =>
    step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { ...dispatchSettings, roles, delivery } }) });
  const loaded = (delivery: unknown) => ({
    state: {
      ...loadedOne,
      configuration: {
        ...loadedOne.configuration,
        dispatch: {
          checkout: "/srv/one", baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile: "/srv/keys/decisions.key",
          roles: {
            Product: { provider: "claude", model: null, modeId: null }, Architect: { provider: "codex", model: "gpt-5", modeId: "auto" },
            Worker: { provider: "claude", model: null, modeId: "auto" }, Reviewer: { provider: "codex", model: "gpt-5", modeId: null },
            Fixer: { provider: "claude", model: null, modeId: null }, Documenter: { provider: "claude", model: null, modeId: null },
          },
          delivery,
        },
      },
    },
    actions: [{ type: "ReadBoard", repository: "example/one", project: 7 }],
  });
  assert.deepEqual(load({ requiredChecks: ["test", "lint"], reviewRounds: 1 }), loaded({ requiredChecks: ["test", "lint"], reviewRounds: 1 }));
  assert.deepEqual(load({ requiredChecks: ["pr-checks"], trustedRequiredChecks: { "pr-checks": "github-actions" } }),
    loaded({ requiredChecks: ["pr-checks"], trustedRequiredChecks: { "pr-checks": "github-actions" }, reviewRounds: 3 }));

  const checks = 'Configuration for project "one" needs dispatch.delivery.requiredChecks as a non-empty list of check names.';
  const rounds = 'Configuration for project "one" needs dispatch.delivery.reviewRounds as a whole number of 1 or more.';
  const trusted = 'Configuration for project "one" needs dispatch.delivery.trustedRequiredChecks as check names from requiredChecks mapped to app slugs.';
  const provider = (role: string) => `Configuration for project "one" needs dispatch.roles.${role}.provider as a Paseo provider.`;
  const cases: [unknown, string, object?][] = [
    [null, checks], [[], checks], [{}, checks], [{ requiredChecks: "test" }, checks], [{ requiredChecks: [""] }, checks], [{ requiredChecks: [3] }, checks],
    [{ requiredChecks: ["test"], reviewRounds: 0 }, rounds], [{ requiredChecks: ["test"], reviewRounds: 1.5 }, rounds], [{ requiredChecks: ["test"], reviewRounds: "3" }, rounds],
    [{ requiredChecks: ["test"], reviewRounds: null }, rounds],
    [{ requiredChecks: ["pr-checks"], trustedRequiredChecks: [] }, trusted],
    [{ requiredChecks: ["pr-checks"], trustedRequiredChecks: { other: "github-actions" } }, trusted],
    [{ requiredChecks: ["pr-checks"], trustedRequiredChecks: { "pr-checks": "" } }, trusted],
    [{ requiredChecks: ["test"] }, provider("Worker"), dispatchSettings.roles],
    [{ requiredChecks: ["test"] }, provider("Reviewer"), { ...dispatchSettings.roles, Worker: deliveryRoleSettings.Worker }],
    [{ requiredChecks: ["test"] }, provider("Fixer"), { ...dispatchSettings.roles, ...deliveryRoleSettings, Fixer: { provider: "" } }],
    [{ requiredChecks: ["test"] }, provider("Documenter"), { ...dispatchSettings.roles, ...deliveryRoleSettings, Documenter: undefined }],
    [{ requiredChecks: ["test"] }, 'Configuration for project "one" needs dispatch.roles.Worker.modeId as a non-empty string when present.',
      { ...dispatchSettings.roles, ...deliveryRoleSettings, Worker: { provider: "claude", modeId: "" } }],
    // Product and Architect are checked before delivery.
    [{ requiredChecks: "test" }, provider("Architect"), { Product: dispatchSettings.roles.Product }],
  ];
  for (const [delivery, reason, roles] of cases) assert.deepEqual(load(delivery, roles), failedOne(reason), JSON.stringify(delivery));
});

test("dispatch.delivery.splits is optional, true or false: true loads as splits, false or none loads without it, and anything else fails", () => {
  const load = (delivery: unknown) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { ...dispatchSettings, roles: { ...dispatchSettings.roles, ...deliveryRoleSettings }, delivery },
  }) });
  const delivery = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch?.delivery;
  assert.deepEqual(delivery(load({ requiredChecks: ["test"], splits: true })), { requiredChecks: ["test"], reviewRounds: 3, splits: true });
  assert.deepEqual(delivery(load({ requiredChecks: ["test"], splits: false })), { requiredChecks: ["test"], reviewRounds: 3 });
  assert.deepEqual(delivery(load({ requiredChecks: ["test"] })), { requiredChecks: ["test"], reviewRounds: 3 });
  const reason = 'Configuration for project "one" needs dispatch.delivery.splits as true or false.';
  for (const splits of ["true", 1, null, []]) assert.deepEqual(load({ requiredChecks: ["test"], splits }), failedOne(reason), JSON.stringify(splits));
});

test("an empty or missing requiredChecks list fails the project at the start with its reason", () => {
  const load = (delivery: unknown) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { ...dispatchSettings, roles: { ...dispatchSettings.roles, ...deliveryRoleSettings }, delivery },
  }) });
  const reason = 'Configuration for project "one" needs dispatch.delivery.requiredChecks as a non-empty list of check names.';
  for (const delivery of [{ requiredChecks: [] }, { requiredChecks: [], reviewRounds: 3, splits: true }, {}, { reviewRounds: 3 }]) {
    assert.deepEqual(load(delivery), failedOne(reason), JSON.stringify(delivery));
  }
});

test("without delivery the delivery roles are neither required nor loaded", () => {
  const contents = JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { ...dispatchSettings, roles: { ...dispatchSettings.roles, Worker: { provider: "" } } },
  });
  const loaded = step(loadOne, { type: "ProjectConfigRead", contents }).state;
  assert.deepEqual(loaded.phase === "Startup" && loaded.checkpoint === "ProjectLoaded" && loaded.configuration.dispatch && loaded.configuration.dispatch.roles, {
    Product: { provider: "claude", model: null, modeId: null }, Architect: { provider: "codex", model: "gpt-5", modeId: "auto" },
  });
  assert.equal(loaded.phase === "Startup" && loaded.checkpoint === "ProjectLoaded" && loaded.configuration.dispatch && "delivery" in loaded.configuration.dispatch, false);
});

test("dispatch.capacity is optional and loads as a whole number of 1 or more, checked after Product and Architect and before delivery", () => {
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const loaded = (capacity: number) => ({
    state: {
      ...loadedOne,
      configuration: {
        ...loadedOne.configuration,
        dispatch: {
          checkout: "/srv/one", baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile: "/srv/keys/decisions.key",
          roles: { Product: { provider: "claude", model: null, modeId: null }, Architect: { provider: "codex", model: "gpt-5", modeId: "auto" } },
          capacity,
        },
      },
    },
    actions: [{ type: "ReadBoard", repository: "example/one", project: 7 }],
  });
  for (const capacity of [1, 2, 3, 10]) assert.deepEqual(load({ ...dispatchSettings, capacity }), loaded(capacity), String(capacity));
  // Without it the settings have no capacity field, as before.
  const without = load(dispatchSettings).state;
  assert.equal(without.phase === "Startup" && without.checkpoint === "ProjectLoaded" && without.configuration.dispatch && "capacity" in without.configuration.dispatch, false);

  const reason = 'Configuration for project "one" needs dispatch.capacity as a whole number of 1 or more.';
  for (const capacity of [0, -1, 1.5, "2", null, true, [2], { n: 2 }]) {
    assert.deepEqual(load({ ...dispatchSettings, capacity }), failedOne(reason), JSON.stringify(capacity));
  }
  // Product and Architect are checked before the capacity, and the capacity before delivery.
  assert.deepEqual(load({ ...dispatchSettings, roles: { Product: dispatchSettings.roles.Product }, capacity: 0 }),
    failedOne('Configuration for project "one" needs dispatch.roles.Architect.provider as a Paseo provider.'));
  assert.deepEqual(load({ ...dispatchSettings, capacity: 0, delivery: { requiredChecks: "test" } }), failedOne(reason));
});

const toolsGithubApps = {
  author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
  reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
};

test("dispatch.tools is optional and loads as a list of command names, checked after the capacity and before delivery", () => {
  const load = (dispatch: object) => step(loadOne, {
    type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { githubApps: toolsGithubApps, ...dispatch } }),
  });
  const tools = (state: ReturnType<typeof load>["state"]) =>
    state.phase === "Startup" && state.checkpoint === "ProjectLoaded" && state.configuration.dispatch ? state.configuration.dispatch.tools : "not loaded";
  for (const list of [[], ["git"], ["corepack", "pnpm", "git", "gh"], ["node", "npm", "git", "gh"], ["python3.12", "g++", "x_y-z"]]) {
    assert.deepEqual(tools(load({ ...dispatchSettings, tools: list }).state), list, JSON.stringify(list));
  }
  // Without it the settings have no tools field.
  const without = load(dispatchSettings).state;
  assert.equal(without.phase === "Startup" && without.checkpoint === "ProjectLoaded" && without.configuration.dispatch && "tools" in without.configuration.dispatch, false);

  const reason = 'Configuration for project "one" needs dispatch.tools as a list of command names.';
  for (const list of ["git", null, {}, [""], [1], ["/usr/bin/git"], ["bin/git"], ["-v"], ["git gh"], ["."], [".."]]) {
    assert.deepEqual(load({ ...dispatchSettings, tools: list }), failedOne(reason), JSON.stringify(list));
  }
  // The capacity is checked before the tools, and the tools before delivery.
  assert.deepEqual(load({ ...dispatchSettings, capacity: 0, tools: [""] }),
    failedOne('Configuration for project "one" needs dispatch.capacity as a whole number of 1 or more.'));
  assert.deepEqual(load({ ...dispatchSettings, tools: [""], delivery: { requiredChecks: "test" } }), failedOne(reason));
});

// Only agentEnvironment gives the agent the host's PATH, on which hub mode found the tools (Book chapter 21).
test("dispatch.tools requires dispatch.githubApps, checked after githubApps and before hub", () => {
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const reason = 'Configuration for project "one" needs dispatch.githubApps or dispatch.githubLogin when dispatch.tools is set.';
  for (const tools of [[], ["git"], ["corepack", "pnpm", "git", "gh"]]) {
    assert.deepEqual(load({ ...dispatchSettings, tools }), failedOne(reason), JSON.stringify(tools));
    assert.equal(load({ ...dispatchSettings, tools, githubApps: toolsGithubApps }).state.checkpoint, "ProjectLoaded", JSON.stringify(tools));
  }
  // Without tools, no githubApps is needed.
  assert.equal(load(dispatchSettings).state.checkpoint, "ProjectLoaded");
  // An invalid githubApps is checked before it, and it before hub.
  assert.deepEqual(load({ ...dispatchSettings, tools: ["git"], githubApps: {} }),
    failedOne('Configuration for project "one" needs dispatch.githubApps.author.appId as a whole number of 1 or more.'));
  assert.deepEqual(load({ ...dispatchSettings, tools: ["git"], hub: "yes" }), failedOne(reason));
});

test("dispatch.specApproval requires a boolean and a named answer login", () => {
  const load = (specApproval: unknown, answerLogin: string | null = "alice") => step(loadOne, {
    type: "ProjectConfigRead", contents: JSON.stringify({
      github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", ...answerLogin ? { answerLogin } : {},
      dispatch: { ...dispatchSettings, specApproval },
    }),
  });
  const enabled = load(true).state;
  assert.equal(enabled.checkpoint, "ProjectLoaded");
  if (enabled.checkpoint === "ProjectLoaded") assert.equal(enabled.configuration.dispatch?.specApproval, true);
  assert.equal(load(true, null).state.checkpoint, "ProjectLoadFailed");
  for (const value of [null, "true", 1, []]) assert.equal(load(value).state.checkpoint, "ProjectLoadFailed");
});

test("dispatch.githubApps is optional and loads the author and the reviewer app, each with its app ID, key file, bot login, and bot user ID, checked after specApproval and before delivery", () => {
  const author = { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 };
  const reviewer = { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const settings = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch;
  assert.deepEqual(settings(load({ ...dispatchSettings, githubApps: { reviewer: { ...reviewer, other: "ignored" }, author, other: "ignored" } })), {
    checkout: "/srv/one", baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile: "/srv/keys/decisions.key",
    roles: { Product: { provider: "claude", model: null, modeId: null }, Architect: { provider: "codex", model: "gpt-5", modeId: "auto" } },
    githubApps: { author, reviewer },
  });
  // Without it the settings have no githubApps field.
  const without = settings(load(dispatchSettings));
  assert.equal(without && "githubApps" in without, false);

  const reason = (app: string, field: string, rule: string) => `Configuration for project "one" needs dispatch.githubApps.${app}.${field} as ${rule}.`;
  const appId = (app: string) => reason(app, "appId", "a whole number of 1 or more");
  const keyFile = reason("author", "keyFile", "an absolute path");
  const login = reason("author", "login", "a GitHub App bot login ending in [bot]");
  const userId = reason("author", "userId", "a whole number of 1 or more");
  const one = (field: string, values: unknown[], expected: string) => values.map((value): [unknown, string] => [{ author: { ...author, [field]: value }, reviewer }, expected]);
  const cases: [unknown, string][] = [
    [null, appId("author")], ["apps", appId("author")], [[], appId("author")], [{}, appId("author")], [{ reviewer }, appId("author")],
    [{ author }, appId("reviewer")], [{ author, reviewer: { ...reviewer, login: "example-reviewer" } }, reason("reviewer", "login", "a GitHub App bot login ending in [bot]")],
    ...one("appId", [0, -1, 1.5, "10101", null, undefined], appId("author")),
    ...one("keyFile", ["", "author.pem", "./author.pem", ["/srv/keys/author.pem"], undefined], keyFile),
    ...one("login", ["", "example-author", "[bot]", "example author[bot]", "example-author[bot] ", 3, undefined], login),
    ...one("userId", [0, 20201.5, "20201", undefined], userId),
  ];
  for (const [value, expected] of cases) assert.deepEqual(load({ ...dispatchSettings, githubApps: value }), failedOne(expected), JSON.stringify(value));
  // specApproval is checked before it, and it before delivery.
  assert.deepEqual(load({ ...dispatchSettings, specApproval: "yes", githubApps: {} }), failedOne('Configuration for project "one" needs dispatch.specApproval as true or false.'));
  assert.deepEqual(load({ ...dispatchSettings, githubApps: {}, delivery: { requiredChecks: "test" } }), failedOne(appId("author")));
});

test("dispatch.hub is optional, loads only as true, requires dispatch.githubApps, and is checked after githubApps and before delivery", () => {
  const author = { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 };
  const reviewer = { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 };
  const githubApps = { author, reviewer };
  const approvalRule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z" };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const settings = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch;
  assert.deepEqual(settings(load({ ...dispatchSettings, agentLogin: "example-author", githubApps, hub: true, approvalRule })), {
    checkout: "/srv/one", baseBranch: "main", agentLogin: "example-author", decisionsKeyFile: "/srv/keys/decisions.key",
    roles: { Product: { provider: "claude", model: null, modeId: null }, Architect: { provider: "codex", model: "gpt-5", modeId: "auto" } },
    githubApps, hub: true, approvalRule,
  });
  // false, also without githubApps, or no hub adds no field: the settings are those of a project without hub mode.
  for (const dispatch of [{ ...dispatchSettings, githubApps, hub: false }, { ...dispatchSettings, hub: false }, { ...dispatchSettings, githubApps }]) {
    const loaded = settings(load(dispatch));
    assert.ok(loaded, JSON.stringify(dispatch));
    assert.equal("hub" in loaded, false, JSON.stringify(dispatch));
  }
  const reason = 'Configuration for project "one" needs dispatch.hub as true or false.';
  for (const hub of [null, "true", 1, [], {}]) assert.deepEqual(load({ ...dispatchSettings, githubApps, hub }), failedOne(reason), JSON.stringify(hub));
  assert.deepEqual(load({ ...dispatchSettings, hub: true, approvalRule }), failedOne('Configuration for project "one" needs dispatch.githubApps or dispatch.githubLogin when dispatch.hub is true.'));
  // githubApps is checked before it, and it before delivery.
  assert.deepEqual(load({ ...dispatchSettings, githubApps: {}, hub: "yes" }), failedOne('Configuration for project "one" needs dispatch.githubApps.author.appId as a whole number of 1 or more.'));
  assert.deepEqual(load({ ...dispatchSettings, githubApps, hub: "yes", delivery: { requiredChecks: "test" } }), failedOne(reason));
});

test("dispatch.doneCardHours is optional and a positive integer of hours", () => {
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const hours = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && (loaded.state.configuration.dispatch as { doneCardHours?: number }).doneCardHours;
  assert.equal(hours(load({ ...dispatchSettings, doneCardHours: 24 })), 24);
  assert.equal(hours(load(dispatchSettings)), undefined);
  for (const doneCardHours of [0, -1, 1.5, "24", null, true]) {
    assert.deepEqual(load({ ...dispatchSettings, doneCardHours }), failedOne('Configuration for project "one" needs dispatch.doneCardHours as a positive integer of hours.'), JSON.stringify(doneCardHours));
  }
});

test("dispatch.humanMerge is optional, loads only as true, requires hub mode, and is checked after dispatch.approvalRule and before delivery", () => {
  const githubApps = {
    author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
    reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
  };
  const approvalRule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z" };
  const hub = { ...dispatchSettings, agentLogin: "example-author", githubApps, hub: true, approvalRule };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const settings = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch;
  assert.equal((settings(load({ ...hub, humanMerge: true })) as { humanMerge?: unknown }).humanMerge, true);
  // false or no humanMerge adds no field: YADA merges as before.
  for (const dispatch of [{ ...hub, humanMerge: false }, hub]) assert.equal("humanMerge" in (settings(load(dispatch)) as object), false, JSON.stringify(dispatch));
  const reason = 'Configuration for project "one" needs dispatch.humanMerge as true or false.';
  for (const humanMerge of [null, "true", 1, [], {}]) assert.deepEqual(load({ ...hub, humanMerge }), failedOne(reason), JSON.stringify(humanMerge));
  assert.deepEqual(load({ ...dispatchSettings, humanMerge: true }), failedOne('Configuration for project "one" needs dispatch.hub when dispatch.humanMerge is true.'));
  // approvalRule is checked before it, and it before delivery.
  assert.deepEqual(load({ ...hub, approvalRule: undefined, humanMerge: "yes" }), failedOne('Configuration for project "one" needs dispatch.approvalRule when dispatch.hub is true.'));
  assert.deepEqual(load({ ...hub, humanMerge: "yes", delivery: { requiredChecks: "test" } }), failedOne(reason));
});

test("dispatch.delivery.humanGateChecks is optional, a non-empty list of check names, requires dispatch.humanMerge, and is checked after documentChecks and before the delivery roles", () => {
  const githubApps = {
    author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
    reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
  };
  const approvalRule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z" };
  const roles = { ...dispatchSettings.roles, ...deliveryRoleSettings };
  const human = { ...dispatchSettings, roles, agentLogin: "example-author", githubApps, hub: true, approvalRule, humanMerge: true };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const delivery = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch?.delivery;
  const gates = ["owner-check", "merge-check"];
  assert.deepEqual(delivery(load({ ...human, delivery: { requiredChecks: ["merge-check"], humanGateChecks: gates } })),
    { requiredChecks: ["merge-check"], reviewRounds: 3, humanGateChecks: gates });
  // Without it the delivery settings have no field: the merge rule reads only requiredChecks, as before.
  assert.equal("humanGateChecks" in (delivery(load({ ...human, delivery: { requiredChecks: ["merge-check"] } })) as object), false);
  const reason = 'Configuration for project "one" needs dispatch.delivery.humanGateChecks as a non-empty list of check names.';
  for (const humanGateChecks of [null, "owner-check", [], [""], [1], {}, ["owner-check", "owner-check"]]) {
    assert.deepEqual(load({ ...human, delivery: { requiredChecks: ["merge-check"], humanGateChecks } }), failedOne(reason), JSON.stringify(humanGateChecks));
  }
  const { humanMerge: _, ...appMerge } = human;
  assert.deepEqual(load({ ...appMerge, delivery: { requiredChecks: ["merge-check"], humanGateChecks: gates } }),
    failedOne('Configuration for project "one" needs dispatch.humanMerge when dispatch.delivery.humanGateChecks is set.'));
  // documentChecks is checked before it, and it before the delivery roles.
  assert.deepEqual(load({ ...human, delivery: { requiredChecks: ["merge-check"], documentChecks: [], humanGateChecks: [] } }),
    failedOne('Configuration for project "one" needs dispatch.delivery.documentChecks as a non-empty list of check names.'));
  assert.deepEqual(load({ ...human, roles: { ...roles, Worker: { provider: "" } }, delivery: { requiredChecks: ["merge-check"], humanGateChecks: [] } }), failedOne(reason));
});

// dispatch.hooks (Book chapter 22, "Hooks"): the commands that YADA runs when an issue reaches a named state.
test("dispatch.hooks is optional, a non-empty list of named hooks on a known event with a command and an optional timeout, and a review-ready hook requires dispatch.humanMerge", () => {
  const githubApps = {
    author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
    reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
  };
  const approvalRule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z" };
  const human = { ...dispatchSettings, agentLogin: "example-author", githubApps, hub: true, approvalRule, humanMerge: true };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const settings = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch;
  const announce = { name: "announce", on: "review-ready", run: ["node", "hooks/announce.ts"] };
  // The loaded settings hold each hook with the default timeout of 30 seconds filled in, in list order.
  assert.deepEqual((settings(load({ ...human, hooks: [announce, { name: "archive-2", on: "review-ready", run: ["/bin/true"], timeoutSeconds: 300 }] })) as { hooks?: unknown }).hooks, [
    { name: "announce", on: "review-ready", run: ["node", "hooks/announce.ts"], timeoutSeconds: 30 },
    { name: "archive-2", on: "review-ready", run: ["/bin/true"], timeoutSeconds: 300 },
  ]);
  // Without dispatch.hooks the settings have no field: the project behaves as before.
  assert.equal("hooks" in (settings(load(human)) as object), false);
  const needs = (reason: string) => failedOne(`Configuration for project "one" needs ${reason}.`);
  for (const hooks of [null, [], {}, "announce", announce]) {
    assert.deepEqual(load({ ...human, hooks }), needs("dispatch.hooks as a non-empty list of hooks"), JSON.stringify(hooks));
  }
  for (const hook of [null, "announce", [], { ...announce, extra: 1 }]) {
    assert.deepEqual(load({ ...human, hooks: [announce, hook] }), needs("dispatch.hooks[1] as an object with only name, on, run, and timeoutSeconds"), JSON.stringify(hook));
  }
  for (const name of [undefined, "", "Announce", "-announce", "an nounce", "announce_2", 7]) {
    assert.deepEqual(load({ ...human, hooks: [{ ...announce, name }] }), needs("dispatch.hooks[0].name as lowercase letters, digits, and hyphens that start with a letter or a digit"), JSON.stringify(name));
  }
  assert.deepEqual(load({ ...human, hooks: [announce, { ...announce, run: ["/bin/true"] }] }), needs("dispatch.hooks[1].name as a name that no other hook of dispatch.hooks has"));
  for (const on of [undefined, "", "merged", "Review-ready", 1]) {
    assert.deepEqual(load({ ...human, hooks: [{ ...announce, on }] }), needs("dispatch.hooks[0].on as a known event: review-ready, timer-failing, timer-recovered, timer-stalled"), JSON.stringify(on));
  }
  for (const run of [undefined, [], [""], ["node", ""], "node hooks/announce.ts", [1], {}]) {
    assert.deepEqual(load({ ...human, hooks: [{ ...announce, run }] }), needs("dispatch.hooks[0].run as a non-empty list of non-empty strings"), JSON.stringify(run));
  }
  for (const timeoutSeconds of [null, 0, 301, 1.5, "30", -1]) {
    assert.deepEqual(load({ ...human, hooks: [{ ...announce, timeoutSeconds }] }), needs("dispatch.hooks[0].timeoutSeconds as a whole number from 1 to 300"), JSON.stringify(timeoutSeconds));
  }
  // The event review-ready exists only with the human merge.
  const { humanMerge: _, ...appMerge } = human;
  assert.deepEqual(load({ ...appMerge, hooks: [announce] }), needs("dispatch.humanMerge when a hook of dispatch.hooks is on review-ready"));
  // A wrong form comes before the missing humanMerge.
  assert.deepEqual(load({ ...appMerge, hooks: [] }), needs("dispatch.hooks as a non-empty list of hooks"));
});

test("dispatch.delivery.mergeWhenClean is optional, \"merge\" or \"squash\", requires dispatch.humanMerge, and is checked after aiReview and before the delivery roles", () => {
  const githubApps = {
    author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
    reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
  };
  const approvalRule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z" };
  const roles = { ...dispatchSettings.roles, ...deliveryRoleSettings };
  const human = { ...dispatchSettings, roles, agentLogin: "example-author", githubApps, hub: true, approvalRule, humanMerge: true };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const delivery = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch?.delivery;
  assert.deepEqual(delivery(load({ ...human, delivery: { requiredChecks: ["merge-check"], mergeWhenClean: "squash" } })),
    { requiredChecks: ["merge-check"], reviewRounds: 3, mergeWhenClean: "squash" });
  assert.deepEqual(delivery(load({ ...human, delivery: { requiredChecks: ["merge-check"], mergeWhenClean: "merge" } })),
    { requiredChecks: ["merge-check"], reviewRounds: 3, mergeWhenClean: "merge" });
  // Without it the delivery settings have no field: YADA never merges with humanMerge, as before.
  assert.equal("mergeWhenClean" in (delivery(load({ ...human, delivery: { requiredChecks: ["merge-check"] } })) as object), false);
  const reason = 'Configuration for project "one" needs dispatch.delivery.mergeWhenClean as "merge" or "squash".';
  for (const mergeWhenClean of [null, true, "", "rebase", "SQUASH", ["squash"], {}]) {
    assert.deepEqual(load({ ...human, delivery: { requiredChecks: ["merge-check"], mergeWhenClean } }), failedOne(reason), JSON.stringify(mergeWhenClean));
  }
  const { humanMerge: _, ...appMerge } = human;
  assert.deepEqual(load({ ...appMerge, delivery: { requiredChecks: ["merge-check"], mergeWhenClean: "squash" } }),
    failedOne('Configuration for project "one" needs dispatch.humanMerge when dispatch.delivery.mergeWhenClean is set.'));
  // It is checked before the delivery roles.
  assert.deepEqual(load({ ...human, roles: { ...roles, Worker: { provider: "" } }, delivery: { requiredChecks: ["merge-check"], mergeWhenClean: "rebase" } }), failedOne(reason));
});

test("dispatch.delivery.gates is optional, lists the gates of the project's pack with a unique name, a module path, and optional settings, and is checked after mergeWhenClean and before the delivery roles", () => {
  const githubApps = {
    author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
    reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
  };
  const approvalRule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z" };
  const roles = { ...dispatchSettings.roles, ...deliveryRoleSettings };
  const hub = { ...dispatchSettings, roles, agentLogin: "example-author", githubApps, hub: true, approvalRule };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const delivery = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch?.delivery;
  const unknown = failedOne('Configuration for project "one" needs dispatch.delivery without unsupported key "gate".');
  assert.deepEqual(load({ ...hub, delivery: { requiredChecks: ["test"], gate: {} } }), unknown);
  assert.deepEqual(load({ ...hub, roles: { ...roles, Worker: { provider: "" } }, delivery: { requiredChecks: ["test"], gate: {} } }), unknown);
  assert.deepEqual(load({ ...hub, delivery: { requiredChecks: ["test"], humanGateChecks: [], gate: {} } }),
    failedOne('Configuration for project "one" needs dispatch.delivery.humanGateChecks as a non-empty list of check names.'));
  const gates = [
    { name: "label", module: "gates/approval-label.ts", settings: { label: "domain-approved" } },
    { name: "second-gate", module: "gates/checks/second.ts", workflow: { file: "check.yml", labelInput: "tracking" } },
  ];
  // A gate needs no human merge: it holds YADA's own merge too.
  assert.deepEqual(delivery(load({ ...hub, delivery: { requiredChecks: ["test"], gates } })), { requiredChecks: ["test"], reviewRounds: 3, gates });
  assert.equal("gates" in (delivery(load({ ...hub, delivery: { requiredChecks: ["test"] } })) as object), false);
  const reason = 'Configuration for project "one" needs dispatch.delivery.gates as a non-empty list of gates, each with only a unique name of lowercase letters, digits, and hyphens, a module path under gates/ in the project\'s pack that ends in .ts, optional settings, and an optional workflow with its file and its label input.';
  for (const changed of [
    null, {}, [], ["label"], [{ name: "label" }], [{ module: "gates/a.ts" }], [{ name: "Label", module: "gates/a.ts" }], [{ name: "label", module: "/abs/a.ts" }],
    [{ name: "label", module: "../other/a.ts" }], [{ name: "label", module: "gates/./a.ts" }], [{ name: "label", module: "gates/a.js" }], [{ name: "label", module: "config.json" }],
    [{ name: "label", module: "gates/a.ts", extra: true }], [{ name: "label", module: "gates/a.ts" }, { name: "label", module: "gates/b.ts" }],
    [{ name: "label", module: "hooks/a.ts" }], [{ name: "label", module: "gates/a.ts", workflow: { file: "a.yml" } }],
    [{ name: "label", module: "gates/a.ts", workflow: { file: "../a.yml", labelInput: "x" } }],
  ]) {
    assert.deepEqual(load({ ...hub, delivery: { requiredChecks: ["test"], gates: changed } }), failedOne(reason), JSON.stringify(changed));
  }
  assert.deepEqual(load({ ...hub, delivery: { requiredChecks: ["test"], mergeWhenClean: "merge", gates: [] } }),
    failedOne('Configuration for project "one" needs dispatch.humanMerge when dispatch.delivery.mergeWhenClean is set.'));
  assert.deepEqual(load({ ...hub, roles: { ...roles, Worker: { provider: "" } }, delivery: { requiredChecks: ["test"], gates: [] } }), failedOne(reason));
});

test("dispatch.approvalRule is optional, holds the owner's words and an ISO time, is required by hub mode, and is checked after dispatch.hub", () => {
  const githubApps = {
    author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
    reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
  };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const settings = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch;
  // Without hub mode it loads too, and other fields are ignored. Without it the settings have no field.
  const rule = { words: "YADA may approve a spec or a plan for me\nwhen the Decisions API approves every answer.", at: "2026-10-20T09:00:00+03:00" };
  assert.deepEqual((settings(load({ ...dispatchSettings, approvalRule: { ...rule, by: "alice" } })) as { approvalRule?: unknown }).approvalRule, rule);
  assert.equal("approvalRule" in (settings(load(dispatchSettings)) as object), false);
  assert.deepEqual(load({ ...dispatchSettings, agentLogin: "example-author", githubApps, hub: true }), failedOne('Configuration for project "one" needs dispatch.approvalRule when dispatch.hub is true.'));
  const invalid = 'Configuration for project "one" needs dispatch.approvalRule as the owner\'s words and an ISO time.';
  for (const approvalRule of [
    null, "rule", [], {}, { words: "", at: rule.at }, { words: "  ", at: rule.at }, { words: 1, at: rule.at }, { words: "Rule.", at: "2026-10-20" },
    { words: "Rule.", at: "2026-10-20T09:00:00" }, { words: "Rule.", at: "yesterday" }, { words: "Rule.", at: "2026-13-40T09:00:00Z" }, { words: "Rule." },
  ]) assert.deepEqual(load({ ...dispatchSettings, agentLogin: "example-author", githubApps, hub: true, approvalRule }), failedOne(invalid), JSON.stringify(approvalRule));
  // dispatch.hub is checked before it, and it before delivery.
  assert.deepEqual(load({ ...dispatchSettings, githubApps, hub: "yes", approvalRule: null }), failedOne('Configuration for project "one" needs dispatch.hub as true or false.'));
  assert.deepEqual(load({ ...dispatchSettings, approvalRule: null, delivery: { requiredChecks: "test" } }), failedOne(invalid));
});

test("dispatch.approvalRule may link the owner's decision with an https URL, which the settings keep", () => {
  const githubApps = {
    author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
    reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
  };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const settings = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch;
  const rule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z", url: "https://github.com/example/one/issues/1#issuecomment-2" };
  assert.deepEqual((settings(load({ ...dispatchSettings, agentLogin: "example-author", githubApps, hub: true, approvalRule: rule })) as { approvalRule?: unknown }).approvalRule, rule);
  const invalid = 'Configuration for project "one" needs dispatch.approvalRule.url as an https URL when present.';
  for (const url of [null, 1, "", "http://github.com/example/one/issues/1", "https://", "https://github.com/a b", "github.com/example/one/issues/1"]) {
    assert.deepEqual(load({ ...dispatchSettings, agentLogin: "example-author", githubApps, hub: true, approvalRule: { ...rule, url } }), failedOne(invalid), JSON.stringify(url));
  }
  // The words and the time are checked first.
  assert.deepEqual(load({ ...dispatchSettings, approvalRule: { words: "", at: rule.at, url: 1 } }),
    failedOne('Configuration for project "one" needs dispatch.approvalRule as the owner\'s words and an ISO time.'));
});

test("in hub mode dispatch.agentLogin must be the author app's login without [bot], checked after githubApps and before approvalRule", () => {
  const githubApps = {
    author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
    reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
  };
  const approvalRule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z" };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const reason = 'Configuration for project "one" needs dispatch.agentLogin as the author app\'s login without [bot] when dispatch.hub is true.';
  for (const agentLogin of ["agent-bot", "example-author[bot]", "Example-author", "example-reviewer"]) {
    assert.deepEqual(load({ ...dispatchSettings, agentLogin, githubApps, hub: true, approvalRule }), failedOne(reason), agentLogin);
  }
  // It comes before the approval rule's check. Without hub mode any agent login loads.
  assert.deepEqual(load({ ...dispatchSettings, githubApps, hub: true }), failedOne(reason));
  const loaded = load({ ...dispatchSettings, githubApps });
  assert.equal(loaded.state.phase === "Startup" && loaded.state.checkpoint, "ProjectLoaded");
});

// Login mode (Book chapter 17): one ordinary login instead of the two GitHub Apps, for YADA and for every agent.
const githubLogin = { login: "demo-maintainer", name: "Morgan Taylor", email: "morgan@example.com" };
const loginApprovalRule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z" };
const loginHub = { ...dispatchSettings, agentLogin: "demo-maintainer", githubLogin, hub: true, approvalRule: loginApprovalRule };
const loadLogin = (dispatch: object, github: object = {}) => step(loadOne, {
  type: "ProjectConfigRead",
  contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers, ...github }, owner: "alice", dispatch }),
});
const loginSettings = (loaded: ReturnType<typeof loadLogin>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch;

test("dispatch.githubLogin loads the login, the commit name, and the commit email instead of dispatch.githubApps, also in hub mode, and other fields are ignored", () => {
  assert.deepEqual(loginSettings(loadLogin({ ...loginHub, githubLogin: { ...githubLogin, token: "ignored" } })), {
    checkout: "/srv/one", baseBranch: "main", agentLogin: "demo-maintainer", decisionsKeyFile: "/srv/keys/decisions.key",
    roles: { Product: { provider: "claude", model: null, modeId: null }, Architect: { provider: "codex", model: "gpt-5", modeId: "auto" } },
    githubLogin, hub: true, approvalRule: loginApprovalRule,
  });
  // Without hub mode it loads too. Without it the settings have no githubLogin field.
  assert.deepEqual((loginSettings(loadLogin({ ...dispatchSettings, agentLogin: "demo-maintainer", githubLogin })) as { githubLogin?: unknown }).githubLogin, githubLogin);
  assert.equal("githubLogin" in (loginSettings(loadLogin(dispatchSettings)) as object), false);
  // Logins of one character, of 39, and with inner hyphens load.
  for (const login of ["a", "A1-b2", "a".repeat(39)]) {
    assert.equal(loadLogin({ ...loginHub, agentLogin: login, githubLogin: { ...githubLogin, login } }).state.checkpoint, "ProjectLoaded", login);
  }
});

test("dispatch.githubLogin refuses an invalid login, name, or email, an app's [bot] login, and a second identity, each with the first invalid field", () => {
  const reason = (field: string) => `Configuration for project "one" needs ${field}.`;
  const login = reason("dispatch.githubLogin.login as a GitHub user login");
  const name = reason("dispatch.githubLogin.name as the commit author's name");
  const email = reason("dispatch.githubLogin.email as the commit author's email address");
  const cases: [unknown, string][] = [
    [null, login], ["demo-maintainer", login], [[], login], [{}, login],
    ...["", "demo-maintainer[bot]", "-morgan", "morgan-", "morgan--demo", "morgan demo", "a".repeat(40), 7].map((value): [unknown, string] => [{ ...githubLogin, login: value }, login]),
    ...[undefined, "", "  ", 1].map((value): [unknown, string] => [{ ...githubLogin, name: value }, name]),
    ...[undefined, "", "morgan", "a@b@c", "morgan taylor@example.com", "@example.com", "morgan@", 1].map((value): [unknown, string] => [{ ...githubLogin, email: value }, email]),
  ];
  for (const [value, expected] of cases) assert.deepEqual(loadLogin({ ...loginHub, githubLogin: value }), failedOne(expected), JSON.stringify(value));
  // Not both identities: an invalid githubApps is checked first, then githubLogin, then the pair.
  const githubApps = toolsGithubApps;
  assert.deepEqual(loadLogin({ ...loginHub, githubApps }), failedOne(reason("dispatch.githubApps or dispatch.githubLogin, not both")));
  assert.deepEqual(loadLogin({ ...loginHub, githubApps: {}, githubLogin: {} }), failedOne(reason("dispatch.githubApps.author.appId as a whole number of 1 or more")));
  assert.deepEqual(loadLogin({ ...loginHub, githubApps, githubLogin: {} }), failedOne(login));
});

test("in login mode dispatch.agentLogin must equal dispatch.githubLogin.login, also without hub mode, checked after githubLogin and before tools and hub", () => {
  const reason = 'Configuration for project "one" needs dispatch.agentLogin equal to dispatch.githubLogin.login.';
  for (const agentLogin of ["agent-bot", "demo-maintainer[bot]", "Morgan-demo", "widget-owner"]) {
    assert.deepEqual(loadLogin({ ...loginHub, agentLogin }), failedOne(reason), agentLogin);
    assert.deepEqual(loadLogin({ ...dispatchSettings, agentLogin, githubLogin }), failedOne(reason), agentLogin);
  }
  assert.deepEqual(loadLogin({ ...loginHub, agentLogin: "agent-bot", tools: [""] }), failedOne('Configuration for project "one" needs dispatch.tools as a list of command names.'));
  assert.deepEqual(loadLogin({ ...loginHub, agentLogin: "agent-bot", hub: "yes" }), failedOne(reason));
});

test("dispatch.tools, dispatch.hub, and github.blockerRepositories accept dispatch.githubLogin as the project's identity", () => {
  assert.deepEqual((loginSettings(loadLogin({ ...loginHub, tools: ["git", "gh"] })) as { tools?: unknown }).tools, ["git", "gh"]);
  const loaded = loadLogin(loginHub, { blockerRepositories: ["example/two"] });
  assert.equal(loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.github.blockerRepositories?.join(), "example/two");
});

test("in login mode a role's github setting is optional and, when present, names no app and no permissions; the role keeps its other settings", () => {
  const roles = (Product: object) => ({ ...dispatchSettings.roles, Product });
  const product = { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions", thinkingOptionId: "high", maxRuntime: "1h", idleTimeout: "15m" };
  // An empty github setting adds no field.
  for (const github of [undefined, {}]) {
    assert.deepEqual((loginSettings(loadLogin({ ...loginHub, roles: roles({ ...product, ...github ? { github } : {} }) })) as { roles: { Product: unknown } }).roles.Product, product);
  }
  const reason = 'Configuration for project "one" needs dispatch.roles.Product.github without app and permissions when dispatch.githubLogin is set.';
  for (const github of [{ app: "author" }, { app: "reviewer", permissions: { contents: "read" } }, { permissions: { contents: "read" } }, { app: "owner" }, null, "author", []]) {
    assert.deepEqual(loadLogin({ ...loginHub, roles: roles({ ...product, github }) }), failedOne(reason), JSON.stringify(github));
  }
  // The delivery roles too, and the role's own fields come first.
  const delivery = { requiredChecks: ["test"] };
  assert.deepEqual(loadLogin({ ...loginHub, roles: { ...dispatchSettings.roles, ...deliveryRoleSettings, Fixer: { provider: "claude", github: { app: "author" } } }, delivery }),
    failedOne('Configuration for project "one" needs dispatch.roles.Fixer.github without app and permissions when dispatch.githubLogin is set.'));
  assert.deepEqual(loadLogin({ ...loginHub, roles: roles({ provider: "", github: { app: "author" } }) }),
    failedOne('Configuration for project "one" needs dispatch.roles.Product.provider as a Paseo provider.'));
});

test("in login mode the Auditor loads without github permissions: YADA's gh guard keeps it read-only", () => {
  const Auditor = { provider: "codex", model: "gpt-6-astra", modeId: "full-access" };
  const audit = { since: "2026-10-29T12:00:00Z", yadaRepository: "example/yada" };
  const loaded = loginSettings(loadLogin({ ...loginHub, roles: { ...dispatchSettings.roles, Auditor }, audit })) as { roles: { Auditor?: unknown }; audit?: unknown };
  assert.deepEqual(loaded.roles.Auditor, { ...Auditor });
  assert.deepEqual(loaded.audit, audit);
  // It still needs hub mode.
  assert.deepEqual(loadLogin({ ...loginHub, hub: false, roles: { ...dispatchSettings.roles, Auditor }, audit }),
    failedOne('Configuration for project "one" needs dispatch.hub when dispatch.roles.Auditor is set.'));
});

// The Auditor (#110 plan C-5, Book chapters 3 and 17): a role outside the flow that only hub mode starts, with a read-only token, and
// the time from which hub mode audits the closed issues.
test("dispatch.roles.Auditor is optional, needs a token with only read permissions, hub mode, dispatch.audit.since, and dispatch.audit.yadaRepository, and is checked after approvalRule and before delivery", () => {
  const githubApps = {
    author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
    reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
  };
  const approvalRule = { words: "YADA may approve for me.", at: "2026-10-20T09:00:00Z" };
  const hub = { ...dispatchSettings, agentLogin: "example-author", githubApps, hub: true, approvalRule };
  const Auditor = {
    provider: "codex", model: "gpt-6-astra", modeId: "full-access", thinkingOptionId: "high", maxRuntime: "1h", idleTimeout: "15m",
    github: { app: "reviewer", permissions: { contents: "read" } },
  };
  const audit = { since: "2026-10-29T12:00:00Z", yadaRepository: "example/yada" };
  const load = (dispatch: object) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch }) });
  const settings = (loaded: ReturnType<typeof load>) => loaded.state.phase === "Startup" && loaded.state.checkpoint === "ProjectLoaded" && loaded.state.configuration.dispatch;
  const roles = (extra: object) => ({ ...dispatchSettings.roles, ...extra });
  // The role loads like any other role, and the audit settings load with their time. Other fields of dispatch.audit are ignored.
  assert.deepEqual(settings(load({ ...hub, roles: roles({ Auditor }), audit: { ...audit, window: "7d" } })), {
    checkout: "/srv/one", baseBranch: "main", agentLogin: "example-author", decisionsKeyFile: "/srv/keys/decisions.key",
    roles: { Product: { provider: "claude", model: null, modeId: null }, Architect: { provider: "codex", model: "gpt-5", modeId: "auto" }, Auditor },
    githubApps, hub: true, approvalRule, audit,
  });
  // More read permissions load too, and a zone offset is an ISO time.
  const reading = { ...Auditor, github: { app: "author", permissions: { contents: "read", issues: "read" } } };
  assert.deepEqual((settings(load({ ...hub, roles: roles({ Auditor: reading }), audit: { since: "2026-10-29T15:00+03:00", yadaRepository: "example/one" } })) as { roles: object }).roles,
    { Product: { provider: "claude", model: null, modeId: null }, Architect: { provider: "codex", model: "gpt-5", modeId: "auto" }, Auditor: reading });
  // Without the role and without dispatch.audit the settings have neither field.
  const plain = settings(load(hub)) as { roles: object };
  assert.equal("audit" in plain, false);
  assert.equal("Auditor" in plain.roles, false);

  const reason = (field: string) => `Configuration for project "one" needs ${field}.`;
  const readOnly = reason("dispatch.roles.Auditor.github.permissions with read permissions only");
  const since = reason("dispatch.audit.since as an ISO time when dispatch.roles.Auditor is set");
  const yadaRepository = reason("dispatch.audit.yadaRepository as a repository of the owner of github.repository when dispatch.roles.Auditor is set");
  const cases: [object, string][] = [
    // The role's own checks come first, as for every role.
    [{ ...hub, roles: roles({ Auditor: { ...Auditor, provider: "" } }), audit }, reason("dispatch.roles.Auditor.provider as a Paseo provider")],
    [{ ...hub, roles: roles({ Auditor: { ...Auditor, modeId: "" } }), audit }, reason("dispatch.roles.Auditor.modeId as a non-empty string when present")],
    [{ ...hub, roles: roles({ Auditor: { ...Auditor, idleTimeout: "15 m" } }), audit }, reason("dispatch.roles.Auditor.idleTimeout as a duration such as 15m or 3h when present")],
    [{ ...hub, roles: roles({ Auditor: { ...Auditor, github: { app: "owner" } } }), audit }, reason("dispatch.roles.Auditor.github.app as author or reviewer")],
    [{ ...hub, roles: roles({ Auditor: { ...Auditor, github: { app: "reviewer", permissions: { contents: "admin" } } } }), audit },
      reason("dispatch.roles.Auditor.github.permissions as permission names mapped to read or write when present")],
    // A token without a limit, with no permission (which GitHub reads as every permission of the app), or with a write permission fails.
    ...[undefined, { app: "reviewer" }, { app: "reviewer", permissions: {} }, { app: "reviewer", permissions: { contents: "read", issues: "write" } },
      { app: "author", permissions: { contents: "write" } }].map((github): [object, string] => [{ ...hub, roles: roles({ Auditor: { ...Auditor, github } }), audit }, readOnly]),
    // The Auditor needs hub mode, then dispatch.audit.since.
    [{ ...dispatchSettings, githubApps, roles: roles({ Auditor }), audit }, reason("dispatch.hub when dispatch.roles.Auditor is set")],
    ...[undefined, null, "2026-10-29T12:00:00Z", {}, { since: "" }, { since: "2026-10-29" }, { since: "2026-10-29T12:00:00" }, { since: "yesterday" },
      { since: "2026-13-40T12:00:00Z" }, { since: 1 }].map((value): [object, string] => [{ ...hub, roles: roles({ Auditor }), audit: value }, since]),
    // Then dispatch.audit.yadaRepository (#197 C-2): missing, not owner/name, or of another owner. An invalid since comes first.
    ...[undefined, "", "yada", "example/yada/extra", "example/", "example/ya da", 1, "other/yada", "Example/yada"]
      .map((value): [object, string] => [{ ...hub, roles: roles({ Auditor }), audit: { since: audit.since, yadaRepository: value } }, yadaRepository]),
    [{ ...hub, roles: roles({ Auditor }), audit: { since: "", yadaRepository: "other/yada" } }, since],
    // dispatch.audit without the role fails, also an empty one.
    ...[audit, {}, null].map((value): [object, string] => [{ ...hub, audit: value }, reason("dispatch.roles.Auditor when dispatch.audit is set")]),
    // approvalRule is checked before the Auditor, and the Auditor before delivery.
    [{ ...hub, approvalRule: undefined, roles: roles({ Auditor: { ...Auditor, provider: "" } }) }, reason("dispatch.approvalRule when dispatch.hub is true")],
    [{ ...hub, roles: roles({ Auditor, ...deliveryRoleSettings, Worker: { provider: "" } }), delivery: { requiredChecks: ["test"] } }, since],
  ];
  for (const [dispatch, expected] of cases) assert.deepEqual(load(dispatch), failedOne(expected), JSON.stringify(dispatch));
});

// The routes of #53 (Book chapter 3, "First step"): bug skips Product and the Architect, and hub mode delivers without dispatch.delivery.
test("firstStep sends bug alone to the Worker, and the missing-delivery reason names skip-architect when present, else bug", () => {
  const { firstStep } = startup as any;
  const facts = (labels: string[], parent: number | null = null) => ({ repository: "example/one", issue: 4, parent, labels });
  const needs = (label: string) => ({ reason: `The label ${label} needs dispatch.delivery in project "one".` });
  const cases: [string[], number | null, boolean, unknown][] = [
    [["bug"], null, true, { step: "Worker" }],
    [["bug", "skip-pm"], null, true, { step: "Worker" }],
    [["bug"], 9, true, { step: "Worker" }],
    [["bug"], null, false, { step: "Worker", ...needs("bug") }],
    [["bug", "skip-architect"], null, false, { step: "Worker", ...needs("skip-architect") }],
    // Unchanged: skip-pm or a parent alone goes to the Architect, and no label to Product.
    [["skip-pm"], null, true, { step: "Architect" }],
    [[], 9, true, { step: "Architect" }],
    [[], null, true, { step: "Product" }],
  ];
  for (const [labels, parent, delivery, expected] of cases) {
    assert.deepEqual(firstStep(facts(labels, parent), delivery, "one"), expected, JSON.stringify({ labels, parent, delivery }));
  }
});

// The route of #107 (Book chapter 3, "First step"): quickfix gives the Worker route of bug, for a small change that is not a defect.
test("firstStep sends quickfix like bug to the Worker, and the missing-delivery reason names skip-architect, then bug, then quickfix", () => {
  const { firstStep } = startup as any;
  const facts = (labels: string[], parent: number | null = null) => ({ repository: "example/one", issue: 4, parent, labels });
  const needs = (label: string) => ({ reason: `The label ${label} needs dispatch.delivery in project "one".` });
  const cases: [string[], number | null, boolean, unknown][] = [
    [["quickfix"], null, true, { step: "Worker" }],
    [["quickfix", "skip-pm"], null, true, { step: "Worker" }],
    [["quickfix", "bug"], null, true, { step: "Worker" }],
    [["quickfix"], 9, true, { step: "Worker" }],
    [["quickfix"], null, false, { step: "Worker", ...needs("quickfix") }],
    [["quickfix", "bug"], null, false, { step: "Worker", ...needs("bug") }],
    [["quickfix", "skip-architect"], null, false, { step: "Worker", ...needs("skip-architect") }],
    // Label names are compared case-sensitively.
    [["Quickfix", "quick-fix"], null, true, { step: "Product" }],
  ];
  for (const [labels, parent, delivery, expected] of cases) {
    assert.deepEqual(firstStep(facts(labels, parent), delivery, "one"), expected, JSON.stringify({ labels, parent, delivery }));
  }
});

test("dispatch.stack is optional and loads as a marker path in the worktree and a stop command, checked after the tools and before specApproval", () => {
  const load = (dispatch: object) => step(loadOne, {
    type: "ProjectConfigRead", contents: JSON.stringify({ github: { repository: "example/one", project: 7, boardWriters: writers }, owner: "alice", dispatch: { githubApps: toolsGithubApps, ...dispatch } }),
  });
  const stack = (state: ReturnType<typeof load>["state"]) =>
    state.phase === "Startup" && state.checkpoint === "ProjectLoaded" && state.configuration.dispatch ? (state.configuration.dispatch as Record<string, unknown>).stack : "not loaded";
  for (const value of [{ marker: ".env", stop: ["corepack", "pnpm", "stack:down"] }, { marker: ".tmp/local-stack/dev.pid", stop: ["make", "down"] }]) {
    assert.deepEqual(stack(load({ ...dispatchSettings, stack: { ...value, other: true } }).state), value, JSON.stringify(value));
  }
  const without = load(dispatchSettings).state;
  assert.equal(without.phase === "Startup" && without.checkpoint === "ProjectLoaded" && without.configuration.dispatch && "stack" in without.configuration.dispatch, false);

  const reason = 'Configuration for project "one" needs dispatch.stack as a marker path in the worktree and a stop command.';
  const stop = ["corepack", "pnpm", "stack:down"];
  for (const value of [null, ".env", [], {}, { marker: ".env" }, { stop }, { marker: "", stop }, { marker: "/srv/one/.env", stop }, { marker: "../.env", stop },
    { marker: "a/../../.env", stop }, { marker: 1, stop }, { marker: ".env", stop: [] }, { marker: ".env", stop: "stack:down" }, { marker: ".env", stop: [""] },
    { marker: ".env", stop: ["corepack", 1] }]) {
    assert.deepEqual(load({ ...dispatchSettings, stack: value }), failedOne(reason), JSON.stringify(value));
  }
  // The tools are checked before the stack, and the stack before specApproval.
  assert.deepEqual(load({ ...dispatchSettings, tools: [""], stack: null }), failedOne('Configuration for project "one" needs dispatch.tools as a list of command names.'));
  assert.deepEqual(load({ ...dispatchSettings, stack: null, specApproval: "yes" }), failedOne(reason));
});

// The board check (#330 C-6): the owner's statement of the board writers, and the board's enabled workflows.

test("a project without the owner's statement of the board writers, or with another statement, fails at the load", () => {
  const statement = 'Configuration for project "one" needs github.boardWriters as the owner\'s statement of the board writers.';
  const date = 'Configuration for project "one" needs github.boardWriters.date as a real date such as 2026-10-31.';
  const owner = 'Configuration for project "one" needs github.boardWriters.owner equal to owner.';
  const admitters = 'Configuration for project "one" needs github.boardWriters.admitters equal to admitters.';
  const load = (boardWriters: unknown, admitted: string[] = ["lead-bot", "bob"]) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({
    github: { repository: "example/one", project: 7, ...boardWriters === undefined ? {} : { boardWriters } }, owner: "alice", admitters: admitted,
  }) });
  const stated = { owner: "alice", admitters: ["lead-bot", "bob"], date: "2026-10-31" };
  const cases: [unknown, string][] = [
    [undefined, statement],
    [null, statement],
    ["alice", statement],
    [[stated], statement],
    [{ ...stated, owner: undefined }, statement],
    [{ ...stated, owner: "" }, statement],
    [{ ...stated, admitters: undefined }, statement],
    [{ ...stated, admitters: "lead-bot" }, statement],
    [{ ...stated, admitters: ["lead-bot", ""] }, statement],
    [{ ...stated, date: undefined }, date],
    [{ ...stated, date: "2026-02-30" }, date],
    [{ ...stated, date: "2026-13-01" }, date],
    [{ ...stated, date: "2026-10-31T00:00:00Z" }, date],
    [{ ...stated, date: "31.10.2026" }, date],
    [{ ...stated, date: 20261031 }, date],
    [{ ...stated, owner: "bob" }, owner],
    [{ ...stated, owner: "Alice" }, owner],
    [{ ...stated, admitters: ["lead-bot"] }, admitters],
    [{ ...stated, admitters: ["lead-bot", "bob", "carol"] }, admitters],
    [{ ...stated, admitters: ["lead-bot", "lead-bot"] }, admitters],
    [{ ...stated, admitters: [] }, admitters],
  ];
  for (const [boardWriters, reason] of cases) assert.deepEqual(load(boardWriters), failedOne(reason), JSON.stringify(boardWriters));
  // The order of the stated admitters does not count, and the statement does not enter the state.
  const loaded = load({ ...stated, admitters: ["bob", "lead-bot"] });
  assert.equal(loaded.state.checkpoint, "ProjectLoaded");
  assert.deepEqual((loaded.state as ProjectLoadedState).configuration.github, { repository: "example/one", project: 7 });
  // A statement of no admitters needs a configuration without admitters.
  assert.deepEqual(load({ ...stated, admitters: [] }, []).state.checkpoint, "ProjectLoaded");
  assert.deepEqual(load({ ...stated, admitters: ["lead-bot"] }, []), failedOne(admitters));
});

test("github.permittedWorkflows is an optional list of workflow names that loads only when the project sets it", () => {
  const reason = 'Configuration for project "one" needs github.permittedWorkflows as a list of workflow names.';
  const load = (permittedWorkflows: unknown) => step(loadOne, { type: "ProjectConfigRead", contents: JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: writers, permittedWorkflows }, owner: "alice",
  }) });
  for (const value of [null, "Item closed", [""], [7], {}]) assert.deepEqual(load(value), failedOne(reason), JSON.stringify(value));
  assert.deepEqual((load(["Item closed"]).state as ProjectLoadedState).configuration.github,
    { repository: "example/one", project: 7, permittedWorkflows: ["Item closed"] });
  assert.deepEqual((load([]).state as ProjectLoadedState).configuration.github, { repository: "example/one", project: 7, permittedWorkflows: [] });
  assert.deepEqual(load(undefined).state, loadedOne);
});

test("an enabled workflow outside the permitted list fails the project at the board read, and a disabled one does not", () => {
  const items = [issue(1, "Planned")];
  const read = (nodes: { name: string; enabled: boolean }[], loaded: ProjectLoadedState = loadedOne, totalCount = nodes.length) =>
    step(loaded, { type: "BoardRead", items, board, workflows: { totalCount, nodes } });
  const outside = (name: string) => failedOne(`The board of project "one" has the enabled workflow "${name}", which github.permittedWorkflows does not permit.`);

  // The default list permits only "Auto-add sub-issues to project".
  assert.equal(read([{ name: "Auto-add sub-issues to project", enabled: true }]).state.phase, "Ready");
  assert.equal(read([]).state.phase, "Ready");
  assert.equal(read([{ name: "Item closed", enabled: false }, { name: "Pull request merged", enabled: false }]).state.phase, "Ready");
  assert.deepEqual(read([{ name: "Auto-add sub-issues to project", enabled: true }, { name: "Item closed", enabled: true }]), outside("Item closed"));
  assert.deepEqual(read([{ name: "auto-add sub-issues to project", enabled: true }]), outside("auto-add sub-issues to project"));
  // The check also holds when no issue is admitted.
  assert.deepEqual(step(loadedOne, { type: "BoardRead", items: [], board, workflows: { totalCount: 1, nodes: [{ name: "Item added to project", enabled: true }] } }),
    outside("Item added to project"));

  // A configured list replaces the default.
  const configured = (permittedWorkflows: string[]): ProjectLoadedState =>
    ({ ...loadedOne, configuration: { ...loadedOne.configuration, github: { ...loadedOne.configuration.github, permittedWorkflows } } });
  assert.equal(read([{ name: "Item closed", enabled: true }], configured(["Item closed"])).state.phase, "Ready");
  assert.deepEqual(read([{ name: "Auto-add sub-issues to project", enabled: true }], configured(["Item closed"])), outside("Auto-add sub-issues to project"));
  assert.deepEqual(read([{ name: "Auto-add sub-issues to project", enabled: true }], configured([])), outside("Auto-add sub-issues to project"));
  assert.equal(read([{ name: "Auto-add sub-issues to project", enabled: false }], configured([])).state.phase, "Ready");
});

test("a board with more workflows than the read shows fails the project", () => {
  const nodes = [{ name: "Auto-add sub-issues to project", enabled: true }];
  assert.deepEqual(step(loadedOne, { type: "BoardRead", items: [issue(1, "Planned")], board, workflows: { totalCount: 2, nodes } }),
    failedOne('The board of project "one" has 2 workflows, more than the 1 that the read shows.'));
  assert.deepEqual(step(loadedOne, { type: "BoardRead", items: [], board, workflows: { totalCount: 21, nodes: [] } }),
    failedOne('The board of project "one" has 21 workflows, more than the 0 that the read shows.'));
});

// Admission by the column (#330 ST-4): each card in Planned, In work, Stuck, or Blocked is admitted, whoever moved it and whenever. The
// first step and the admission time come later, from YADA's admission record.
test("#327: a card in an admitted column is admitted without a status event, and Ready gives its card, parent, and choices but no step or time", () => {
  const items = [
    issue(1, "Planned"), issue(2, "In work", { parent: 9 }), issue(3, "Stuck", { fields: { "Worker model": "gpt-6" } }), issue(4, "Blocked"),
    issue(5, "Done"), issue(6, null), issue(7, "Backlog"),
  ];
  assert.deepEqual(step(loadedOne, { type: "BoardRead", items, board, workflows }), {
    state: {
      phase: "Ready", projectName: "one", board, done: [5],
      issues: [admittedEntry(1, "Planned"), admittedEntry(2, "In work", 9), { ...admittedEntry(3, "Stuck"), agents: { Worker: { model: "gpt-6" } } }, admittedEntry(4, "Blocked")],
    },
    actions: [],
  });
});

test("a halt that clears the Status holds the issue: the board is Idle, with no write", () => {
  assert.deepEqual(step(loadedOne, { type: "BoardRead", items: [issue(1, null), issue(2, "Done")], board, workflows }), { state: { phase: "Idle", projectName: "one" }, actions: [] });
});

test("issue defaults apply to all six roles; each role overrides only its selected fields", () => {
  const fields = { "Issue provider": "codex", "Issue model": "alex", "Issue effort": "medium", "Reviewer effort": "high" };
  const state = step(loadedOne, { type: "BoardRead", items: [issue(1, "Planned", { fields }), issue(2, "Planned")], board, workflows }).state;
  assert.equal(state.phase, "Ready");
  const common = { provider: "codex", model: "alex", thinkingOptionId: "medium" };
  assert.deepEqual(state.issues[0].agents, { Product: common, Architect: common, Worker: common, Fixer: common, Documenter: common, Reviewer: { ...common, thinkingOptionId: "high" } });
  assert.equal(state.issues[1].agents, undefined);
});

// "Waiting for domain review" is an admitted, unfinished column (#stack-prs): a card there stays in the flow, and its blocker is followed.
test("a card in Waiting for domain review is admitted and unfinished, and the flow follows it as a blocker", async () => {
  assert.equal(startup.unfinished.has("Waiting for domain review"), true);
  const loaded = step(loadedOne, { type: "BoardRead", items: [issue(1, "Waiting for domain review")], board, workflows });
  assert.equal(loaded.state.phase, "Ready");
  if (loaded.state.phase === "Ready") assert.deepEqual(loaded.state.issues, [admittedEntry(1, "Waiting for domain review")]);
  const card = { issue: 5, issueId: "I_5", itemId: "PVTI_5", status: "Waiting for domain review", labels: [], parent: null } as BoardItem;
  assert.deepEqual([...startup.deepCards([card])], ["PVTI_5"]);
  const { followedBlocker, followedColumns } = await import("../src/flow.ts");
  assert.ok(followedColumns.includes("Waiting for domain review"));
  assert.equal(followedBlocker({ number: 5, state: "OPEN", stateReason: null } as never, [card]), true);
});
