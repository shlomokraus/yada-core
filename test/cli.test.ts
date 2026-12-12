import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { admissionComments } from "../src/admission.ts";
import { issueWorkspaceId } from "../src/issue-workspace.ts";
import { derivedAgentId } from "../src/request.ts";
import { routeLabels } from "../src/startup.ts";
import { fakePaseo, session } from "./fake-paseo.ts";
import { clonedRepository, gitRepository } from "./git-repository.ts";
import test from "node:test";
import type { TestContext } from "node:test";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const command = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const unreachableGitHub = "http://127.0.0.1:9/graphql";
const unreachablePaseo = "ws://127.0.0.1:9/ws";
// No test reaches the real Decisions API: a test without its own fake server gets an address that refuses connections.
const unreachableDecisions = "http://127.0.0.1:9/v1/decisions";

async function fixture(t: TestContext, files: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), "yada-start-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), contents);
  }
  return directory;
}

// operations lists the GraphQL operation name of each request, for example Board, Card, or MoveCard.
// A GitHub that answers each request from response. A function response also answers the comment read of the passes outside hub mode:
// each issue's comments with YADA's admission record of its text at the first such read, at admittedAt. In hub mode the flow writes
// that record; the fake stands in for it here. readmit deletes an issue's record, so that the next read records the issue's text again
// at the given time, as after the owner deleted its head.
async function fakeGitHub(t: TestContext, status: number, response: unknown, beforeReply = async () => {}) {
  const requests: { authorization?: string; variables: unknown }[] = [];
  const operations: string[] = [];
  const records = new Map<number, Record<string, unknown>>();
  const times = new Map<number, string>();
  const answer = (variables: any, query: string) => {
    // The deep read of the board's cards answers each item as the board page shows it (#391).
    if (operation(query) === "BoardItems") {
      const page = (typeof response === "function" ? response({ owner: "example", project: 7, after: null }, "query Board(") : response) as any;
      const nodes: any[] = page?.data?.organization?.projectV2?.items?.nodes ?? [];
      return { data: { nodes: (variables.ids as string[]).map((id) => nodes.find((node) => node.id === id) ?? null) } };
    }
    if (typeof response !== "function") return response;
    if (operation(query) !== "IssuesComments") return response(variables, query);
    return { data: { nodes: (variables.ids as string[]).map((id) => {
      const number = Number(id.replace("I_", ""));
      const read = response({ owner: "example", name: "one", number, after: null }, "query Comments(") as any;
      // A record from a failed issue read holds no text, and the next read records the issue again.
      if (!records.has(number) || records.get(number)!.failed) {
        const issue = (response({ owner: "example", name: "one", number }, "query Issue(") as any)?.data?.repository?.issue;
        const card = (response({ owner: "example", project: 7, after: null }, "query Board(") as any)?.data?.organization?.projectV2?.items?.nodes
          ?.find((item: any) => item.content?.number === number)?.content;
        const current: string[] | null = card?.labels ? card.labels.nodes.map((label: { name: string }) => label.name) : [];
        const labels = card?.labels && card.labels.totalCount !== card.labels.nodes.length ? null : routeLabels.filter((label) => current!.includes(label));
        const at = times.get(number) ?? admittedAt;
        records.set(number, {
          id: `IC_record_${number}`, url: `https://github.test/${number}#record`, createdAt: at, lastEditedAt: null, author: { login: "agent-bot" }, editor: null,
          body: admissionComments({ at, labels, title: issue?.title ?? null, text: issue?.body ?? null }).at(-1)!.body, failed: issue === undefined,
        });
      }
      const { failed: _, ...record } = records.get(number)!;
      return { id, number, comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [record, ...read?.data?.repository?.issue?.comments?.nodes ?? []] } };
    }) } };
  };
  const server = createServer(async (request, reply) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { query, variables } = JSON.parse(body);
    requests.push({ authorization: request.headers.authorization, variables });
    operations.push(operation(query));
    await beforeReply();
    reply.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(answer(variables, query)));
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const readmit = (issue: number, at: string) => { records.delete(issue); times.set(issue, at); };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`, requests, operations, readmit };
}
// The admission time of each issue's first record.
const admittedAt = "2026-10-10T12:00:00Z";

function operation(query: string) {
  return /^\s*(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "";
}

function launch(directory: string, args: string[], github = unreachableGitHub, environment = {}) {
  let child: ReturnType<typeof execFile>;
  const finished = new Promise<{ status: unknown; stdout: string; stderr: string }>((done) => {
    child = execFile(
      process.execPath,
      [command, ...args],
      { cwd: directory, timeout: 5000, env: { ...process.env, GH_TOKEN: "test-token", GITHUB_GRAPHQL_URL: github, YADA_PASEO_URL: unreachablePaseo, YADA_DECISIONS_URL: unreachableDecisions, ...environment } },
      (error, stdout, stderr) => done({ status: error ? error.code : 0, stdout, stderr }),
    );
  });
  return { child: child!, finished };
}

function run(directory: string, args: string[], github = unreachableGitHub) {
  return launch(directory, args, github).finished;
}

async function heldBoard(t: TestContext) {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let first = true;
  const github = await fakeGitHub(t, 200, board([]), async () => {
    if (first) {
      first = false;
      entered.resolve();
      await gate.promise;
    }
  });
  t.after(() => gate.resolve());
  return { ...github, entered: entered.promise, release: () => gate.resolve() };
}

async function holdingRun(t: TestContext, directory: string, github: Awaited<ReturnType<typeof heldBoard>>) {
  const running = launch(directory, ["start", "one"], github.url);
  t.after(() => { running.child.kill("SIGKILL"); });
  await Promise.race([
    github.entered,
    running.finished.then((result) => { throw new Error(`Tracker exited before reading the board: ${JSON.stringify(result)}`); }),
  ]);
  return running;
}

const projects = {
  "projects/one/config.json": '{"github":{"repository":"example/one","project":7,"boardWriters":{"owner":"alice","admitters":[],"date":"2026-10-31"}},"owner":"alice"}',
  "projects/another/config.json": '{"github":{"repository":"example/another","project":8,"boardWriters":{"owner":"alice","admitters":[],"date":"2026-10-31"}},"owner":"alice"}',
};

test("a local board override does not change the board of another project", async (t) => {
  const directory = await fixture(t, {
    ...projects,
    "projects/one/config.local.json": '{"github":{"boardOwner":"shared-org","project":42}}',
  });
  const github = await fakeGitHub(t, 200, board([]));

  const first = await run(directory, ["start", "one"], github.url);
  const second = await run(directory, ["start", "another"], github.url);

  assert.equal(first.status, 0, first.stdout || first.stderr);
  assert.equal(second.status, 0, second.stdout || second.stderr);
  assert.deepEqual(github.requests.map(({ variables }) => variables), [
    { owner: "shared-org", project: 42, after: null },
    { owner: "example", project: 8, after: null },
  ]);
});

test("an invalid or unreadable local board override stops startup before the board read", async (t) => {
  const path = "projects/one/config.local.json";
  const directory = await fixture(t, { ...projects, [`${path}/placeholder`]: "" });
  const github = await fakeGitHub(t, 200, board([]));

  async function check(reason: RegExp) {
    const result = await run(directory, ["start", "one"], github.url);
    assert.equal(result.status, 1, result.stdout || result.stderr);
    const failure = JSON.parse(result.stdout);
    assert.equal(failure.checkpoint, "ProjectLoadFailed");
    assert.match(failure.reason, reason);
    assert.equal(github.requests.length, 0);
  }

  await check(/read .*config\.local\.json/);
  await rm(join(directory, path), { recursive: true });
  for (const [contents, reason] of [
    ["{", /valid JSON/],
    ['{"github":{"boardOwner":"shared-org","project":0}}', /github\.project/],
    ['{"github":{"boardOwner":"not/an-org","project":42}}', /github\.boardOwner/],
    ['{"github":{"boardOwner":"shared-org","project":42,"repository":"other/repo"}}', /only host settings/],
  ] as const) {
    await writeFile(join(directory, path), contents);
    await check(reason);
  }
});

// The board's Status field and its options, as GitHub returns them.
const statusField = {
  id: "status-field",
  options: [{ id: "o-planned", name: "Planned" }, { id: "o-work", name: "In work" }, { id: "o-stuck", name: "Stuck" }, { id: "o-done", name: "Done" }],
};

// The board's items as the board query reads them: each issue of example/one with a card on the board, with the card's fields and its
// first 10 project items by ID.
function board(issues: any[]) {
  const items = issues.flatMap(({ projectItems, ...fields }) => {
    const card = projectItems.nodes.find((node: { project: { id: string } }) => node.project.id === "board");
    if (!card && projectItems.totalCount === projectItems.nodes.length) return [];
    return [{
      id: card?.id ?? `PVTI_${fields.number}`, isArchived: false, status: card?.status ?? null, fieldValues: card?.fieldValues ?? { nodes: [] },
      content: {
        __typename: "Issue", repository: { nameWithOwner: "example/one" }, ...fields,
        projectItems: { totalCount: projectItems.totalCount, nodes: projectItems.nodes.slice(0, 10).map(({ id, project }: { id: string; project: unknown }) => ({ id, project })) },
      },
    }];
  });
  return { data: { organization: { projectV2: { id: "board", statusField, workflows: { totalCount: 0, nodes: [] }, items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: items } } } } };
}

// A label change in the issue's timeline, as the board query reads it.
type LabelEvent = { __typename: "LabeledEvent" | "UnlabeledEvent"; createdAt: string; label: { name: string }; actor: { __typename: string; login: string } | null };
function admitted(number = 1, status = "Planned", labels: string[] = []) {
  return {
    id: `I_${number}`, number, state: "OPEN", stateReason: null, closedAt: null, labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) }, parent: null,
    labelEvents: { pageInfo: { hasNextPage: false }, nodes: [] as LabelEvent[] },
    projectItems: { totalCount: 1, nodes: [{
      id: `PVTI_${number}`, project: { id: "board" }, status: { name: status } as { name: string } | null,
      fieldValues: { nodes: [{ name: status, field: { name: "Status" } }] as ({ name: string; field: { name: string } } | Record<string, never>)[] },
    }] },
    // A card in another column shows the move there after its admission, as GitHub does.
    timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [
      { status: "Planned", actor: { login: "alice" }, project: { id: "board" }, createdAt: "2026-10-10T12:00:00Z" },
      ...status === "Planned" ? [] : [{ status, actor: { login: "alice" }, project: { id: "board" }, createdAt: "2026-10-10T12:01:00Z" }],
    ] as {
      status: string; actor: { login: string }; project: { id: string }; createdAt: string;
    }[] },
  };
}

// Faults and changes that a test can set between passes: a failing move, failing issue reads, a change right before a card read,
// the login that GH_TOKEN acts as, a failing comment post, and the current issue body.
type Faults = {
  move?: string | null; issues?: Set<number>; beforeCardRead?: (item: ReturnType<typeof admitted>) => void;
  viewer?: string; comment?: string | null; body?: string;
  // lost: GitHub archives the card, and its answer is lost.
  archive?: "lost";
};

// A GitHub that keeps its board and comments like the real one: the move mutation changes the card's Status and records the move
// by the agent login, and a comment post adds the comment by the agent login. Answers the board, card, issue, comments, and
// viewer queries. comments holds each issue's comments.
function requestResponses(items = [admitted()], comments: Record<number, unknown[]> | (() => unknown) = {}, faults: Faults = {}) {
  let posted = 0;
  // The issues whose card GitHub archived.
  const archived = new Set<number>();
  return (variables: Record<string, any>, query = "") => {
    const name = operation(query);
    if (name === "Viewer") return { data: { viewer: { login: faults.viewer ?? "agent-bot[bot]" } } };
    // The hub pass's list of open and merged pull requests.
    if (name === "BranchPullRequests") return { data: { repository: { pullRequests: { nodes: [] } } } };
    if (name === "AddComment") {
      if (faults.comment) return { data: { addComment: null }, errors: [{ message: faults.comment }] };
      const issue = Number(String(variables.subjectId).replace("I_", ""));
      posted++;
      const node = {
        id: `IC_posted_${posted}`, url: `https://github.test/${issue}#posted-${posted}`, body: variables.body, author: { login: "agent-bot" }, editor: null,
        createdAt: new Date(Date.now() + posted * 1_000).toISOString(), lastEditedAt: null,
      };
      if (typeof comments !== "function") (comments[issue] ??= []).push(node);
      return { data: { addComment: { commentEdge: { node: { id: node.id, url: node.url } } } } };
    }
    if (name === "MoveCard") {
      if (faults.move) return { data: null, errors: [{ message: faults.move }] };
      const item = items.find((issue) => issue.projectItems.nodes[0].id === variables.itemId)!;
      const status = statusField.options.find((option) => option.id === variables.optionId)!.name;
      item.projectItems.nodes[0].status = { name: status };
      item.timelineItems.nodes.push({ status, actor: { login: "agent-bot" }, project: { id: "board" }, createdAt: new Date().toISOString() });
      return { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: variables.itemId } } } };
    }
    if (name === "Card") {
      const item = items.find((issue) => issue.number === variables.number)!;
      faults.beforeCardRead?.(item);
      // An archived card is no card for the read.
      if (archived.has(item.number)) return { data: { repository: { issue: { ...item, projectItems: { totalCount: 0, nodes: [] } } } } };
      return { data: { repository: { issue: item } } };
    }
    if (name === "ArchiveCard") {
      const item = items.find((issue) => issue.projectItems.nodes[0].id === variables.itemId)!;
      archived.add(item.number);
      if (faults.archive === "lost") return { data: null, errors: [{ message: "The connection was reset." }] };
      return { data: { archiveProjectV2Item: { item: { id: variables.itemId } } } };
    }
    if (name === "BoardIssue") {
      return { data: { node: items.find((issue) => issue.id === variables.id) ?? null } };
    }
    if (variables.number === undefined) return board(items.filter((issue) => !archived.has(issue.number)));
    if ("after" in variables) {
      return typeof comments === "function" ? comments() : { data: { repository: { issue: { comments: {
        pageInfo: { hasNextPage: false, endCursor: null }, nodes: comments[variables.number] ?? [],
      } } } } };
    }
    if (faults.issues?.has(variables.number)) return { errors: [{ message: `Issue ${variables.number} cannot be read.` }] };
    return { data: { repository: { issue: {
      id: `I_${variables.number}`, title: "Title", body: faults.body ?? "Exact issue body",
      userContentEdits: { pageInfo: { hasNextPage: false }, nodes: [] },
      timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
    } } } };
  };
}

// The Status option of each card move that the fake GitHub received, by issue. The Tracker never moves into Planned or Done.
function moves(github: { requests: { variables: unknown }[]; operations: string[] }) {
  return github.operations.flatMap((name, index) => name === "MoveCard" ? [github.requests[index].variables as { itemId: string; optionId: string }] : [])
    .map(({ itemId, optionId }) => ({ itemId, to: statusField.options.find((option) => option.id === optionId)!.name }));
}

// The project "one" with dispatch settings on a real checkout, whose agent login writes the admission records. A project without
// dispatch settings has no agent login, so no record counts for it.
async function recordingProject(t: TestContext) {
  const { directory: checkout } = await gitRepository(t, ["2026-10-01T00:00:00Z"]);
  return fixture(t, { "projects/one/config.json": JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } }, owner: "alice",
    dispatch: {
      checkout, baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile: "/nonexistent/decisions.key",
      roles: { Product: { provider: "claude" }, Architect: { provider: "claude" } },
    },
  }) });
}

test("a run without --dispatch ends at Ready: it prints the admitted issues from the board read alone, writes no local record, and exits with status 0", async (t) => {
  const directory = await recordingProject(t);
  const github = await fakeGitHub(t, 200, requestResponses());
  const result = await run(directory, ["start", "one"], github.url);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.equal(output.phase, "Ready");
  assert.equal(output.projectName, "one");
  assert.deepEqual(output.issues.map((issue: { issue: number; itemId: string }) => [issue.issue, issue.itemId]), [[1, "PVTI_1"]]);
  // The board read alone: its cards, and the deep facts of the admitted card.
  assert.deepEqual(github.requests, [
    { authorization: "bearer test-token", variables: { owner: "example", project: 7, after: null } },
    { authorization: "bearer test-token", variables: { ids: ["PVTI_1"] } },
  ]);
  assert.deepEqual(await readdir(join(directory, ".yada")), ["locks"]);
});

test("a --dispatch pass of a project that does not set dispatch.hub fails after startup with the reason, contacts no Paseo, and exits with status 1", async (t) => {
  const directory = await recordingProject(t);
  const github = await fakeGitHub(t, 200, requestResponses());
  for (const args of [["start", "one", "--dispatch"], ["start", "one", "--dispatch", "--dry-run"]]) {
    const result = await run(directory, args, github.url);
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.phase, "Startup");
    assert.equal(output.checkpoint, "ProjectLoadFailed");
    assert.equal(output.reason, 'Project "one" does not set dispatch.hub. YADA runs only in hub mode.');
  }
  // Each run made the board read alone.
  assert.equal(github.requests.length, 4);
});

test("start one prints Idle and exits successfully when the board has nothing admitted", async (t) => {
  const directory = await fixture(t, projects);
  const github = await fakeGitHub(t, 200, board([]));

  const result = await run(directory, ["start", "one"], github.url);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), { phase: "Idle", projectName: "one" });
});

test("start prints the failed state and exits with status 1 when the board cannot be read", async (t) => {
  const directory = await fixture(t, projects);
  const github = await fakeGitHub(t, 401, { message: "Bad credentials" });

  const result = await run(directory, ["start", "one"], github.url);

  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    phase: "Startup",
    checkpoint: "BoardReadFailed",
    projectName: "one",
    reason: 'Cannot read the board for project "one": GitHub returned HTTP 401.',
  });
});

test("start with a missing project prints the failed state and exits with status 1", async (t) => {
  const directory = await fixture(t, {
    "projects/another/config.json": projects["projects/another/config.json"],
  });

  const result = await run(directory, ["start", "one"]);

  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    phase: "Startup",
    checkpoint: "ProjectLoadFailed",
    projectName: "one",
    reason: 'Cannot read configuration for project "one".',
  });
});

test("start does not read a configuration outside the projects directory", async (t) => {
  const directory = await fixture(t, {
    "outside/config.json": '{"github":{"repository":"example/outside","project":9,"boardWriters":{"owner":"alice","admitters":[],"date":"2026-10-31"}},"owner":"alice"}',
  });

  const result = await run(directory, ["start", "../outside"]);

  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).checkpoint, "ProjectLoadFailed");
});

test("start without a project prints usage and exits with status 1", async (t) => {
  const directory = await fixture(t, {});

  const result = await run(directory, ["start"]);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Usage: node src/cli.ts start <project> [--dispatch [--dry-run]]\n");
  for (const args of [["start", "one", "--dispatched"], ["start", "one", "--dispatch", "extra"], ["start", "--dispatch", "one"]]) {
    const other = await run(directory, args);
    assert.equal(other.status, 1);
    assert.equal(other.stdout, "");
    assert.equal(other.stderr, "Usage: node src/cli.ts start <project> [--dispatch [--dry-run]]\n");
  }
});

test("overlapping runs of one project fail immediately while other projects can run", async (t) => {
  const directory = await fixture(t, projects);
  const github = await heldBoard(t);
  const first = await holdingRun(t, directory, github);

  const second = await run(directory, ["start", "one"], github.url);
  assert.equal(second.status, 1, second.stderr);
  assert.equal(second.stderr, "");
  assert.deepEqual(JSON.parse(second.stdout), {
    phase: "Startup", checkpoint: "ProjectLockFailed", projectName: "one",
    reason: 'Cannot lock project "one": Another Tracker run holds the project lock.',
  });
  assert.equal(github.requests.length, 1, "The rejected run must not reach GitHub.");

  const independent = await run(directory, ["start", "another"], github.url);
  assert.equal(independent.status, 0, independent.stderr);
  assert.equal(JSON.parse(independent.stdout).phase, "Idle");
  assert.equal(github.requests.length, 2);

  const third = await run(directory, ["start", "one"], github.url);
  assert.equal(third.status, 1);
  assert.equal(JSON.parse(third.stdout).checkpoint, "ProjectLockFailed");
  assert.equal(github.requests.length, 2, "A rejected contender must not release the holder's lock.");

  github.release();
  assert.equal((await first.finished).status, 0);
  const next = await run(directory, ["start", "one"], github.url);
  assert.equal(next.status, 0, next.stderr);
});

test("a killed Tracker releases the project lock without deleting a stale file", async (t) => {
  const directory = await fixture(t, projects);
  const github = await heldBoard(t);
  const first = await holdingRun(t, directory, github);

  first.child.kill("SIGKILL");
  await first.finished;
  const next = await run(directory, ["start", "one"], github.url);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(JSON.parse(next.stdout).phase, "Idle");
  assert.equal(github.requests.length, 2);
});

test("configuration and board failures release the project lock", async (t) => {
  const directory = await fixture(t, { "projects/one/config.json": "invalid JSON" });
  const broken = await run(directory, ["start", "one"]);
  assert.equal(JSON.parse(broken.stdout).checkpoint, "ProjectLoadFailed");

  await writeFile(join(directory, "projects/one/config.json"), projects["projects/one/config.json"]);
  const denied = await fakeGitHub(t, 401, {});
  const failed = await run(directory, ["start", "one"], denied.url);
  assert.equal(JSON.parse(failed.stdout).checkpoint, "BoardReadFailed");

  const github = await fakeGitHub(t, 200, board([]));
  const next = await run(directory, ["start", "one"], github.url);
  assert.equal(next.status, 0, next.stderr);
});

test("an unusable lock directory fails before reading GitHub", async (t) => {
  const directory = await fixture(t, { ...projects, ".yada": "a file blocks the lock directory" });
  const github = await fakeGitHub(t, 200, board([]));
  const result = await run(directory, ["start", "one"], github.url);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).checkpoint, "ProjectLockFailed");
  assert.equal(github.requests.length, 0);
});

test("missing flock fails closed instead of running without a lock", async (t) => {
  const directory = await fixture(t, projects);
  const github = await fakeGitHub(t, 200, board([]));
  const result = await launch(directory, ["start", "one"], github.url, { PATH: "" }).finished;
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).checkpoint, "ProjectLockFailed");
  assert.equal(github.requests.length, 0);
});

// An agent snapshot as the daemon sends it. A running agent has an open turn.
function agentSnapshot(id: string, labels: Record<string, string>, running = true) {
  return {
    id, provider: "claude", cwd: "/srv", model: null, createdAt: "2026-10-23T00:00:00.000Z",
    updatedAt: new Date(Date.now() - (running ? 0 : 46 * 60_000)).toISOString(),
    lastUserMessageAt: null, status: running ? "running" : "idle", activeTurn: running ? { turnId: "turn-1", startedAt: null } : null,
    capabilities: {}, currentModeId: null, availableModes: [], pendingPermissions: [], persistence: null, title: null, labels,
  };
}

// The derived identity of an admitted issue's Product request in these tests.
function productOperation(issue: number) {
  const scopeRevision = `sha256:${sha256(JSON.stringify({ id: `I_${issue}`, title: "Title", body: "Exact issue body" }))}`;
  return { scopeRevision, operationId: sha256(JSON.stringify(["yada.operation.v1", "example/one", issue, "Product", scopeRevision])) };
}

const artifact = (kind: string) => ({ kind, ref: `self#${kind}`, revision: "1", digest: `sha256:${"a".repeat(64)}` });
// The specification that each result comment carries inline, and its artifact with the digest of that text.
const specText = "## Specification";
const spec = { ...artifact("spec"), ref: "self#specification", digest: `sha256:${sha256(specText)}` };

// A comment with a valid completed result receipt for the issue's root operation: Product with a spec unless options say otherwise.
// createdAt is the receipt's creation time, which starts the deadline of its judgment.
// name gives the comment's node ID and URL, so one issue can hold a Product and an Architect result.
function resultComment(
  issue: number, author = "agent-bot", { role = "Product", artifacts = [spec], createdAt = "2026-10-11T00:00:00Z", text = specText, name = "result" }:
  { role?: string; artifacts?: unknown[]; createdAt?: string; text?: string; name?: string } = {},
) {
  const { scopeRevision } = productOperation(issue);
  const operationId = sha256(JSON.stringify(["yada.operation.v1", "example/one", issue, role, scopeRevision]));
  const receipt = {
    version: 1, operation_id: operationId, role, issue: { repository: "example/one", id: `I_${issue}`, number: issue },
    scope_revision: scopeRevision, outcome: "completed", inspected_commit: null, artifacts, checks: [], questions: [], pr_head: null, summary: "Published.",
  };
  return {
    id: `IC_${name}_${issue}`, url: `https://github.test/${issue}#${name}`, author: { login: author }, editor: null,
    createdAt, lastEditedAt: null, body: `<!-- yada-result:v1 -->\n${JSON.stringify(receipt)}\n\n${text}`,
  };
}

// A question's ID, derived like the Tracker does.
function questionId(operationId: string, kind: string) {
  return `q-${sha256(JSON.stringify(["yada.question.v1", operationId, kind])).slice(0, 16)}`;
}

// The owner's comment, created after every comment that the fake GitHub posts.
function ownerComment(id: string, body: string, author = "alice") {
  return { id, url: `https://github.test/answer/${id}`, author: { login: author }, editor: null,
    createdAt: new Date(Date.now() + 60_000).toISOString(), lastEditedAt: null, body };
}

// Each comment that the fake GitHub received as a post, and the number of all writes: comment posts and card moves.
function posts(github: { requests: { variables: unknown }[]; operations: string[] }) {
  return github.operations.flatMap((name, index) => name === "AddComment" ? [github.requests[index].variables as { subjectId: string; body: string }] : []);
}
function writes(github: { operations: string[] }) {
  return github.operations.filter((name) => name === "AddComment" || name === "MoveCard").length;
}

// A Paseo workspace as fetch_workspaces_response describes it: a Paseo-owned worktree of the checkout under the slug of its branch.
function worktreeWorkspace(id: string, slug: string, checkout: string) {
  const directory = `/paseo/worktrees/h1/${slug}`;
  return {
    id, projectId: "prj_1", projectDisplayName: "one", projectRootPath: checkout, workspaceDirectory: directory, worktreeSlug: slug, projectKind: "git",
    workspaceKind: "worktree", name: slug, archivingAt: null, status: "done", statusEnteredAt: null, activityAt: null, scripts: [],
    project: {
      projectKey: "prj_1", projectName: "one", workspaceName: slug,
      checkout: { cwd: directory, isGit: true, currentBranch: slug, remoteUrl: null, worktreeRoot: directory, isPaseoOwnedWorktree: true, mainRepoRoot: checkout },
    },
  };
}

// A fake Paseo daemon that keeps creation receipts, labeled agents, their timelines of user messages, and message receipts
// across runs, like the real one. faults.message refuses every message, faults.timeline fails every timeline read, faults.lose
// delivers the next message but closes the connection instead of answering, as when the answer is lost, and faults.archive refuses
// every agent archive.
// Each created agent gets its own worktree workspace. An archive archives the agent; a workspace archive archives the workspace and
// every agent in it, and an archived workspace is no longer listed.
async function paseoDaemon(t: TestContext, create: "complete" | "close" = "complete") {
  const receipts = new Map<string, unknown>();
  const agents: (ReturnType<typeof agentSnapshot> & { workspaceId?: string; archivedAt?: string | null })[] = [];
  const workspaces: (ReturnType<typeof worktreeWorkspace> & { archivedAt?: string })[] = [];
  const timelines = new Map<string, { text: string; messageId?: string; clientMessageId?: string }[]>();
  const delivered = new Map<string, string>();
  const faults: { message?: string; timeline?: string; lose?: boolean; archive?: string } = {};
  const daemon = await fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, any>;
    const answer = (type: string, payload: object) => connection.send(session({ type, payload: { requestId: message.requestId, ...payload } }));
    const agent = agents.find(({ id }) => id === message.agentId);
    if (message.type === "fetch_agent_timeline_request") {
      const error = faults.timeline ?? (agent ? null : `Agent not found: ${message.agentId}`);
      const entries = error ? [] : timelines.get(agent!.id)!.map((item, index) => ({
        provider: "claude", item: { type: "user_message", ...item }, timestamp: "2026-10-23T00:00:00.000Z", seqStart: index + 1, seqEnd: index + 1, sourceSeqRanges: [], collapsed: [],
      }));
      answer("fetch_agent_timeline_response", {
        agentId: message.agentId, agent: null, direction: "tail", projection: "projected", epoch: "epoch", reset: false, staleCursor: false, gap: false,
        window: { minSeq: 1, maxSeq: entries.length, nextSeq: entries.length + 1 }, startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries, error,
      });
    } else if (message.type === "send_agent_message_request") {
      // Paseo keeps one receipt per agent and message ID: a repeat is not delivered again, and a changed text is a conflict.
      const key = `${message.agentId}:${message.messageId}`;
      const error = !agent ? `Agent not found: ${message.agentId}` : faults.message ?? (delivered.has(key) && delivered.get(key) !== message.text ? "agent_request_key_conflict" : null);
      if (agent && error === null && !delivered.has(key)) {
        delivered.set(key, message.text);
        timelines.get(agent.id)!.push({ text: message.text, messageId: message.messageId, clientMessageId: message.messageId });
        Object.assign(agent, { status: "running", activeTurn: { turnId: `turn-${delivered.size + 1}`, startedAt: null } });
      }
      if (faults.lose) {
        delete faults.lose;
        return connection.close();
      }
      answer("send_agent_message_response", { agentId: message.agentId, accepted: error === null, error });
    } else if (message.type === "creation.subscribe.request") {
      answer("creation.subscribe.response", { snapshot: receipts.get(message.idempotencyKey) ?? null, error: null });
    } else if (message.type === "fetch_agent_history_request") {
      const matching = agents.filter((agent) => Object.entries(message.filter.labels ?? {}).every(([key, value]) => agent.labels[key] === value)
        && (message.filter.includeArchived !== false || !agent.archivedAt));
      answer("fetch_agent_history_response", { entries: matching.map((agent) => ({ agent, project: {} })), pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "fetch_agent_request") {
      const agent = agents.find(({ id }) => id === message.agentId);
      answer("fetch_agent_response", { agent: agent ?? null, project: null, error: agent ? null : `Agent not found: ${message.agentId}` });
    } else if (message.type === "fetch_workspaces_request") {
      answer("fetch_workspaces_response", { entries: workspaces.filter((item) => !item.archivedAt), emptyProjects: [], pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } });
    } else if (message.type === "archive_agent_request") {
      if (faults.archive) return answer("rpc_error", { requestType: message.type, error: `Request failed: ${faults.archive}`, code: "request_failed" });
      if (!agent) return answer("rpc_error", { requestType: message.type, error: `Request failed: Agent not found: ${message.agentId}`, code: "request_failed" });
      agent.archivedAt ??= "2026-10-25T12:00:00.000Z";
      answer("agent_archived", { agentId: agent.id, archivedAt: agent.archivedAt });
    } else if (message.type === "archive_workspace_request") {
      const workspace = workspaces.find((item) => item.id === message.workspaceId);
      if (!workspace) return answer("archive_workspace_response", { workspaceId: message.workspaceId, archivedAt: null, error: `Workspace not found: ${message.workspaceId}` });
      workspace.archivedAt ??= "2026-10-25T12:00:01.000Z";
      for (const item of agents) if (item.workspaceId === workspace.id) item.archivedAt ??= workspace.archivedAt;
      answer("archive_workspace_response", { workspaceId: workspace.id, archivedAt: workspace.archivedAt, error: null });
    } else if (message.type === "agent.create.request") {
      const workspaceId = `wks_${String(workspaces.length + 1).padStart(16, "0")}`;
      const receipt = { kind: "agent", idempotencyKey: message.idempotencyKey, revision: 4, phase: "prompt_started", workspaceId, agentId: message.agentId, error: null };
      receipts.set(message.idempotencyKey, receipt);
      const slug = String(message.worktree.newBranch).replace(/[^a-z0-9]+/g, "-");
      workspaces.push(worktreeWorkspace(workspaceId, slug, message.config.cwd));
      agents.push({ ...agentSnapshot(message.agentId, message.labels), cwd: `/paseo/worktrees/h1/${slug}`, workspaceId });
      timelines.set(message.agentId, [{ text: message.initialPrompt, clientMessageId: message.clientMessageId }]);
      if (create === "close") return connection.close();
      const completed = { ...receipt, revision: 5, phase: "completed" };
      receipts.set(message.idempotencyKey, completed);
      answer("agent.create.response", { agent: null, error: null, creation: completed });
    }
  });
  const sent = (type: string) => daemon.received.filter(({ message }) => (message.message as { type?: string } | undefined)?.type === type)
    .map(({ message }) => message.message as Record<string, unknown>);
  // Ends the agent's turn, as when its run finishes.
  const end = (id: string) => Object.assign(agents.find((agent) => agent.id === id)!, {
    status: "idle", activeTurn: null, updatedAt: new Date(Date.now() - 46 * 60_000).toISOString(),
  });
  // Deletes the agent, as when someone removes it in Paseo.
  const remove = (id: string) => agents.splice(agents.findIndex((agent) => agent.id === id), 1);
  // Places an idle agent that YADA created for the operation key, in its own worktree of the checkout, or in the given workspace.
  const place = (labels: Record<string, string>, checkout: string, changes: Record<string, unknown> = {}) => {
    const key = labels["yada.key"];
    const workspaceId = `wks_${key.slice(0, 16)}`;
    workspaces.push(worktreeWorkspace(workspaceId, `yada-${labels["yada.issue"]}-worker-${key.slice(0, 12)}`, checkout));
    const agent = { ...agentSnapshot(derivedAgentId(key), labels, false), workspaceId, ...changes };
    agents.push(agent);
    return agent;
  };
  return { ...daemon, receipts, agents, workspaces, timelines, faults, sent, end, remove, place };
}

function payload(text: unknown) {
  const marker = "\nTask payload:\n";
  return JSON.parse(String(text).slice(String(text).indexOf(marker) + marker.length));
}

// A dummy Decisions API key. No test uses a real key, and no output or comment may contain this one.
const decisionsKey = "test-decisions-key-0123456789";

type DecisionsAnswer = { status: number; body: unknown; headers?: Record<string, string> };
type Question = { name: string; type: string };
// Every asked question answered sure and favorable. The plan_mode choice answers split.
const favorableAnswers = (body: { questions: Question[] }): DecisionsAnswer => ({
  status: 200, body: { answers: body.questions.map(({ name, type }) => type === "choice" ? {
    name, type, choice: "split",
    probabilities: [{ value: "single", probability: 0.02 }, { value: "split", probability: 0.97 }, { value: "undeclared", probability: 0.01 }],
  } : { name, type: "predicate", probability: name === "spec_needs_mockups" ? 0.02 : 0.98 }) },
});
// The plan that each Architect result in these tests publishes inline, and its artifact with the digest of that text.
const planText = "## Plan\n\nMode: split. Two tasks.";
const plan = { kind: "plan", ref: "self#plan", revision: "1", digest: `sha256:${sha256(planText)}` };
// A local server that plays the Decisions API. respond decides each answer from the request body and can change between passes.
// requests keeps the Authorization header and the body of each request.
async function fakeDecisions(t: TestContext, respond: (body: { model: string; input: string; questions: Question[] }) => DecisionsAnswer = favorableAnswers) {
  const requests: { authorization?: string; body: { model: string; input: string; questions: Question[] } }[] = [];
  const decisions = { url: "", requests, respond };
  const server = createServer(async (request, reply) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    requests.push({ authorization: request.headers.authorization, body });
    const { status, body: answer, headers = {} } = decisions.respond(body);
    reply.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(answer));
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => { server.closeAllConnections(); server.close(); });
  decisions.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/decisions`;
  return decisions;
}

// A judgment's ID under ruleset v2, derived like the Tracker does.
function judgmentId(operationId: string) {
  return `j-${sha256(JSON.stringify(["yada.judgment.v1", operationId, "yada.judgment.v2"])).slice(0, 16)}`;
}

// A key file readable only by its owner, outside the working directory and the checkout.
async function keyFile(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "yada-key-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "decisions.key");
  await writeFile(path, `${decisionsKey}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

// extra adds dispatch settings to the project "one", such as its capacity.
async function dispatchProject(t: TestContext, extra: Record<string, unknown> = {}) {
  const admission = "2026-10-10T12:00:00Z";
  const { directory: checkout, commits } = await gitRepository(t, ["2026-10-01T00:00:00Z", admission, "2026-10-11T00:00:00Z"]);
  const decisionsKeyFile = await keyFile(t);
  const configuration = (dispatch: boolean) => JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } }, owner: "alice",
    ...(dispatch ? { dispatch: {
      checkout, baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile, roles: { Product: { provider: "claude" }, Architect: { provider: "codex", model: "gpt-5" } }, ...extra,
    } } : {}),
  });
  const directory = await fixture(t, { "projects/one/config.json": configuration(true), "projects/plain/config.json": configuration(false) });
  return { directory, checkout, base: commits[1], decisionsKeyFile };
}

// An idle board: issue 2 is in Done and nothing is admitted. The fake Paseo holds the agents that a test places for issue 2.
async function idleBoard(t: TestContext, items = [admitted(2, "Done")]) {
  const { directory, checkout } = await dispatchProject(t);
  const paseo = await paseoDaemon(t);
  const github = await fakeGitHub(t, 200, requestResponses(items));
  const start = (project: string, ...flags: string[]) => launch(directory, ["start", project, ...flags], github.url, { YADA_PASEO_URL: paseo.url }).finished;
  const place = (issue: number, key: string, changes: Record<string, unknown> = {}) =>
    paseo.place({ "yada.project": "example/one", "yada.issue": String(issue), "yada.key": key }, checkout, changes);
  return { directory, checkout, paseo, github, start, place };
}
const idleOutput = `${JSON.stringify({ phase: "Idle", projectName: "one" }, null, 2)}\n`;

test("an Idle --dispatch pass archives a Done issue's agent and then its worktree, prints Idle with the archive, and exits 0; a further pass sends nothing and prints only Idle", async (t) => {
  const { paseo, start, place } = await idleBoard(t);
  const agent = place(2, "2a".repeat(32));
  const pass = await start("one", "--dispatch");
  assert.equal(pass.status, 0, pass.stderr);
  assert.deepEqual(paseo.sent("archive_agent_request").map((message) => message.agentId), [agent.id]);
  assert.deepEqual(paseo.sent("archive_workspace_request").map((message) => message.workspaceId), [agent.workspaceId]);
  assert.deepEqual(JSON.parse(pass.stdout), {
    phase: "Idle", projectName: "one",
    archive: { results: [{ issue: 2, agentId: agent.id, operationId: "2a".repeat(32), workspaceId: agent.workspaceId, result: "archived" }] },
  });

  const again = await start("one", "--dispatch");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, idleOutput);
  assert.equal(paseo.sent("archive_agent_request").length, 1);
  assert.equal(paseo.sent("archive_workspace_request").length, 1);
});

test("an Idle pass archives at most 10 due Done agents in candidate order, and the next pass the other 2", async (t) => {
  const { paseo, start, place } = await idleBoard(t);
  const agents = Array.from({ length: 12 }, (_, index) => place(2, (index + 16).toString(16).repeat(32)));
  const first = await start("one", "--dispatch");
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(paseo.sent("archive_agent_request").map((message) => message.agentId), agents.slice(0, 10).map((agent) => agent.id));
  assert.equal(JSON.parse(first.stdout).archive.results.length, 10);
  const second = await start("one", "--dispatch");
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(paseo.sent("archive_agent_request").map((message) => message.agentId), agents.map((agent) => agent.id));
  assert.deepEqual(paseo.sent("archive_workspace_request").map((message) => message.workspaceId), agents.map((agent) => agent.workspaceId));
  assert.deepEqual(JSON.parse(second.stdout).archive.results.map((result: { agentId: string }) => result.agentId), agents.slice(10).map((agent) => agent.id));
});

test("an Idle pass leaves a running agent, a shared worktree, an agent without YADA's labels, and an issue without a Status alone", async (t) => {
  const unplaced = admitted(3);
  unplaced.projectItems.nodes[0].status = null;
  const { paseo, start, place } = await idleBoard(t, [admitted(2, "Done"), unplaced]);
  const worker = place(2, "2b".repeat(32));
  const running = place(2, "2c".repeat(32), { status: "running", activeTurn: { turnId: "turn-9", startedAt: null } });
  const foreign = { ...agentSnapshot("33333333-4444-4555-8666-777777777777", {}, false), workspaceId: worker.workspaceId };
  const unplacedAgent = place(3, "3a".repeat(32));
  paseo.agents.push(foreign);
  const pass = await start("one", "--dispatch");
  assert.equal(pass.status, 0, pass.stderr);
  assert.deepEqual(paseo.sent("archive_agent_request").map((message) => message.agentId), [worker.id]);
  assert.deepEqual(paseo.sent("archive_workspace_request"), [], "The worker's worktree holds someone else's agent.");
  assert.deepEqual(JSON.parse(pass.stdout).archive.results, [{ issue: 2, agentId: worker.id, operationId: "2b".repeat(32), workspaceId: null, result: "archived" }]);
  for (const agent of [running, foreign, unplacedAgent]) assert.equal(agent.archivedAt ?? null, null);
});

test("an Idle pass without a Done card contacts no Paseo and prints exactly the Idle output", async (t) => {
  const { paseo, start, place } = await idleBoard(t, []);
  place(2, "2a".repeat(32));
  for (const flags of [["--dispatch"], ["--dispatch", "--dry-run"]]) {
    const pass = await start("one", ...flags);
    assert.equal(pass.status, 0, pass.stderr);
    if (flags.length === 1) assert.equal(pass.stdout, idleOutput);
  }
  assert.equal(paseo.connections(), 0);
});

test("an Idle pass whose Paseo cannot be reached or refuses an archive prints Idle with the reason or the failed result and exits 0", async (t) => {
  const { directory, github, paseo, start, place } = await idleBoard(t);
  const agent = place(2, "2a".repeat(32));
  const unreachable = await launch(directory, ["start", "one", "--dispatch"], github.url).finished;
  assert.equal(unreachable.status, 0, unreachable.stderr);
  const output = JSON.parse(unreachable.stdout);
  assert.deepEqual(Object.keys(output), ["phase", "projectName", "archive"]);
  assert.deepEqual(output.archive.results, []);
  assert.match(output.archive.reason, /^Cannot archive retired agents: /);

  paseo.faults.archive = "denied";
  const refused = await start("one", "--dispatch");
  assert.equal(refused.status, 0, refused.stderr);
  const [result] = JSON.parse(refused.stdout).archive.results;
  assert.deepEqual({ ...result, reason: undefined }, { issue: 2, agentId: agent.id, operationId: "2a".repeat(32), workspaceId: agent.workspaceId, result: "failed", reason: undefined });
  assert.match(result.reason, /denied/);
  assert.equal(agent.archivedAt ?? null, null);
});

test("a default run and a project without dispatch settings archive nothing on an idle board with due Done agents", async (t) => {
  const { paseo, start, place } = await idleBoard(t);
  const agent = place(2, "2a".repeat(32));
  const plain = `${JSON.stringify({ phase: "Idle", projectName: "plain" }, null, 2)}\n`;
  for (const [project, flags, output] of [["one", [], idleOutput], ["plain", ["--dispatch"], plain], ["plain", ["--dispatch", "--dry-run"], null]] as const) {
    const pass = await start(project, ...flags);
    assert.equal(pass.status, 0, pass.stderr);
    if (output !== null) assert.equal(pass.stdout, output);
  }
  assert.equal(paseo.connections(), 0);
  assert.equal(agent.archivedAt ?? null, null);
});

test("an Idle dry run plans one archive effect per due archive with its time and sends none, and the next real pass archives exactly those", async (t) => {
  const { paseo, start, place } = await idleBoard(t);
  const product = place(2, "2a".repeat(32));
  const worker = place(2, "2b".repeat(32));
  const dry = await start("one", "--dispatch", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(paseo.sent("archive_agent_request"), []);
  assert.deepEqual(paseo.sent("archive_workspace_request"), []);
  const output = JSON.parse(dry.stdout);
  assert.match(output.times.archive, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  const planned = [
    { kind: "archive", issue: 2, agentId: product.id, operationId: "2a".repeat(32), workspaceId: product.workspaceId },
    { kind: "archive", issue: 2, agentId: worker.id, operationId: "2b".repeat(32), workspaceId: worker.workspaceId },
  ];
  assert.deepEqual(output, { dryRun: true, times: { dispatch: null, judging: null, archive: output.times.archive }, phase: "Idle", projectName: "one", effects: planned });

  const real = await start("one", "--dispatch");
  assert.equal(real.status, 0, real.stderr);
  assert.deepEqual(paseo.sent("archive_agent_request").map((message) => message.agentId), [product.id, worker.id]);
  assert.deepEqual(JSON.parse(real.stdout).archive.results, planned.map(({ kind: _, ...archive }) => ({ ...archive, result: "archived" })));
});

test("an Idle pass after an agent archive whose worktree archive did not happen archives only the worktree", async (t) => {
  const { paseo, start, place } = await idleBoard(t);
  const agent = place(2, "2a".repeat(32), { archivedAt: "2026-10-25T11:00:00.000Z" });
  const pass = await start("one", "--dispatch");
  assert.equal(pass.status, 0, pass.stderr);
  assert.deepEqual(paseo.sent("archive_agent_request"), []);
  assert.deepEqual(paseo.sent("archive_workspace_request").map((message) => message.workspaceId), [agent.workspaceId]);
  assert.deepEqual(JSON.parse(pass.stdout).archive.results, [{ issue: 2, agentId: agent.id, operationId: "2a".repeat(32), workspaceId: agent.workspaceId, result: "archived" }]);
});

// Starts the root operation of issue 1, publishes its result comment, and ends its agent.
// The Decisions API answers every judgment sure and favorable unless the test changes decisions.respond.
async function endedRun(t: TestContext, options: { labels?: string[]; result?: (comments: Record<number, unknown[]>) => void } = {}) {
  const { directory, base, decisionsKeyFile } = await dispatchProject(t);
  const paseo = await paseoDaemon(t);
  const decisions = await fakeDecisions(t);
  const comments: Record<number, unknown[]> = {};
  const item = admitted(1, "Planned", options.labels);
  const faults: Faults = {};
  const github = await fakeGitHub(t, 200, requestResponses([item], comments, faults));
  const dispatch = () => launch(directory, ["start", "one", "--dispatch"], github.url, { YADA_PASEO_URL: paseo.url, YADA_DECISIONS_URL: decisions.url }).finished;
  const first = await dispatch();
  assert.equal(first.status, 0, first.stderr);
  const [{ board, ...started }] = JSON.parse(first.stdout).issues;
  options.result?.(comments);
  paseo.end(started.agentId);
  const dryRun = () => launch(directory, ["start", "one", "--dispatch", "--dry-run"], github.url, { YADA_PASEO_URL: paseo.url, YADA_DECISIONS_URL: decisions.url }).finished;
  return { base, paseo, decisions, decisionsKeyFile, comments, item, faults, github, dispatch, dryRun, started };
}

const namesItem = (choice: string, probability: number): DecisionsAnswer => ({
  status: 200, body: { answers: [{ name: "spec_criteria_testable_item", type: "choice", choice, probabilities: [{ value: choice, probability }] }] },
});

// #14: --dispatch --dry-run reads like a real pass, writes nothing, and prints the positions and the planned effects.
const dryRunArgs = ["start", "one", "--dispatch", "--dry-run"];

// The planned effects without the archives of retired agents. A delivery's earlier agents retire as it goes; the archive scenarios
// check those effects.
function withoutArchives<T extends { kind: string }>(effects: readonly T[]): T[] {
  return effects.filter((effect) => effect.kind !== "archive");
}

// Issue 1's Product agent started in a real pass and ended without its result receipt. The board, the comments, and the faults
// can change between passes. beforeReply runs before the fake GitHub answers each request.
async function endedWithoutReceipt(t: TestContext, beforeReply: (operation: string) => Promise<void> = async () => {}) {
  const { directory, base, decisionsKeyFile } = await dispatchProject(t);
  const paseo = await paseoDaemon(t);
  const decisions = await fakeDecisions(t);
  const comments: Record<number, unknown[]> = {};
  const faults: Faults = {};
  const items = [admitted(1)];
  const github: Awaited<ReturnType<typeof fakeGitHub>> = await fakeGitHub(t, 200, requestResponses(items, comments, faults), () => beforeReply(github.operations.at(-1)!));
  const environment = { YADA_PASEO_URL: paseo.url, YADA_DECISIONS_URL: decisions.url };
  const start = (...flags: string[]) => launch(directory, ["start", "one", ...flags], github.url, environment);
  const [{ board, ...started }] = JSON.parse((await start("--dispatch").finished).stdout).issues;
  assert.deepEqual(board, { from: "Planned", to: "In work", result: "moved" });
  paseo.end(started.agentId);
  return { directory, base, decisionsKeyFile, paseo, decisions, comments, faults, items, github, start, started };
}

test("--dry-run without --dispatch, before it, or twice prints the usage text and reads nothing", async (t) => {
  const directory = await fixture(t, projects);
  const github = await fakeGitHub(t, 200, requestResponses());
  for (const extra of [["--dry-run"], ["--dry-run", "--dispatch"], ["--dispatch", "--dry-run", "--dry-run"]]) {
    const result = await run(directory, ["start", "one", ...extra], github.url);
    assert.equal(result.status, 1, extra.join(" "));
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Usage: node src/cli.ts start <project> [--dispatch [--dry-run]]\n");
  }
  assert.equal(github.requests.length, 0);
  await assert.rejects(readdir(join(directory, ".yada")), "A usage error creates no lock file.");
});

test("a dry run in the working directory of a run that holds the project lock ends in ProjectLockFailed before any read", async (t) => {
  const directory = await fixture(t, projects);
  const github = await heldBoard(t);
  const first = await holdingRun(t, directory, github);
  const result = await run(directory, dryRunArgs, github.url);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    dryRun: true, times: { dispatch: null, judging: null, archive: null }, phase: "Startup", checkpoint: "ProjectLockFailed", projectName: "one",
    reason: 'Cannot lock project "one": Another Tracker run holds the project lock.', effects: [],
  });
  assert.equal(github.requests.length, 1, "The dry run must not reach GitHub.");
  github.release();
  assert.equal((await first.finished).status, 0);
});

// Delivery after an approved single-task plan (#17 T-1). A project that configures delivery, and the same project without it.
const headA = "a1".repeat(20);
const pullUrl = "https://github.com/example/one/pull/5";
const workerKey = sha256(JSON.stringify(["yada.operation.v1", "example/one", 1, "Worker", productOperation(1).scopeRevision]));
const afterKey = (earlier: string, role: string, head: string) => sha256(JSON.stringify(["yada.operation.v1.after", earlier, role, head]));
const prArtifact = (head: string, url = pullUrl) => ({ kind: "pr", ref: url, revision: head, digest: `sha256:${sha256(url)}` });
const reviewUrl = `${pullUrl}#pullrequestreview-77`;
const reviewArtifact = (head: string) => ({ kind: "review", ref: reviewUrl, revision: head, digest: `sha256:${"b".repeat(64)}` });
// A Documenter's impact list inline, and its three Book checks as passed (#17 T-5).
const impactText = "\n\n## Impact\n\n| Path | Disposition | Book section or reason |\n| --- | --- | --- |\n| src/delivery.ts | already current | [The walk](book/12-delivery.md#the-walk) |\n";
const impactArtifact = { kind: "impact", ref: "self#impact", revision: "1", digest: `sha256:${sha256(impactText.slice(2))}` };
const bookChecks = ["book-coverage", "book-code-links", "book-links"].map((name) => ({ name, status: "passed", evidence: "npm run book:check" }));

// A delivery role's result comment for issue 1: its receipt with its outcome, artifacts, and pr_head, and the inline text after it.
function deliveryResult(
  name: string, operationId: string, role: string,
  { outcome = "completed", artifacts = [] as unknown[], prHead = null as string | null, text = "", checks = [] as unknown[] } = {},
) {
  const receipt = {
    version: 1, operation_id: operationId, role, issue: { repository: "example/one", id: "I_1", number: 1 }, scope_revision: productOperation(1).scopeRevision,
    outcome, inspected_commit: null, artifacts, checks, questions: [], pr_head: prHead, summary: "Published.",
  };
  return {
    id: `IC_${name}`, url: `https://github.test/1#${name}`, author: { login: "agent-bot" }, editor: null, createdAt: "2026-10-24T01:00:00Z", lastEditedAt: null,
    body: `<!-- yada-result:v1 -->\n${JSON.stringify(receipt)}${text}`,
  };
}

// A pull request as GitHub returns it, open at head A, from the repository to main, with the Paseo review check green on its head.
function pullRequest(changes: Record<string, unknown> = {}) {
  return {
    id: "PR_5", number: 5, url: pullUrl, state: "OPEN", isDraft: false, baseRefName: "main", headRefName: "yada/1-worker", headRefOid: headA,
    headRepository: { nameWithOwner: "example/one" }, mergeable: "MERGEABLE", mergedBy: null as { login: string } | null, mergeCommit: null as { oid: string } | null,
    reviews: [] as { url: string; state: string; author: { login: string } | null; commit: { oid: string } | null }[],
    contexts: [{ __typename: "CheckRun", name: "Paseo review", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-24T09:00:00Z" }] as unknown[] | null, ...changes,
  };
}

// A commit as the fake GitHub keeps it: its top-level tree entries and the commits of its history, newest first.
type FakeCommit = { entries: { name: string; oid: string; type: string }[]; history: string[] };

// The fake GitHub of requestResponses, which also keeps pull requests, issue states, and commits: it answers the pull request,
// issue state, and head change reads, closes an issue as completed, and merges a pull request at its expected head. lose names
// writes that GitHub makes but whose answer is lost. refuse is GitHub's message for a merge that it refuses. A pull request's
// contexts are the check contexts of its head commit, or none.
type DeliveryFaults = Faults & { lose?: Set<string>; refuse?: string };
function deliveryResponses(
  items: ReturnType<typeof admitted>[], comments: Record<number, unknown[]>, pulls: Record<number, ReturnType<typeof pullRequest>>,
  states: Record<number, { state: string; stateReason: string | null }>, faults: DeliveryFaults = {}, commits: Record<string, FakeCommit> = {},
) {
  const base = requestResponses(items, comments, faults);
  return (variables: Record<string, any>, query = "") => {
    const name = operation(query);
    if (name === "HeadChange") {
      const node = (oid: string, history: boolean) => commits[oid] ? {
        oid, tree: { entries: commits[oid].entries }, ...history ? { history: { nodes: commits[oid].history.map((commit) => ({ oid: commit })) } } : {},
      } : null;
      return { data: { repository: { from: node(variables.from, false), to: node(variables.to, true) } } };
    }
    if (name === "PullRequest") {
      const pr = pulls[variables.number];
      if (!pr) return { data: { repository: { pullRequest: null } } };
      const { contexts, ...node } = pr;
      const statusCheckRollup = contexts ? { contexts: { totalCount: contexts.length, nodes: contexts } } : null;
      return { data: { repository: { pullRequest: {
        ...node, reviews: { totalCount: pr.reviews.length, nodes: pr.reviews }, commits: { nodes: [{ commit: { oid: pr.headRefOid, statusCheckRollup } }] },
      } } } };
    }
    if (name === "MergePullRequest") {
      const pr = Object.values(pulls).find((pull) => pull.id === variables.id)!;
      if (faults.refuse) return { data: { mergePullRequest: null }, errors: [{ message: faults.refuse }] };
      if (pr.state !== "OPEN" || pr.headRefOid !== variables.head) return { data: { mergePullRequest: null }, errors: [{ message: "Head branch was modified. Review and try the merge again." }] };
      Object.assign(pr, { state: "MERGED", mergedBy: { login: "agent-bot" }, mergeCommit: { oid: "d".repeat(40) } });
      if (faults.lose?.has(name)) return {};
      return { data: { mergePullRequest: { pullRequest: { id: pr.id, state: "MERGED" } } } };
    }
    if (name === "IssueState") {
      return { data: { repository: { issue: { id: `I_${variables.number}`, ...states[variables.number] ?? { state: "OPEN", stateReason: null } } } } };
    }
    if (name === "CloseIssueCompleted") {
      states[Number(String(variables.id).replace("I_", ""))] = { state: "CLOSED", stateReason: "COMPLETED" };
      if (faults.lose?.has(name)) return { data: null, errors: [{ message: "The answer was lost." }] };
      return { data: { closeIssue: { issue: { id: variables.id, state: "CLOSED", stateReason: "COMPLETED" } } } };
    }
    const answer = base(variables, query);
    return faults.lose?.has(name) ? { data: null, errors: [{ message: "The answer was lost." }] } : answer;
  };
}

// Every asked question answered sure and favorable, with the plan_mode choice answering single.
const singleAnswers = (body: { questions: Question[] }): DecisionsAnswer => ({
  status: 200, body: { answers: body.questions.map(({ name, type }) => type === "choice" ? {
    name, type, choice: "single",
    probabilities: [{ value: "single", probability: 0.97 }, { value: "split", probability: 0.02 }, { value: "undeclared", probability: 0.01 }],
  } : { name, type: "predicate", probability: 0.98 }) },
});

// A project whose root Architect plan of issue 1 (labelled skip-pm) declares single, was judged, and asked for approval. "one" configures
// delivery, with reviewRounds when it is given and the required checks; "nodelivery" is the same project without it.
async function approvalAsked(t: TestContext, respond = singleAnswers, reviewRounds?: number, requiredChecks: string[] = ["Paseo review"]) {
  const admission = "2026-10-10T12:00:00Z";
  const { directory: checkout, commits } = await gitRepository(t, ["2026-10-01T00:00:00Z", admission, "2026-10-11T00:00:00Z"]);
  const decisionsKeyFile = await keyFile(t);
  const role = { provider: "claude", modeId: "auto" };
  const configuration = (delivery: boolean) => JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } }, owner: "alice",
    dispatch: {
      checkout, baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile,
      roles: { Product: role, Architect: role, ...delivery ? { Worker: role, Reviewer: role, Fixer: role, Documenter: role } : {} },
      ...delivery ? { delivery: { requiredChecks, ...reviewRounds ? { reviewRounds } : {} } } : {},
    },
  });
  const directory = await fixture(t, { "projects/one/config.json": configuration(true), "projects/nodelivery/config.json": configuration(false) });
  const paseo = await paseoDaemon(t);
  const decisions = await fakeDecisions(t, respond);
  const comments: Record<number, unknown[]> = {};
  const pulls: Record<number, ReturnType<typeof pullRequest>> = {};
  const states: Record<number, { state: string; stateReason: string | null }> = {};
  const faults: DeliveryFaults = {};
  const heads: Record<string, FakeCommit> = {};
  const item = admitted(1, "Planned", ["skip-pm"]);
  const github = await fakeGitHub(t, 200, deliveryResponses([item], comments, pulls, states, faults, heads));
  const environment = { YADA_PASEO_URL: paseo.url, YADA_DECISIONS_URL: decisions.url };
  const dispatch = (project = "one") => launch(directory, ["start", project, "--dispatch"], github.url, environment).finished;
  const dryRun = () => launch(directory, ["start", "one", "--dispatch", "--dry-run"], github.url, environment).finished;
  const created = await dispatch();
  assert.equal(created.status, 0, created.stderr);
  const [{ board, ...architect }] = JSON.parse(created.stdout).issues;
  comments[1] = [resultComment(1, "agent-bot", { role: "Architect", artifacts: [plan], text: planText, name: "plan" })];
  paseo.end(architect.agentId);
  const asked = await dispatch();
  assert.equal(asked.status, 3, asked.stderr);
  const approvalId = questionId(architect.operationId, "approval");
  return { directory, base: commits[1], paseo, decisions, comments, pulls, states, faults, commits: heads, item, github, dispatch, dryRun, architect, approvalId, asked };
}

// Approves the plan, starts the Worker, publishes its result with pull request 5 at head A, and ends its agent.
async function workerEnded(t: TestContext, reviewRounds?: number, requiredChecks: string[] = ["Paseo review"]) {
  const context = await approvalAsked(t, singleAnswers, reviewRounds, requiredChecks);
  const { comments, pulls, paseo, dispatch, approvalId } = context;
  comments[1].push(ownerComment("IC_approve", `yada ${approvalId} approve`));
  const worker = await dispatch();
  assert.equal(worker.status, 0, worker.stderr);
  const [{ board, ...started }] = JSON.parse(worker.stdout).issues;
  pulls[5] = pullRequest();
  comments[1].push(deliveryResult("worker", workerKey, "Worker", { artifacts: [prArtifact(headA)], prHead: headA }));
  paseo.end(started.agentId);
  return { ...context, worker: started };
}

const treeOf = (book: string, src: string) => [
  { name: "README.md", oid: "1".repeat(40), type: "blob" }, { name: "book", oid: book, type: "tree" }, { name: "src", oid: src, type: "tree" },
];
// Starts the Reviewer of head A, publishes its approving verdict, and starts the verdict's Documenter.
async function documenterStarted(t: TestContext) {
  const context = await workerEnded(t);
  const { paseo, comments, pulls, dispatch } = context;
  const reviewerKey = afterKey(workerKey, "Reviewer", headA);
  assert.equal((await dispatch()).status, 0);
  const [, , review] = paseo.sent("agent.create.request");
  pulls[5].reviews.push({ url: reviewUrl, state: "COMMENTED", author: { login: "agent-bot" }, commit: { oid: headA } });
  comments[1].push(deliveryResult("review", reviewerKey, "Reviewer", { artifacts: [prArtifact(headA), reviewArtifact(headA)], prHead: headA }));
  paseo.end(review.agentId as string);
  const documenterKey = afterKey(reviewerKey, "Documenter", headA);
  const planned = JSON.parse((await context.dryRun()).stdout);
  assert.deepEqual(withoutArchives(planned.effects).map((effect: any) => [effect.kind, effect.role, effect.operationId, effect.title, effect.branch]), [
    ["creation", "Documenter", documenterKey, "yada #1 Documenter", `yada/1-documenter-${documenterKey.slice(0, 12)}`],
  ]);
  const started = await dispatch();
  assert.equal(started.status, 0, started.stderr);
  const [, , , documenter] = paseo.sent("agent.create.request");
  assert.equal(documenter.idempotencyKey, documenterKey);
  context.commits[headA] = { entries: treeOf("b".repeat(40), "5".repeat(40)), history: [headA] };
  return { ...context, reviewerKey, documenterKey, documenter };
}

// Starts the Reviewer of head A, publishes its approving verdict, starts its Documenter, and publishes the Documenter's result at A:
// head A has its Book check, so the next pass reaches the merge gate.
async function gateReached(t: TestContext, requiredChecks: string[] = ["Paseo review"]) {
  const context = await workerEnded(t, undefined, requiredChecks);
  const { paseo, comments, pulls, dispatch } = context;
  const reviewerKey = afterKey(workerKey, "Reviewer", headA);
  assert.equal((await dispatch()).status, 0);
  const [, , review] = paseo.sent("agent.create.request");
  pulls[5].reviews.push({ url: reviewUrl, state: "COMMENTED", author: { login: "agent-bot" }, commit: { oid: headA } });
  comments[1].push(deliveryResult("review", reviewerKey, "Reviewer", { artifacts: [prArtifact(headA), reviewArtifact(headA)], prHead: headA }));
  paseo.end(review.agentId as string);
  const documenterKey = afterKey(reviewerKey, "Documenter", headA);
  assert.equal((await dispatch()).status, 0);
  const [, , , documenter] = paseo.sent("agent.create.request");
  assert.equal(documenter.idempotencyKey, documenterKey);
  comments[1].push(deliveryResult("documenter", documenterKey, "Documenter", { artifacts: [prArtifact(headA), impactArtifact], prHead: headA, checks: bookChecks, text: impactText }));
  paseo.end(documenter.agentId as string);
  const position = { issue: 1, step: "Documenter", operationId: documenterKey, agentId: documenter.agentId, pullRequest: { number: 5, head: headA } };
  return { ...context, reviewerKey, documenterKey, documenter, position, mergeId: questionId(documenterKey, "merge") };
}

// Split plans delivered as native sub-issues. Issue 1's root Architect plan declares split with tasks A and B, B after A when
// dependent, and the Decisions API finds the split mode. The plan comment's URL names its numeric ID, 901.
const splitPlanText = (dependent: boolean) => `## Plan\n\nMode: split.\n\n\`\`\`json\n${JSON.stringify({
  version: 1, mode: "split", tasks: [
    { task_id: "A", title: "First", scope: "Deliver A.", acceptance_criteria: ["AC-1"], blocked_by: [] },
    { task_id: "B", title: "Second", scope: "Deliver B.", acceptance_criteria: ["AC-2"], blocked_by: dependent ? ["A"] : [] },
  ],
}, null, 2)}\n\`\`\``;

// A repository issue that the fake GitHub keeps besides the board's cards: its text, author, parent, and blockers. Its state is in the
// delivery fake's states.
type FakeIssue = { number: number; title: string; body: string; author: string; parent: number | null; blockedBy: number[] };

// The fake GitHub of deliveryResponses, which also keeps repository issues with native sub-issues and blocked-by relations: the board
// read shows each card's parent, sub-issues, and blockers with their states; it creates issues, links sub-issues, records blockers, adds
// cards without a Status, and lists the issues that a login created. lose names writes that GitHub makes but whose answer is lost.
function subIssueResponses(
  items: ReturnType<typeof admitted>[], comments: Record<number, unknown[]>, pulls: Record<number, ReturnType<typeof pullRequest>>,
  states: Record<number, { state: string; stateReason: string | null }>, faults: DeliveryFaults, repo: Record<number, FakeIssue>,
) {
  const base = deliveryResponses(items, comments, pulls, states, faults);
  const state = (number: number) => states[number] ?? { state: "OPEN", stateReason: null };
  const number = (id: unknown) => Number(String(id).replace("I_", ""));
  const relations = (node: { number: number }) => {
    const children = Object.values(repo).filter((issue) => issue.parent === node.number);
    const blockers = repo[node.number]?.blockedBy ?? [];
    return {
      parent: repo[node.number]?.parent ? { number: repo[node.number].parent } : null,
      subIssues: { totalCount: children.length, nodes: children.map((issue) => ({ id: `I_${issue.number}`, number: issue.number, ...state(issue.number), body: issue.body, author: { login: issue.author } })) },
      blockedBy: { totalCount: blockers.length, nodes: blockers.map((blocker) => ({ number: blocker, ...state(blocker) })) },
    };
  };
  return (variables: Record<string, any>, query = "") => {
    const name = operation(query);
    const answer = (value: unknown) => faults.lose?.has(name) ? { data: null, errors: [{ message: "The answer was lost." }] } : value;
    if (name === "Board") {
      const read = base(variables, query) as ReturnType<typeof board>;
      for (const item of read.data.organization.projectV2.items.nodes) item.content = { ...item.content, ...relations(item.content) };
      return read;
    }
    if (name === "BoardIssue") {
      const read = base(variables, query) as { data: { node: { number: number } } };
      return { data: { node: { ...read.data.node, ...relations(read.data.node) } } };
    }
    if (name === "Card") {
      const read = base(variables, query) as { data: { repository: { issue: { number: number } } } };
      return { data: { repository: { issue: { ...read.data.repository.issue, ...relations(read.data.repository.issue) } } } };
    }
    if (name === "Issue" && repo[variables.number]) {
      const issue = repo[variables.number];
      return { data: { repository: { issue: {
        id: `I_${issue.number}`, title: issue.title, body: issue.body, author: { login: issue.author },
        userContentEdits: { pageInfo: { hasNextPage: false }, nodes: [] }, timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
      } } } };
    }
    if (name === "RepositoryId") return { data: { repository: { id: "R_1" } } };
    if (name === "CreatedIssues") {
      const created = Object.values(repo).filter((issue) => `${issue.author}[bot]` === variables.login);
      return { data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: created.map((issue) => ({
        id: `I_${issue.number}`, number: issue.number, state: state(issue.number).state, body: issue.body, author: { login: issue.author },
        parent: issue.parent === null ? null : { number: issue.parent },
      })) } } } };
    }
    if (name === "CreateIssue") {
      const next = Math.max(1, ...items.map((item) => item.number), ...Object.keys(repo).map(Number)) + 1;
      repo[next] = { number: next, title: variables.title, body: variables.body, author: "agent-bot", parent: null, blockedBy: [] };
      return answer({ data: { createIssue: { issue: { id: `I_${next}`, number: next } } } });
    }
    if (name === "AddSubIssue") {
      repo[number(variables.subIssueId)].parent = number(variables.issueId);
      return answer({ data: { addSubIssue: { issue: { id: variables.issueId }, subIssue: { id: variables.subIssueId } } } });
    }
    if (name === "AddBlockedBy") {
      repo[number(variables.issueId)].blockedBy.push(number(variables.blockingIssueId));
      return answer({ data: { addBlockedBy: { issue: { id: variables.issueId }, blockingIssue: { id: variables.blockingIssueId } } } });
    }
    if (name === "AddProjectItem") {
      const child = number(variables.contentId);
      if (!items.some((item) => item.number === child)) {
        items.push({ ...admitted(child), projectItems: { totalCount: 1, nodes: [{ id: `PVTI_${child}`, project: { id: "board" }, status: null, fieldValues: { nodes: [] } }] }, timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [] } });
      }
      return answer({ data: { addProjectV2ItemById: { item: { id: `PVTI_${child}` } } } });
    }
    return base(variables, query);
  };
}

// A project with delivery and splits at the given capacity, whose split plan of issue 1 was judged and asked for approval.
async function splitAsked(t: TestContext, { dependent = false, capacity = 2, admitters = [] as string[] } = {}) {
  const admission = "2026-10-10T12:00:00Z";
  const { directory: checkout, commits } = await gitRepository(t, ["2026-10-01T00:00:00Z", admission, "2026-10-11T00:00:00Z"]);
  const decisionsKeyFile = await keyFile(t);
  const role = { provider: "claude", modeId: "auto" };
  const directory = await fixture(t, { "projects/one/config.json": JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters, date: "2026-10-31" } }, owner: "alice", admitters,
    dispatch: {
      checkout, baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile, capacity,
      roles: { Product: role, Architect: role, Worker: role, Reviewer: role, Fixer: role, Documenter: role },
      delivery: { requiredChecks: ["Paseo review"], splits: true },
    },
  }) });
  const paseo = await paseoDaemon(t);
  const decisions = await fakeDecisions(t, favorableAnswers);
  const comments: Record<number, unknown[]> = {};
  const pulls: Record<number, ReturnType<typeof pullRequest>> = {};
  const states: Record<number, { state: string; stateReason: string | null }> = {};
  const faults: DeliveryFaults = {};
  const repo: Record<number, FakeIssue> = {};
  const item = admitted(1, "Planned", ["skip-pm"]);
  const items = [item];
  const github = await fakeGitHub(t, 200, subIssueResponses(items, comments, pulls, states, faults, repo));
  const environment = { YADA_PASEO_URL: paseo.url, YADA_DECISIONS_URL: decisions.url };
  const dispatch = () => launch(directory, ["start", "one", "--dispatch"], github.url, environment).finished;
  const dryRun = () => launch(directory, ["start", "one", "--dispatch", "--dry-run"], github.url, environment).finished;
  const created = await dispatch();
  assert.equal(created.status, 0, created.stderr);
  const [{ board, ...architect }] = JSON.parse(created.stdout).issues;
  const text = splitPlanText(dependent);
  const splitPlan = { kind: "plan", ref: "self#plan", revision: "1", digest: `sha256:${sha256(text)}` };
  comments[1] = [resultComment(1, "agent-bot", { role: "Architect", artifacts: [splitPlan], text, name: "issuecomment-901" })];
  paseo.end(architect.agentId);
  const asked = await dispatch();
  assert.equal(asked.status, 3, asked.stderr);
  const approvalId = questionId(architect.operationId, "approval");
  return { directory, base: commits[1], paseo, comments, pulls, states, faults, repo, item, items, github, dispatch, dryRun, architect, approvalId, splitPlan };
}

// Issue #21 of example-org/automation on 2026-10-25, end to end (#21 R-1 to R-5): a specification whose rule R-9 the judgment doubts, and its
// revision. The rubric answers like #21's judgments: spec_criteria_testable yes at testable, every other answer sure and favorable.
const spec21Text = "## Specification\n\n- **R-9. Rule.** The failing test lists every problem.\n- **AC-8 (R-9).** Given a rename, when the tests run, then one test fails.\n";
const spec21 = { ...spec, digest: `sha256:${sha256(spec21Text)}` };
const revised21Text = spec21Text.replace("then one test fails.", "then exactly one test fails and names both problems.");
const revised21 = { ...spec, revision: "2", digest: `sha256:${sha256(revised21Text)}` };
const rubric21 = (testable: number, item: { choice: string; probability: number }) => (body: { questions: Question[] }): DecisionsAnswer => {
  if (body.questions[0].name === "plan_mode") return favorableAnswers(body);
  if (body.questions[0].type === "choice") return namesItem(item.choice, item.probability);
  return { status: 200, body: { answers: body.questions.map(({ name }) => ({
    name, type: "predicate", probability: name === "spec_criteria_testable" ? testable : name === "spec_needs_mockups" ? 0 : 1,
  })) } };
};
const revisionKey21 = (judged: string) => sha256(JSON.stringify(["yada.operation.v1.revision", judged, judgmentId(judged)]));

// Runs #21's first result through its judgment, its follow-up that names R-9, and the automatic revision message to the same agent,
// each with a lost answer, until the agent runs the revision. Then the agent publishes the revision's result and ends.
async function revisedOnce(t: TestContext) {
  const { directory } = await dispatchProject(t);
  const paseo = await paseoDaemon(t);
  const decisions = await fakeDecisions(t, rubric21(0.5, { choice: "R-9", probability: 0.38 }));
  const comments: Record<number, unknown[]> = {};
  const faults: DeliveryFaults = {};
  const github = await fakeGitHub(t, 200, deliveryResponses([admitted(1)], comments, {}, {}, faults));
  const environment = { YADA_PASEO_URL: paseo.url, YADA_DECISIONS_URL: decisions.url };
  const dispatch = () => launch(directory, ["start", "one", "--dispatch"], github.url, environment).finished;
  const dryRun = () => launch(directory, ["start", "one", "--dispatch", "--dry-run"], github.url, environment).finished;
  const first = await dispatch();
  assert.equal(first.status, 0, first.stderr);
  const [{ board, ...started }] = JSON.parse(first.stdout).issues;
  comments[1] = [resultComment(1, "agent-bot", { artifacts: [spec21], text: spec21Text })];
  paseo.end(started.agentId);
  const k1 = started.operationId;
  const j1 = { id: judgmentId(k1), result: "uncertain", url: "https://github.test/1#posted-1" };
  const waits = "The Decisions API judges one result per pass. This result waits for a later pass.";

  // The first pass records the uncertain judgment, and the follow-up waits for the next pass.
  const judged = await dispatch();
  assert.equal(judged.status, 0, judged.stderr);
  assert.deepEqual(JSON.parse(judged.stdout).issues, [{ ...started, checkpoint: "Queued", reason: waits, judgment: { ...j1, recorded: "posted" } }]);
  assert.ok(posts(github)[0].body.includes("\n- spec_criteria_testable: yes, 0.50 (uncertain)\n"), posts(github)[0].body);

  // The follow-up names R-9. Its comment is posted, but GitHub's answer is lost: nothing continues in this pass.
  faults.lose = new Set(["AddComment"]);
  const lost = await dispatch();
  delete faults.lose;
  assert.equal(lost.status, 1, lost.stderr);
  assert.deepEqual(JSON.parse(lost.stdout).issues, [{
    ...started, checkpoint: "Unknown", reason: "The answer was lost.", judgment: { ...j1, recorded: "exists", items: { url: null, recorded: "failed", reason: "The answer was lost." } },
  }]);
  assert.ok(posts(github)[1].body.includes("\n- spec_criteria_testable: R-9, 0.38 (uncertain)\n"), posts(github)[1].body);
  assert.equal(decisions.requests.length, 2);

  // A dry run now plans the automatic revision as one message to the same agent, and no question.
  const k2 = revisionKey21(k1);
  const continued = { issue: 1, step: "Product", operationId: k2, agentId: started.agentId, continued: true };
  const planned = await dryRun();
  assert.equal(planned.status, 0, planned.stderr);
  const plannedOutput = JSON.parse(planned.stdout);
  assert.deepEqual(plannedOutput.issues, [{ issue: 1, step: "Product", checkpoint: "StartPending", operationId: k2, awaits: "message" }]);
  const [effect] = plannedOutput.effects;
  assert.deepEqual(plannedOutput.effects, [{ kind: "message", issue: 1, agentId: started.agentId, messageId: effect.messageId, operationId: k2 }]);

  // The next pass finds the items comment, makes no call, and sends the revision message; Paseo's answer is lost.
  paseo.faults.lose = true;
  const sent = await dispatch();
  assert.equal(sent.status, 1, sent.stderr);
  assert.deepEqual(JSON.parse(sent.stdout).issues, [{ ...continued, checkpoint: "StartUncertain", reason: "Paseo closed the connection." }]);
  assert.equal(decisions.requests.length, 2, "A recorded follow-up is never asked again.");
  assert.equal(paseo.sent("agent.create.request").length, 1, "The revision creates no agent.");
  const [send] = paseo.sent("send_agent_message_request");
  assert.equal(send.agentId, started.agentId);
  assert.equal(send.messageId, effect.messageId);
  const lines = String(send.text).split("\n");
  assert.deepEqual(lines.slice(0, 18), [
    `<!-- yada-revision:v1 {"operation_id":"${k2}","revises":"${k1}"} -->`,
    "YADA revision request for issue example/one#1.",
    "",
    "YADA judged your Product result https://github.test/1#result and asks for one automatic revision, without a question to the owner.",
    "Revise your Product work in this conversation and this worktree. The judgment, its items, and this request are in revision_of.",
    "",
    "The Decisions API judged your specification and could not confirm one predicate. Address only this and keep everything else as it is.",
    "",
    "Predicate: spec_criteria_testable — \"Can every acceptance criterion be checked by observation?\" Answer: yes, at probability 0.50 (uncertain; an answer counts at 0.90 or more). The follow-up named the item it doubts: R-9, at probability 0.38 (uncertain).",
    `Judgment: ${j1.url}`,
    "",
    "For each item that a follow-up named, do exactly one of these:",
    "1. Fix it: change the specification so that the predicate holds for the item.",
    "2. Declare it: if you judge that the item is right as it is, or that the predicate does not apply, add a section \"Known gaps\" that names the predicate and the item, and states in one or two sentences why, with the evidence.",
    "",
    "Publish the revised specification as a new revision of the same artifact, and state in your result which option you chose for each item and why.",
    "",
    `This is a new operation. Publish one new result receipt whose operation_id is ${k2}, as the common role contract requires. Keep your earlier result comment unchanged.`,
  ]);
  const prompt = payload(send.text);
  assert.deepEqual(prompt.revision_of, {
    operation_id: k1, result_url: "https://github.test/1#result", judgment_url: j1.url,
    judgment_items: { url: "https://github.test/1#posted-2", items: [{ question: "spec_criteria_testable", line: "- spec_criteria_testable: yes, 0.50 (uncertain); item R-9, 0.38 (uncertain)", item: "R-9, 0.38 (uncertain)" }] },
    request: lines.slice(6, 16).join("\n"),
  });
  assert.equal(prompt.retry_of, undefined);
  assert.equal(prompt.human_decisions, undefined);
  assert.equal(posts(github).length, 2, "No question is posted.");
  assert.deepEqual(moves(github), [{ itemId: "PVTI_1", to: "In work" }], "The card stays In work.");

  // Later passes find the message in the agent's timeline: the revision runs, In work, and nothing is sent or written again.
  for (const pass of [1, 2]) {
    const before = writes(github);
    const running = await dispatch();
    assert.equal(running.status, 0, running.stderr);
    assert.deepEqual(JSON.parse(running.stdout).issues, [{ ...continued, checkpoint: "Running" }], `pass ${pass}`);
    assert.equal(writes(github), before, "A pass over the same facts writes nothing.");
  }
  assert.equal(paseo.sent("send_agent_message_request").length, 1);

  // The agent publishes the revision's result and ends.
  const result = resultComment(1, "agent-bot", { artifacts: [revised21], text: revised21Text, name: "revision", createdAt: "2026-10-24T01:00:00Z" });
  comments[1].push({ ...result, body: result.body.replace(k1, k2) });
  paseo.end(started.agentId);
  return { paseo, decisions, comments, github, dispatch, dryRun, started, k1, k2, j1, continued, waits };
}

// Runs dispatch passes until the parent is Children, at most four.
async function untilChildren(dispatch: () => Promise<{ status: unknown; stdout: string; stderr: string }>) {
  for (let pass = 0; pass < 4; pass++) {
    const result = await dispatch();
    assert.notEqual(result.status, 1, result.stderr);
    if (JSON.parse(result.stdout).issues.find((issue: { issue: number }) => issue.issue === 1).checkpoint === "Children") return result;
  }
  assert.fail("The parent never reached Children.");
}

// Skip labels (owner's request of 2026-10-25): issue 1, admitted by alice with the given labels, in the project "one" with delivery and
// the same project "nodelivery" without it.
async function labelled(t: TestContext, labels: string[]) {
  const admission = "2026-10-10T12:00:00Z";
  const { directory: checkout, commits } = await gitRepository(t, ["2026-10-01T00:00:00Z", admission, "2026-10-11T00:00:00Z"]);
  const decisionsKeyFile = await keyFile(t);
  const role = { provider: "claude", modeId: "auto" };
  const configuration = (delivery: boolean) => JSON.stringify({
    github: { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } }, owner: "alice",
    dispatch: {
      checkout, baseBranch: "main", agentLogin: "agent-bot", decisionsKeyFile,
      roles: { Product: role, Architect: role, ...delivery ? { Worker: role, Reviewer: role, Fixer: role, Documenter: role } : {} },
      ...delivery ? { delivery: { requiredChecks: ["Paseo review"] } } : {},
    },
  });
  const directory = await fixture(t, { "projects/one/config.json": configuration(true), "projects/nodelivery/config.json": configuration(false) });
  const paseo = await paseoDaemon(t);
  const decisions = await fakeDecisions(t);
  const comments: Record<number, unknown[]> = {};
  const pulls: Record<number, ReturnType<typeof pullRequest>> = {};
  const states: Record<number, { state: string; stateReason: string | null }> = {};
  const item = admitted(1, "Planned", labels);
  const github = await fakeGitHub(t, 200, deliveryResponses([item], comments, pulls, states));
  const environment = { YADA_PASEO_URL: paseo.url, YADA_DECISIONS_URL: decisions.url };
  const dispatch = (project = "one") => launch(directory, ["start", project, "--dispatch"], github.url, environment).finished;
  const dryRun = () => launch(directory, ["start", "one", "--dispatch", "--dry-run"], github.url, environment).finished;
  return { directory, base: commits[1], paseo, decisions, comments, pulls, states, item, github, dispatch, dryRun };
}

// Hub mode (Book chapter 21): a project named widget, so the pass renders Widget's role prompts, with dispatch.hub and GitHub Apps, and the
// owner's approval rule of its flow (Book chapter 22). The agent login is the author app's.
const hubRoles = Object.fromEntries(["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"].map((role) => [role, { provider: "claude", modeId: "bypassPermissions" }]));
const hubConfiguration = JSON.stringify({
  github: { repository: "example/one", project: 7, boardWriters: { owner: "alice", admitters: [], date: "2026-10-31" } }, owner: "alice",
  dispatch: {
    checkout: "/srv/one", baseBranch: "main", agentLogin: "example-author", decisionsKeyFile: "/srv/keys/decisions.key", roles: hubRoles,
    githubApps: {
      author: { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 },
      reviewer: { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 },
    },
    hub: true, approvalRule: { words: "YADA may approve a spec or a plan for me when the Decisions API approves every answer.", at: "2026-10-20T09:00:00Z" },
    delivery: { requiredChecks: ["Paseo review"] },
  },
});

// A hub project's checkout: a clone whose fetched origin/main is the base of each prepared worktree, an empty Paseo worktrees root,
// and the hub configuration with that checkout.
async function hubCheckout(t: TestContext) {
  const { checkout: directory, first } = await clonedRepository(t);
  const worktrees = await mkdtemp(join(tmpdir(), "yada-worktrees-"));
  t.after(() => rm(worktrees, { recursive: true, force: true }));
  const configuration = hubConfiguration.replace('"checkout":"/srv/one"', `"checkout":${JSON.stringify(directory)}`);
  assert.notEqual(configuration, hubConfiguration);
  return { base: first, configuration, environment: { YADA_PASEO_WORKTREES: worktrees } };
}

// A daemon for role agents: it keeps creation receipts, and places each created agent, running, in the workspace that it names, in a
// new Paseo-owned worktree of its branch, or without either in a new local_checkout workspace record of its cwd. A workspace creation
// adds a real git worktree of its checkout, and a title sets the workspace's title. An archive archives the agent, and a workspace
// archive the record and every agent in it.
async function hubDaemon(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "yada-paseo-worktrees-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const receipts = new Map<string, unknown>();
  const agents: Record<string, any>[] = [];
  const workspaces: Record<string, any>[] = [];
  const daemon = await fakePaseo(t, (envelope, connection) => {
    const message = envelope.message as Record<string, any>;
    const answer = (type: string, payload: object) => connection.send(session({ type, payload: { requestId: message.requestId, ...payload } }));
    const pageInfo = { nextCursor: null, prevCursor: null, hasMore: false };
    if (message.type === "creation.subscribe.request") {
      answer("creation.subscribe.response", { snapshot: receipts.get(message.idempotencyKey) ?? null, error: null });
    } else if (message.type === "fetch_agent_history_request") {
      const matching = agents.filter((agent) => Object.entries(message.filter.labels ?? {}).every(([key, value]) => agent.labels[key] === value)
        && (message.filter.includeArchived !== false || !agent.archivedAt));
      answer("fetch_agent_history_response", { entries: matching.map((agent) => ({ agent, project: {} })), pageInfo });
    } else if (message.type === "fetch_workspaces_request") {
      answer("fetch_workspaces_response", { entries: workspaces.filter((item) => !item.archivedAt), emptyProjects: [], pageInfo });
    } else if (message.type === "workspace.create.request") {
      const { source, workspaceId } = message;
      const directory = join(root, source.worktreeSlug);
      execFileSync("git", ["-C", source.cwd, "worktree", "add", "-q", "-b", source.branchName, directory, source.refName], { stdio: "ignore" });
      const workspace = {
        id: workspaceId, workspaceKind: "worktree", workspaceDirectory: directory, worktreeSlug: source.worktreeSlug, title: null,
        project: { checkout: { cwd: directory, isGit: true, worktreeRoot: directory, isPaseoOwnedWorktree: true, mainRepoRoot: source.cwd } },
      };
      workspaces.push(workspace);
      answer("workspace.create.response", { workspace, error: null, setupTerminalId: null });
    } else if (message.type === "workspace.title.set.request") {
      const workspace = workspaces.find((item) => item.id === message.workspaceId);
      if (workspace) workspace.title = message.title;
      answer("workspace.title.set.response", { workspaceId: message.workspaceId, accepted: !!workspace, title: message.title, error: workspace ? null : "Workspace not found" });
    } else if (message.type === "agent.create.request" && message.workspaceId !== undefined) {
      agents.push({ ...agentSnapshot(message.agentId, message.labels), createdAt: new Date().toISOString(), workspaceId: message.workspaceId, archivedAt: null });
      const receipt = { kind: "agent", idempotencyKey: message.idempotencyKey, revision: 5, phase: "completed", workspaceId: message.workspaceId, agentId: message.agentId, error: null };
      receipts.set(message.idempotencyKey, receipt);
      answer("agent.create.response", { agent: null, error: null, creation: receipt });
    } else if (message.type === "agent.create.request") {
      const workspaceId = `wks_${String(workspaces.length + 1).padStart(16, "0")}`;
      const slug = message.worktree?.newBranch.replaceAll("/", "-");
      const directory = slug === undefined ? message.config.cwd : `/paseo/worktrees/h1/${slug}`;
      workspaces.push({
        id: workspaceId, workspaceKind: slug === undefined ? "local_checkout" : "worktree", workspaceDirectory: directory, worktreeSlug: slug ?? null,
        project: { checkout: {
          cwd: directory, isGit: true, worktreeRoot: directory, isPaseoOwnedWorktree: slug !== undefined, mainRepoRoot: slug === undefined ? null : message.config.cwd,
        } },
      });
      agents.push({ ...agentSnapshot(message.agentId, message.labels), createdAt: new Date().toISOString(), workspaceId, archivedAt: null });
      const receipt = { kind: "agent", idempotencyKey: message.idempotencyKey, revision: 5, phase: "completed", workspaceId, agentId: message.agentId, error: null };
      receipts.set(message.idempotencyKey, receipt);
      answer("agent.create.response", { agent: null, error: null, creation: receipt });
    } else if (message.type === "archive_agent_request") {
      const agent = agents.find(({ id }) => id === message.agentId)!;
      agent.archivedAt ??= new Date().toISOString();
      answer("agent_archived", { agentId: agent.id, archivedAt: agent.archivedAt });
    } else if (message.type === "archive_workspace_request") {
      const workspace = workspaces.find((item) => item.id === message.workspaceId)!;
      workspace.archivedAt ??= new Date().toISOString();
      for (const agent of agents) if (agent.workspaceId === workspace.id) agent.archivedAt ??= workspace.archivedAt;
      answer("archive_workspace_response", { workspaceId: workspace.id, archivedAt: workspace.archivedAt, error: null });
    }
  });
  const sent = (type: string) => daemon.received.filter(({ message }) => (message.message as { type?: string } | undefined)?.type === type)
    .map(({ message }) => message.message as Record<string, unknown>);
  return { ...daemon, agents, workspaces, sent };
}

test("a hub-mode pass starts one role agent per role event in its issue's workspace without preparing requests, finds it again, and archives it alone once it is idle past its idleTimeout", async (t) => {
  const { base, configuration, environment } = await hubCheckout(t);
  const directory = await fixture(t, { "projects/example/config.json": configuration });
  const paseo = await hubDaemon(t);
  // The issue has its admission record, so the flow writes none.
  const record = admissionComments({ at: "2026-10-10T12:00:00Z", labels: [], title: "Title", text: "Exact issue body" }).at(-1)!.body;
  const roleFacts = { data: { repository: { issue: {
    number: 1, url: "https://github.test/issues/1", title: "One", body: "Body of one", author: { __typename: "User", login: "alice" },
    comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
      id: "IC_record", url: "https://github.test/issues/1#IC_record", body: record, createdAt: "2026-10-10T12:01:00Z", lastEditedAt: null,
      includesCreatedEdit: false, author: { __typename: "Bot", login: "example-author" }, editor: null, createdEdit: { nodes: [] },
    }, {
      id: "IC_work", url: "https://github.test/issues/1#IC_work", body: "@worker ST-1", createdAt: "2026-10-11T00:00:00Z", lastEditedAt: null,
      includesCreatedEdit: false, author: { __typename: "User", login: "alice" }, editor: null, createdEdit: { nodes: [] },
    }] },
    references: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  } } } };
  const responses = requestResponses([admitted()]);
  const noLabels = { data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } };
  const github = await fakeGitHub(t, 200, (variables: Record<string, unknown>, query: string) =>
    operation(query) === "RoleFacts" ? roleFacts : operation(query) === "LabelEvents" ? noLabels : responses(variables, query));
  const start = (...flags: string[]) => launch(directory, ["start", "example", "--dispatch", ...flags], github.url, { YADA_PASEO_URL: paseo.url, ...environment }).finished;
  const key = sha256(JSON.stringify(["yada.role.v1", "example/one", "Worker", "IC_work"]));
  const event = (start: string) => ({ role: "Worker", eventId: "IC_work", url: "https://github.test/issues/1#IC_work", operationId: key, agentId: derivedAgentId(key), start });
  // The owner's @worker follows no plan: the flow writes nothing.
  const flow = { write: null, reason: "The Worker command https://github.test/issues/1#IC_work follows no plan of an Architect run." };
  const workspaceId = `wks_${sha256(JSON.stringify(["yada.workspace.v1", "example/one", 1])).slice(0, 16)}`;

  const dry = await start("--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  const report = JSON.parse(dry.stdout);
  assert.deepEqual({ ...report, times: null }, {
    dryRun: true, times: null, phase: "Ready", projectName: "example", issues: [{ issue: 1, checkpoint: "Hub", events: [event("planned")], flow }],
    // The dry run only plans the move, so the card keeps the column that the board read saw (Book chapter 8, "The cards of a pass").
    cards: [{ issue: 1, column: "Planned" }],
    effects: [
      { kind: "role-creation", issue: 1, role: "Worker", operationId: key, agentId: derivedAgentId(key), title: "EXAMPLE #1 Worker", eventId: "IC_work", workspaceId },
      // The Worker's run waits for its start: the card goes to In work.
      { kind: "move", issue: 1, itemId: "PVTI_1", from: "Planned", to: "In work" },
    ],
  });
  assert.equal(report.times.dispatch, report.times.archive);
  assert.equal(paseo.sent("agent.create.request").length, 0);
  // A dry run uses no read cache: it probes no change key.
  assert.ok(!github.operations.includes("ChangeKeys"));

  const first = await start();
  assert.equal(first.status, 0, first.stderr);
  const moved = { from: "Planned", to: "In work", result: "moved" };
  assert.deepEqual(JSON.parse(first.stdout), {
    phase: "Ready", projectName: "example", issues: [{ issue: 1, checkpoint: "Hub", events: [event("created")], flow, board: moved }],
    // The move happened, so the card is in its target column (Book chapter 8, "The cards of a pass").
    cards: [{ issue: 1, column: "In work" }],
  });
  const [creation] = paseo.sent("agent.create.request");
  assert.deepEqual([creation.idempotencyKey, creation.labels, creation.worktree, creation.workspaceId], [key, {
    "yada.project": "example/one", "yada.issue": "1", "yada.key": key, "yada.role": "Worker",
  }, undefined, workspaceId]);
  assert.match(String(creation.initialPrompt), new RegExp(`\nWorktree: /.+/yada-workspace-1\nBase commit: ${base}\n\nContext from YADA: the GitHub facts that this run needs, one JSON object per line\\. `));
  assert.deepEqual(paseo.sent("workspace.title.set.request").map((message) => message.title), ["EXAMPLE #1 · One"]);
  // Hub mode prepares no request: it reads no issue history, and the owner's @worker names no brief, so the start reads nothing more.
  // The flow takes the issue's comments from the role facts' read and its label events from the board read, writes no comment, and moves
  // the card to In work after a fresh card read. The send pass probes the change keys of the read cache first. The fake gives no key, so
  // each pass reads the role facts, after the branch list.
  assert.deepEqual([...new Set(github.operations)].sort(), ["Board", "BoardItems", "BranchPullRequests", "Card", "ChangeKeys", "MoveCard", "RoleFacts"]);

  const second = await start();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout).issues, [{ issue: 1, checkpoint: "Hub", events: [event("exists")], flow }]);
  assert.equal(paseo.sent("agent.create.request").length, 1);
  assert.equal(paseo.sent("archive_agent_request").length, 0, "A running agent is not archived.");

  // The agent ended its turn 46 minutes ago: past the default idleTimeout of five minutes and the idle grace of 45 minutes.
  Object.assign(paseo.agents[0], { status: "idle", activeTurn: null, updatedAt: new Date(Date.now() - 46 * 60_000).toISOString() });
  const third = await start();
  assert.equal(third.status, 0, third.stderr);
  assert.deepEqual(JSON.parse(third.stdout), {
    phase: "Ready", projectName: "example", issues: [{ issue: 1, checkpoint: "Hub", events: [event("exists")], flow }], cards: [{ issue: 1, column: "In work" }],
    archive: { results: [{ issue: 1, agentId: derivedAgentId(key), operationId: key, workspaceId: null, result: "archived" }] },
  });
  // The issue is open, so its workspace stays for its later agents.
  assert.deepEqual(paseo.sent("archive_workspace_request"), []);
  const fourth = await start();
  assert.deepEqual(JSON.parse(fourth.stdout), {
    phase: "Ready", projectName: "example", issues: [{ issue: 1, checkpoint: "Hub", events: [event("exists")], flow }], cards: [{ issue: 1, column: "In work" }],
  });
  assert.equal(paseo.sent("archive_agent_request").length, 1);
  assert.equal(paseo.sent("agent.create.request").length, 1);
});

test("a hub-mode pass routes an admitted issue without a command to @pm: the dry run plans its admission record, a pass posts the record, the next pass posts @pm, and the pass after it starts its agent", async (t) => {
  const { configuration, environment } = await hubCheckout(t);
  const directory = await fixture(t, { "projects/example/config.json": configuration });
  const paseo = await hubDaemon(t);
  // A GitHub that keeps the issue's comments: a post adds a comment by the author app, which GraphQL shows without [bot].
  const stored: { id: string; url: string; body: string; createdAt: string }[] = [];
  const responses = requestResponses([admitted()]);
  const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const github = await fakeGitHub(t, 200, (variables: Record<string, any>, query: string) => {
    const name = operation(query);
    const bot = { __typename: "Bot", login: "example-author" };
    if (name === "RoleFacts") {
      return { data: { repository: { issue: {
        number: 1, url: "https://github.test/issues/1", title: "Title", body: "Exact issue body", author: { __typename: "User", login: "alice" },
        comments: page(stored.map((comment) => ({ ...comment, lastEditedAt: null, includesCreatedEdit: false, author: bot, editor: null, createdEdit: { nodes: [] } }))),
        references: page([]),
      } } } };
    }
    if (name === "Comments") return { data: { repository: { issue: { comments: page(stored.map((comment) => ({ ...comment, lastEditedAt: null, author: { login: "example-author" }, editor: null }))) } } } };
    if (name === "LabelEvents") return { data: { repository: { issue: { timelineItems: page([]) } } } };
    if (name === "Viewer") return { data: { viewer: { login: "example-author[bot]" } } };
    if (name === "AddComment") {
      const id = `IC_${stored.length + 1}`;
      stored.push({ id, url: `https://github.test/issues/1#${id}`, body: variables.body, createdAt: new Date().toISOString() });
      return { data: { addComment: { commentEdge: { node: { id, url: stored.at(-1)!.url } } } } };
    }
    return responses(variables, query);
  });
  const start = (...flags: string[]) => launch(directory, ["start", "example", "--dispatch", ...flags], github.url, { YADA_PASEO_URL: paseo.url, ...environment }).finished;
  const waits = { issue: 1, checkpoint: "Held", reason: "Issue #1 waits for its admission record." };

  // The issue has no admission record: the hub starts nothing, and the dry run plans its head at the pass time, and no command.
  const dry = await start("--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  const planned = JSON.parse(dry.stdout);
  assert.match(planned.effects[0].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual({ ...planned, times: null }, {
    dryRun: true, times: null, phase: "Ready", projectName: "example",
    issues: [{ ...waits, flow: { write: "admission", id: "head", result: "planned", url: null } }],
    cards: [{ issue: 1, column: "Planned" }],
    effects: [{ kind: "admission", issue: 1, id: "head", at: planned.effects[0].at }],
  });
  assert.equal(stored.length, 0);

  // The first pass posts the record at its pass time, from the issue's current labels and text. The next pass posts @pm, keyed by
  // that time.
  const recorded = await start();
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(JSON.parse(recorded.stdout).issues, [{
    ...waits, flow: { write: "admission", id: "head", result: "posted", url: "https://github.test/issues/1#IC_1" },
  }]);
  const at = JSON.parse(stored[0].body.split("\n")[0].slice("<!-- yada-admission:v1 ".length, -" -->".length)).at as string;
  assert.ok(Date.parse(at) > Date.parse(planned.effects[0].at));
  assert.equal(stored[0].body, admissionComments({ at, labels: [], title: "Title", text: "Exact issue body" }).at(-1)!.body);
  const key = `pm@admission-${at}`;

  const first = await start();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), {
    phase: "Ready", projectName: "example",
    issues: [{
      issue: 1, checkpoint: "Hub", events: [], flow: { write: "command", id: key, result: "posted", url: "https://github.test/issues/1#IC_2" },
      board: { from: "Planned", to: "In work", result: "moved" },
    }],
    cards: [{ issue: 1, column: "In work" }],
  });
  // Its brief names the issue text at the admission in one line, without the text.
  assert.equal(stored[1].body, [
    "@pm", "🤖 **YADA**", "", `Brief: the text of issue #1 at its admission of ${at}.`, "",
    `<!-- yada-command:v1 {"key":"${key}"} -->`,
  ].join("\n"));

  // The command is a role event: the hub starts the Product agent, and the flow waits for its run.
  const second = await start();
  assert.equal(second.status, 0, second.stderr);
  const productKey = sha256(JSON.stringify(["yada.role.v1", "example/one", "Product", "IC_2"]));
  assert.deepEqual(JSON.parse(second.stdout).issues, [{
    issue: 1, checkpoint: "Hub",
    events: [{ role: "Product", eventId: "IC_2", url: "https://github.test/issues/1#IC_2", operationId: productKey, agentId: derivedAgentId(productKey), start: "created" }],
    flow: { write: null, reason: "The Product run of https://github.test/issues/1#IC_2 runs." },
  }]);
  assert.equal(stored.length, 2);
  assert.deepEqual(paseo.sent("agent.create.request").map((creation) => creation.idempotencyKey), [productKey]);
  // Its first message holds the admitted issue text once, in the context's brief, and no thread copy: the event context's body is null.
  const prompt = String(paseo.sent("agent.create.request")[0].initialPrompt);
  assert.equal(prompt.split("Exact issue body").length - 1, 1);
  assert.ok(prompt.includes(`{"type":"brief","line":"Brief: the text of issue #1 at its admission of ${at}.","text":"Title\\n\\nExact issue body"}`));
  assert.ok(prompt.includes('"body":null'));
  assert.ok(!prompt.includes("thread snapshot"));
});

test("an Idle hub-mode pass also archives a role agent past its run limits, and its workspace record", async (t) => {
  const directory = await fixture(t, { "projects/example/config.json": hubConfiguration });
  const paseo = await hubDaemon(t);
  const github = await fakeGitHub(t, 200, requestResponses([]));
  const key = sha256(JSON.stringify(["yada.role.v1", "example/one", "Reviewer", "PR_7"]));
  paseo.workspaces.push({
    id: "wks_reviewer", workspaceKind: "local_checkout", workspaceDirectory: "/srv/one", worktreeSlug: null,
    project: { checkout: { cwd: "/srv/one", isGit: true, worktreeRoot: "/srv/one", isPaseoOwnedWorktree: false, mainRepoRoot: null } },
  });
  // Created two hours ago and still running: past the default maxRuntime of one hour.
  paseo.agents.push({
    ...agentSnapshot(derivedAgentId(key), { "yada.project": "example/one", "yada.issue": "3", "yada.key": key, "yada.role": "Reviewer" }),
    createdAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), workspaceId: "wks_reviewer", archivedAt: null,
  });
  const pass = await launch(directory, ["start", "example", "--dispatch"], github.url, { YADA_PASEO_URL: paseo.url }).finished;
  assert.equal(pass.status, 0, pass.stderr);
  assert.deepEqual(JSON.parse(pass.stdout), {
    phase: "Idle", projectName: "example",
    archive: { results: [{ issue: 3, agentId: derivedAgentId(key), operationId: key, workspaceId: "wks_reviewer", result: "archived" }] },
  });
  assert.deepEqual(paseo.sent("archive_agent_request").map((message) => message.agentId), [derivedAgentId(key)]);
  assert.deepEqual(paseo.sent("archive_workspace_request").map((message) => message.workspaceId), ["wks_reviewer"]);
});

// A closed issue's card in Done (Book chapter 8, "The archive of a done card").
function closedDone(number: number) {
  return { ...admitted(number, "Done"), state: "CLOSED", stateReason: "COMPLETED", closedAt: "2026-10-30T12:00:00Z" };
}

test("an Idle hub-mode pass archives the last agent and workspace of a closed issue and then its card; a card whose issue has an agent stays; a restart after a lost answer writes nothing again", async (t) => {
  const directory = await fixture(t, { "projects/example/config.json": hubConfiguration });
  const paseo = await hubDaemon(t);
  const faults: Faults = {};
  const github = await fakeGitHub(t, 200, requestResponses([closedDone(2), closedDone(3)], {}, faults));
  const workerKey = sha256(JSON.stringify(["yada.role.v1", "example/one", "Worker", "IC_2"]));
  const workspaceId = issueWorkspaceId("example/one", 2);
  paseo.workspaces.push({
    id: workspaceId, workspaceKind: "worktree", workspaceDirectory: "/paseo/worktrees/h1/yada-workspace-2", worktreeSlug: "yada-workspace-2",
    project: { checkout: { cwd: "/paseo/worktrees/h1/yada-workspace-2", isGit: true, worktreeRoot: "/paseo/worktrees/h1/yada-workspace-2", isPaseoOwnedWorktree: true, mainRepoRoot: "/srv/one" } },
  });
  paseo.agents.push({
    ...agentSnapshot(derivedAgentId(workerKey), { "yada.project": "example/one", "yada.issue": "2", "yada.key": workerKey, "yada.role": "Worker" }, false),
    workspaceId, archivedAt: null,
  });
  // Issue 3's Reviewer still runs: its card stays in Done.
  const reviewerKey = sha256(JSON.stringify(["yada.role.v1", "example/one", "Reviewer", "PR_3"]));
  paseo.agents.push({
    ...agentSnapshot(derivedAgentId(reviewerKey), { "yada.project": "example/one", "yada.issue": "3", "yada.key": reviewerKey, "yada.role": "Reviewer" }),
    createdAt: new Date().toISOString(), archivedAt: null,
  });
  const start = () => launch(directory, ["start", "example", "--dispatch"], github.url, { YADA_PASEO_URL: paseo.url }).finished;
  const archives = () => github.operations.filter((name) => name === "ArchiveCard").length;

  const pass = await start();
  assert.equal(pass.status, 0, pass.stderr);
  const printed = JSON.parse(pass.stdout);
  assert.deepEqual(printed.archive.results.map((result: { issue: number; result: string }) => [result.issue, result.result]), [[2, "archived"]]);
  assert.deepEqual(paseo.sent("archive_workspace_request").map((message) => message.workspaceId), [workspaceId]);
  assert.deepEqual(printed.cardArchive, { results: [{ issue: 2, itemId: "PVTI_2", result: "archived" }] });
  assert.equal(archives(), 1);
  assert.equal(github.operations.includes("DeleteCard"), false);

  // The next pass has no card of issue 2 on the board, and issue 3's card still waits.
  const again = await start();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).cardArchive, undefined);
  assert.equal(archives(), 1);

  // The Reviewer of issue 3 is archived. GitHub archives the card, and its answer is lost: the pass fails, and the restart writes nothing.
  paseo.agents.find((agent) => agent.id === derivedAgentId(reviewerKey))!.archivedAt = new Date().toISOString();
  faults.archive = "lost";
  const lost = await start();
  assert.equal(lost.status, 1, lost.stderr);
  assert.deepEqual(JSON.parse(lost.stdout).cardArchive, { results: [{ issue: 3, itemId: "PVTI_3", result: "failed", reason: "The connection was reset." }] });
  const restart = await start();
  assert.equal(restart.status, 0, restart.stderr);
  assert.equal(restart.stdout, `${JSON.stringify({ phase: "Idle", projectName: "example" }, null, 2)}\n`);
  assert.equal(archives(), 2);
});

// A held issue (Book chapter 21, "The pass"): a top-level card in Planned with an open blocker costs no GitHub read after the board read.
test("a hub-mode pass reads nothing after the board read and its deep cards for a held issue, prints it Held with its reason, and exits with status 0", async (t) => {
  const { configuration, environment } = await hubCheckout(t);
  const directory = await fixture(t, { "projects/example/config.json": configuration });
  const paseo = await hubDaemon(t);
  const card = { ...admitted(), blockedBy: { totalCount: 2, nodes: [{ number: 7, state: "OPEN", stateReason: null }, { number: 3, state: "CLOSED", stateReason: "COMPLETED" }] } };
  const github = await fakeGitHub(t, 200, requestResponses([card as ReturnType<typeof admitted>]));
  const reason = "It waits for #7.";
  for (const flags of [["--dry-run"], []]) {
    const before = github.operations.length;
    const pass = await launch(directory, ["start", "example", "--dispatch", ...flags], github.url, { YADA_PASEO_URL: paseo.url, ...environment }).finished;
    assert.equal(pass.status, 0, pass.stderr);
    const printed = JSON.parse(pass.stdout);
    assert.deepEqual(printed.issues, [{ issue: 1, checkpoint: "Held", reason, flow: { write: null, reason } }]);
    if (flags.length > 0) assert.deepEqual(printed.effects, []);
    assert.deepEqual([...new Set(github.operations.slice(before))].sort(), ["Board", "BoardItems"]);
  }
  assert.deepEqual(paseo.sent("agent.create.request"), []);
});

test("each --dispatch pass, also a dry run and a failed pass, writes its query costs and one GraphQL cost line to stderr, and a default run none", async (t) => {
  const { directory } = await dispatchProject(t);
  const rateLimit = { cost: 3, limit: 5000, remaining: 4321, resetAt: "2026-10-30T15:00:00Z" };
  const idle = { ...board([]), data: { ...board([]).data, rateLimit } };
  const github = await fakeGitHub(t, 200, idle);
  const line = "yada-github: Query costs: Board 3 in 1.\nyada-github: GraphQL cost 3 in 1 queries and 0 writes, 0 REST requests. Remaining 4321 of 5000 until 2026-10-30T15:00:00Z.\n";
  for (const flags of [["--dispatch"], ["--dispatch", "--dry-run"]]) {
    const pass = await launch(directory, ["start", "one", ...flags], github.url).finished;
    assert.equal(pass.status, 0, pass.stderr);
    assert.equal(pass.stderr, line, flags.join(" "));
  }
  const plain = await launch(directory, ["start", "one"], github.url).finished;
  assert.equal(plain.stderr, "");

  const failing = await fakeGitHub(t, 401, { message: "Bad credentials" });
  const failed = await launch(directory, ["start", "one", "--dispatch"], failing.url).finished;
  assert.equal(failed.status, 1);
  assert.equal(failed.stderr, "yada-github: Query costs: Board 0 in 1.\nyada-github: GraphQL cost 0 in 1 queries and 0 writes, 0 REST requests. Remaining unknown.\n");
});
