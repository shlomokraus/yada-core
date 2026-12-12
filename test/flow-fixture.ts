import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { WriteMode } from "../src/dispatch-runner.ts";
import { belongsTo, roleEvents } from "../src/events.ts";
import type { RoleFacts } from "../src/events.ts";
import { admissionComments } from "../src/admission.ts";
import { planGateQuestions, specQuestions } from "../src/hub-judgments.ts";
import { hubRuleset, judgmentBody, judgmentId } from "../src/judgment.ts";
import type { CreationReceipt } from "../src/paseo.ts";
import { questionId } from "../src/questions.ts";
import { derivedAgentId } from "../src/request.ts";
import { roleKey } from "../src/role-start.ts";
import { clonedRepository } from "./git-repository.ts";
import type { DispatchConfiguration, ProjectConfiguration, ReadyState } from "../src/startup.ts";

// The flow's runner (Book chapter 22) against a small fake GitHub that keeps one issue's comments and label events, and a fake Decisions
// API. Each pass gets the hub pass's reads of the same facts. The modules load inside the tests, as they did while they were marked todo.
const runner = () => import("../src/flow-runner.ts");
const dryRun = () => import("../src/dry-run.ts");

const repository = "example/one";
const author = { appId: 10101, keyFile: "/srv/keys/author.pem", login: "example-author[bot]", userId: 20201 };
const reviewer = { appId: 10202, keyFile: "/srv/keys/reviewer.pem", login: "example-reviewer[bot]", userId: 20202 };
const role = { provider: "claude", model: null, modeId: "bypassPermissions" };
const rule = { words: "YADA may approve a spec or a plan for me when the Decisions API approves every answer.", at: "2026-10-20T09:00:00Z" };
const logins = { owner: "alice", author: author.login, reviewer: reviewer.login };
const admittedAt = "2026-10-26T09:00:00Z";

async function configuration(t: TestContext, changes: Partial<DispatchConfiguration> = {}): Promise<ProjectConfiguration> {
  const directory = await mkdtemp(join(tmpdir(), "yada-flow-key-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const decisionsKeyFile = join(directory, "decisions.key");
  await writeFile(decisionsKeyFile, "test-decisions-key\n", { mode: 0o600 });
  await chmod(decisionsKeyFile, 0o600);
  const dispatch: DispatchConfiguration = {
    checkout: "/srv/one", baseBranch: "main", agentLogin: "example-author", decisionsKeyFile, roles: { Product: role, Architect: role, Worker: role },
    githubApps: { author, reviewer }, hub: true, approvalRule: rule, ...changes,
  };
  return { github: { repository, project: 7 }, owner: "alice", admitters: [], dispatch };
}
const admitted = (issue: number, status = "Planned") => ({ issue, parent: null, issueId: `I_${issue}`, itemId: `PVTI_${issue}`, status });
const statusField = { fieldId: "status", options: ["Planned", "In work", "Stuck", "Done"].map((name) => ({ id: `o-${name}`, name })) };
// The board read: each admitted issue's card with its Status in the fake GitHub, Planned until the flow moves it.
const ready = (...issues: number[]): ReadyState => readyOn({}, ...issues);
const readyOn = (cards: Record<number, string>, ...issues: number[]): ReadyState =>
  ({ phase: "Ready", projectName: "one", issues: issues.map((issue) => admitted(issue, cards[issue] ?? "Planned")), board: { projectId: "board", status: statusField }, done: [] });

// One comment of the fake GitHub. login is the account without [bot]; bot marks an app.
type Stored = { id: string; url: string; body: string; createdAt: string; login: string; bot: boolean };
type Labeled = { label: string; added: boolean; login: string; bot: boolean; createdAt: string };
// A pull request of issue 1 in the fake GitHub, with its comments and its reviews.
type Pull = {
  number: number; body: string; createdAt: string; labels: string[]; state: "OPEN" | "CLOSED" | "MERGED"; head: string; mergeState: string;
  closes: string[]; checks: { name: string; app: string | null; result: string; at: string | null }[]; comments: Stored[];
  // A review's state and the head that it names, as the AI review's verdict has them.
  reviews: { id: string; url: string; body: string; submittedAt: string; login: string; state?: string; commit?: string }[];
  // The head branch, codex/pr-<number> by default. unreferenced: the issue's timeline has no cross-reference of it yet.
  branch?: string; unreferenced?: boolean;
  // The review threads of the pull request, each with its first comment (Book chapter 22, "The AI review threads").
  threads?: { id: string; isResolved: boolean; isOutdated: boolean; path: string; line: number | null; originalLine: number | null; comment: { url: string; body: string; login: string; bot: boolean } }[];
  // The check suites of the head, its commit's message and time, and the parent of each empty commit that YADA pushed (#601).
  suites?: { app: string; status: string; runs: number; at: string }[]; message?: string; committedAt?: string; parents?: Record<string, string>;
  // The base branch, when the read gives it.
  base?: string;
};

// A fake GitHub: the comments and label events of each issue, the cards' Status, issue 1's pull requests, and each issue's state. A
// comment post adds a comment by the agent's app, on an issue or on a pull request, and a label write a label event by it. A merge,
// a close, and a card move change the facts. clock gives each write a time after every earlier fact.
function world(viewer = "example-author[bot]") {
  // The login that the Viewer read gives. A test can change it between passes.
  const identity = { viewer };
  const comments: Record<number, Stored[]> = {};
  // Each issue has YADA's admission record before its other comments, with the route labels that recordLabels gives it, unless a test
  // adds it to unrecorded (Book chapter 22, "The admission record"). The record does not count in the IDs of the comments that YADA posts.
  const unrecorded = new Set<number>();
  const recordLabels: Record<number, string[]> = {};
  const record = (issue: number): Stored => ({
    id: `IC_record_${issue}`, url: `https://github.test/issues/${issue}#IC_record_${issue}`, createdAt: admittedAt, login: "example-author", bot: true,
    body: admissionComments({ at: admittedAt, labels: recordLabels[issue] ?? [], title: "One", text: "Body of one" }).at(-1)!.body,
  });
  const stored = (issue: number) => [...unrecorded.has(issue) ? [] : [record(issue)], ...comments[issue] ?? []];
  const labels: Record<number, Labeled[]> = {};
  const cards: Record<number, string> = {};
  // The sub-issues that a Card read shows for an issue, as GitHub gives them.
  const cardSubIssues: Record<number, unknown[]> = {};
  const pulls: Pull[] = [];
  const states: Record<number, { state: string; stateReason: string | null }> = {};
  // Each issue's current title and body in the role facts, when a test changes them.
  const current: Record<number, { title: string; body: string }> = {};
  // Each issue's text with its body edits, each with its editor, as readIssue reads them. Without edits, its text is the role facts' text.
  const texts: Record<number, { title: string; body: string; edits: { editedAt: string; diff: string | null; editor?: { login: string } | null }[] }> = {};
  const merges: { refuse?: string } = {};
  // The REST update of a base: GitHub applies it and then answers with this status and no confirmation, when lost is set.
  const retargets: { lost?: number } = {};
  // GitHub refuses each comment post on an issue while refuse is set.
  const posts: { refuse?: string } = {};
  // GitHub's GraphQL API hides the app of a check run that another app made from an app's token when hidden is set. REST always gives it.
  const apps = { hidden: false };
  // The issues that the agent's app created, with their parent, card, and the issues that block them.
  const created: { id: string; number: number; title: string; body: string; parent: number | null; card: string | null; blockedBy: number[]; labels?: string[] }[] = [];
  // The board's card order as the board read gives it: ids, the cards from top to bottom, or by default each created issue's card in
  // number order.
  const order: { ids: string[] | null } = { ids: null };
  const cardOrder = () => order.ids ?? ["PVTI_1", ...created.filter((issue) => issue.card !== null).map((issue) => issue.card!)];
  const operations: string[] = [];
  const variables: Record<string, any>[] = [];
  // The runs of the project gate workflow, as the REST API lists them: a dispatch adds one queued run with the run name of sample-app's
  // external-review.yml (Book chapter 22, "The dispatch of a gate").
  const actions: { runs: { id: number; html_url: string; display_title: string; status: string; conclusion: string | null; created_at: string; event: string }[] } = { runs: [] };
  let clock = Date.parse("2026-10-26T09:00:00Z");
  const tick = () => new Date(clock += 60_000).toISOString();
  const add = (issue: number, id: string, login: string, bot: boolean, body: string) => {
    (comments[issue] ??= []).push({ id, url: `https://github.test/issues/${issue}#${id}`, body, createdAt: tick(), login, bot });
  };
  const open = (number: number, st: number, changes: Partial<Pull> = {}) => {
    pulls.push({
      number, body: `🔨 **Worker**\nST-${st} of #1\nPart of #1`, createdAt: tick(), labels: ["agent:subtask"], state: "OPEN", head: "a".repeat(40),
      mergeState: "CLEAN", closes: [], checks: [], comments: [], reviews: [], ...changes,
    });
  };
  const pullOf = (number: number) => pulls.find((pr) => pr.number === number)!;
  const commentNode = ({ id, url, body, createdAt, login }: Stored) => ({ id, url, body, createdAt, lastEditedAt: null, author: { login }, editor: null });
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const workflow = /^https:\/\/api\.github\.test\/repos\/example\/one\/actions\/workflows\/([\w.-]+)\/(runs\?.*|dispatches)$/.exec(String(url));
    if (workflow) {
      const [, file, path] = workflow;
      if (path === "dispatches") {
        const body = JSON.parse(String(init?.body));
        operations.push("DispatchWorkflow");
        variables.push({ workflow: file, ...body });
        const id = actions.runs.length + 1;
        actions.runs.push({
          id, html_url: `https://github.test/actions/runs/${id}`, display_title: `AI Review — #${body.inputs.pr_number} (claude-opus-5-5[1m]) ${body.inputs.description}`,
          status: "queued", conclusion: null, created_at: tick(), event: "workflow_dispatch",
        });
        return new Response(null, { status: 204 });
      }
      operations.push("WorkflowRuns");
      variables.push({ workflow: file, path });
      return Response.json({ total_count: actions.runs.length, workflow_runs: actions.runs });
    }
    // The REST read of a head's check runs, from its open pull request.
    // The REST reads of a head's check suites and commit, and the writes of an empty commit and of a branch (#601).
    const rest = /^https:\/\/api\.github\.test\/repos\/example\/one\/(?:commits\/(\w+)\/check-suites\?per_page=100&page=1|git\/commits(?:\/(\w+))?|git\/refs\/heads\/(.+))$/.exec(String(url));
    if (rest) {
      const [, suitesOf, commitOf, branch] = rest;
      operations.push(suitesOf ? "CheckSuites" : branch ? "UpdateRef" : commitOf ? "GitCommit" : "CreateCommit");
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      variables.push(body ?? { head: suitesOf ?? commitOf });
      if (suitesOf) {
        const pr = pulls.find((pull) => pull.state === "OPEN" && pull.head === suitesOf)!;
        return Response.json({ total_count: (pr.suites ?? []).length, check_suites: (pr.suites ?? []).map((suite, id) => ({
          id, head_sha: suitesOf, status: suite.status, conclusion: null, latest_check_runs_count: suite.runs, created_at: suite.at, app: { slug: suite.app },
        })) });
      }
      if (commitOf) return Response.json({ sha: commitOf, tree: { sha: "e".repeat(40) } });
      if (!branch) return Response.json({ sha: "b".repeat(40) }, { status: 201 });
      const pr = pulls.find((pull) => pull.state === "OPEN" && (pull.branch ?? `codex/pr-${pull.number}`) === branch)!;
      (pr.parents ??= {})[body.sha] = pr.head;
      Object.assign(pr, { head: body.sha, message: "ci: run pr-checks again", committedAt: tick(), suites: [], checks: [] });
      return Response.json({ ref: `refs/heads/${branch}`, object: { sha: body.sha } });
    }
    // The REST update of a pull request's base (Book chapter 22, "The stack of a sub-issue").
    const patched = init?.method === "PATCH" ? /^https:\/\/api\.github\.test\/repos\/example\/one\/pulls\/(\d+)$/.exec(String(url)) : null;
    if (patched) {
      const body = JSON.parse(String(init?.body));
      operations.push("UpdatePullRequestBase");
      variables.push({ number: Number(patched[1]), ...body });
      const pr = pullOf(Number(patched[1]));
      pr.base = body.base;
      if (retargets.lost !== undefined) return new Response("", { status: retargets.lost });
      return Response.json({ node_id: `PR_${pr.number}`, number: pr.number, base: { ref: pr.base } });
    }
    if (init?.method === "GET") {
      const [, head, page] = /^https:\/\/api\.github\.test\/repos\/example\/one\/commits\/(\w+)\/check-runs\?per_page=100&page=(\d+)$/.exec(String(url)) ?? [];
      operations.push("CheckRuns");
      variables.push({ head, page });
      const pr = pulls.find((pull) => pull.state === "OPEN" && pull.head === head);
      if (!pr || page !== "1") return new Response("Not Found", { status: 404 });
      return Response.json({ total_count: pr.checks.length, check_runs: pr.checks.map((check, id) => ({
        id, name: check.name, head_sha: head, status: check.result === "pending" ? "in_progress" : "completed",
        conclusion: check.result === "pending" ? null : check.result, started_at: check.at, app: check.app === null ? null : { slug: check.app },
      })) });
    }
    const { query, variables: given } = JSON.parse(String(init?.body));
    const name = /^\s*(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "";
    operations.push(name);
    variables.push(given);
    const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
    if (name === "Issue") {
      const { title, body, edits } = texts[given.number] ?? { title: "One", body: "Body of one", edits: [] };
      return Response.json({ data: { repository: { issue: {
        id: `I_${given.number}`, title, body, author: { login: "alice" }, userContentEdits: { pageInfo: { hasNextPage: false }, nodes: edits },
        timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
      } } } });
    }
    if (name === "Viewer") return Response.json({ data: { viewer: { login: identity.viewer } } });
    if (name === "Comments") return Response.json({ data: { repository: { issue: { comments: page(stored(given.number).map(commentNode)) } } } });
    if (name === "PullRequestComments") return Response.json({ data: { repository: { pullRequest: { comments: page(pullOf(given.number).comments.map(commentNode)) } } } });
    // Every pull request cross-references every issue here: the read keeps the ones whose lead names the issue.
    if (name === "SubtaskPullRequests" || name === "SubtaskPullRequest") {
      const nodes = pulls.filter((pr) => name === "SubtaskPullRequest" ? pr.number === given.number : !pr.unreferenced).map((pr) => ({ source: {
        __typename: "PullRequest", id: `PR_${pr.number}`, number: pr.number, url: `https://github.test/pull/${pr.number}`, state: pr.state, title: `PR ${pr.number}`, body: pr.body,
        headRefOid: pr.head, headRefName: pr.branch ?? `codex/pr-${pr.number}`, ...pr.base === undefined ? {} : { baseRefName: pr.base }, isCrossRepository: false, mergeStateStatus: pr.mergeState, repository: { nameWithOwner: repository },
        labels: { pageInfo: { hasNextPage: false }, nodes: pr.labels.map((label) => ({ name: label })) },
        closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: pr.closes.map((issue) => ({ number: Number(issue.split("#")[1]), repository: { nameWithOwner: repository } })) },
        commits: { nodes: [{ commit: { oid: pr.head, message: pr.message ?? `feat: part ${pr.number}`, committedDate: pr.committedAt ?? pr.createdAt, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: pr.checks.map((check) => ({
          __typename: "CheckRun", name: check.name, status: check.result === "pending" ? "IN_PROGRESS" : "COMPLETED",
          conclusion: check.result === "pending" ? null : check.result === "success" ? "SUCCESS" : "FAILURE", startedAt: check.at,
          checkSuite: { app: apps.hidden ? null : { slug: check.app } },
        })) } } } }] },
      } }));
      if (name === "SubtaskPullRequest") return Response.json({ data: { repository: { pullRequest: nodes[0]?.source ?? null } } });
      return Response.json({ data: { repository: { issue: { timelineItems: page(nodes) } } } });
    }
    if (name === "ReviewThreads") {
      const nodes = (pullOf(given.number).threads ?? []).map(({ comment: first, ...thread }) => ({
        ...thread, comments: { nodes: [{ url: first.url, body: first.body, author: { __typename: first.bot ? "Bot" : "User", login: first.login } }] },
      }));
      return Response.json({ data: { repository: { pullRequest: { reviewThreads: page(nodes) } } } });
    }
    if (name === "IssueState") {
      const { state, stateReason } = states[given.number] ?? { state: "OPEN", stateReason: null };
      return Response.json({ data: { repository: { issue: { id: `I_${given.number}`, state, stateReason } } } });
    }
    if (name === "CloseIssueNotPlanned") {
      states[Number(String(given.id).slice(2))] = { state: "CLOSED", stateReason: "NOT_PLANNED" };
      return Response.json({ data: { closeIssue: { issue: { id: given.id, state: "CLOSED", stateReason: "NOT_PLANNED" } } } });
    }
    if (name === "UpdateIssueTitle") {
      created.find((issue) => issue.id === given.id)!.title = given.title;
      return Response.json({ data: { updateIssue: { issue: { id: given.id, title: given.title } } } });
    }
    if (name === "UpdateIssueBody") {
      created.find((issue) => issue.id === given.id)!.body = given.body;
      return Response.json({ data: { updateIssue: { issue: { id: given.id, body: given.body } } } });
    }
    if (name === "RemoveBlockedBy") {
      const issue = created.find((item) => item.id === given.issueId)!;
      issue.blockedBy = issue.blockedBy.filter((number) => number !== Number(String(given.blockingIssueId).slice(2)));
      return Response.json({ data: { removeBlockedBy: { issue: { id: given.issueId }, blockingIssue: { id: given.blockingIssueId } } } });
    }
    if (name === "CloseIssueCompleted") {
      states[Number(String(given.id).slice(2))] = { state: "CLOSED", stateReason: "COMPLETED" };
      return Response.json({ data: { closeIssue: { issue: { id: given.id, state: "CLOSED", stateReason: "COMPLETED" } } } });
    }
    if (name === "MergePullRequest") {
      if (merges.refuse) return Response.json({ errors: [{ message: merges.refuse }] });
      const pr = pullOf(Number(String(given.id).slice(3)));
      assert.equal(given.head, pr.head);
      pr.state = "MERGED";
      return Response.json({ data: { mergePullRequest: { pullRequest: { id: given.id, state: "MERGED" } } } });
    }
    if (name === "ClosePullRequest") {
      const pr = pullOf(Number(String(given.id).slice(3)));
      pr.state = "CLOSED";
      return Response.json({ data: { closePullRequest: { pullRequest: { id: given.id, state: "CLOSED" } } } });
    }
    if (name === "CreatedIssues") {
      return Response.json({ data: { repository: { issues: page(created.map(({ id, number, body, parent }) => ({
        id, number, state: "OPEN", body, author: { login: "example-author" }, parent: parent === null ? null : { number: parent },
      }))) } } });
    }
    if (name === "RepositoryId") return Response.json({ data: { repository: { id: "R_1" } } });
    if (name === "CreateIssue") {
      const number = 11 + created.length;
      created.push({ id: `I_${number}`, number, title: given.title, body: given.body, parent: null, card: null, blockedBy: [] });
      return Response.json({ data: { createIssue: { issue: { id: `I_${number}`, number } } } });
    }
    if (name === "CreateLabeledIssue") {
      const number = 11 + created.length;
      created.push({
        id: `I_${number}`, number, title: given.title, body: given.body, parent: null, card: null, blockedBy: [], labels: given.labelIds.map((id: string) => id.slice(3)),
      });
      return Response.json({ data: { createIssue: { issue: { id: `I_${number}`, number, url: `https://github.test/issues/${number}` } } } });
    }
    if (name === "AddSubIssue") {
      created.find((issue) => issue.id === given.subIssueId)!.parent = Number(String(given.issueId).slice(2));
      return Response.json({ data: { addSubIssue: { issue: { id: given.issueId }, subIssue: { id: given.subIssueId } } } });
    }
    if (name === "AddProjectItem") {
      const issue = created.find((item) => item.id === given.contentId)!;
      issue.card = `PVTI_${issue.number}`;
      return Response.json({ data: { addProjectV2ItemById: { item: { id: issue.card } } } });
    }
    if (name === "AddBlockedBy") {
      created.find((issue) => issue.id === given.issueId)!.blockedBy.push(Number(String(given.blockingIssueId).slice(2)));
      return Response.json({ data: { addBlockedBy: { issue: { id: given.issueId }, blockingIssue: { id: given.blockingIssueId } } } });
    }
    if (name === "Card") {
      const number = given.number;
      return Response.json({ data: { repository: { issue: {
        id: `I_${number}`, number, ...state(number), closedAt: null, labels: { totalCount: 0, nodes: [] }, parent: null,
        subIssues: { totalCount: (cardSubIssues[number] ?? []).length, nodes: cardSubIssues[number] ?? [] }, blockedBy: { totalCount: 0, nodes: [] },
        projectItems: { totalCount: 1, nodes: [{ id: `PVTI_${number}`, project: { id: "board" }, status: { name: cards[number] ?? "Planned" }, fieldValues: { nodes: [] } }] },
        timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [{ status: "Planned", actor: { login: "alice" }, project: { id: "board" }, createdAt: admittedAt }] },
      } } } });
    }
    if (name === "MoveCard") {
      cards[Number(String(given.itemId).slice(5))] = statusField.options.find((option) => option.id === given.optionId)!.name;
      return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: given.itemId } } } });
    }
    if (name === "LabelEvents") {
      return Response.json({ data: { repository: { issue: { labels: labelsNow(given.number), timelineItems: page((labels[given.number] ?? []).map(({ label, added, login, bot, createdAt }) => ({
        __typename: added ? "LabeledEvent" : "UnlabeledEvent", createdAt, label: { name: label }, actor: { __typename: bot ? "Bot" : "User", login },
      }))) } } } });
    }
    if (name === "LabelId") return Response.json({ data: { repository: { label: { id: `LA_${given.label}` } } } });
    if (name === "AddLabel") {
      const issue = Number(String(given.labelableId).slice(2));
      (labels[issue] ??= []).push({ label: String(given.labelIds[0]).slice(3), added: true, login: "example-author", bot: true, createdAt: tick() });
      return Response.json({ data: { addLabelsToLabelable: { labelable: { __typename: "Issue" } } } });
    }
    if (name === "RemoveLabel") {
      const issue = Number(String(given.labelableId).slice(2));
      (labels[issue] ??= []).push({ label: String(given.labelIds[0]).slice(3), added: false, login: "example-author", bot: true, createdAt: tick() });
      return Response.json({ data: { removeLabelsFromLabelable: { labelable: { __typename: "Issue" } } } });
    }
    if (name === "AddComment" && String(given.subjectId).startsWith("PR_")) {
      const pr = pullOf(Number(String(given.subjectId).slice(3)));
      const id = `PRC_yada_${pr.comments.length + 1}`;
      pr.comments.push({ id, url: `https://github.test/pull/${pr.number}#${id}`, body: given.body, createdAt: tick(), login: "example-author", bot: true });
      return Response.json({ data: { addComment: { commentEdge: { node: { id, url: pr.comments.at(-1)!.url } } } } });
    }
    if (name === "AddComment" && posts.refuse) return Response.json({ errors: [{ message: posts.refuse }] });
    if (name === "AddComment") {
      const issue = Number(String(given.subjectId).slice(2));
      const id = `IC_yada_${(comments[issue] ?? []).length + 1}`;
      add(issue, id, "example-author", true, given.body);
      return Response.json({ data: { addComment: { commentEdge: { node: { id, url: `https://github.test/issues/${issue}#${id}` } } } } });
    }
    return Response.json({ errors: [{ message: `Unexpected ${name}` }] });
  };
  // The hub pass's reads of an issue: its role facts, and the lookups and agents that make each event's run ended unless it is waiting
  // or running. As in the hub pass, an event that joins a round (keyId) has its round's key and no result of its own.
  const author = ({ login, bot }: { login: string; bot: boolean }) => bot ? `${login}[bot]` : login;
  const eventComment = (comment: Stored) => ({ id: comment.id, url: comment.url, body: comment.body, createdAt: comment.createdAt, author: author(comment) });
  // An issue that the agent's app created, such as a sub-issue, has its title and body, and the app as its author.
  const roleFacts = (issue: number): RoleFacts => ({
    issue: {
      number: issue, url: `https://github.test/issues/${issue}`, title: current[issue]?.title ?? created.find((own) => own.number === issue)?.title ?? "One",
      body: current[issue]?.body ?? created.find((own) => own.number === issue)?.body ?? "Body of one", author: created.some((own) => own.number === issue) ? "example-author[bot]" : "alice",
    },
    comments: stored(issue).map(eventComment),
    pullRequests: pulls.filter((pr) => belongsTo(pr.body, issue)).map((pr) => ({
      id: `PR_${pr.number}`, number: pr.number, url: `https://github.test/pull/${pr.number}`, title: `PR ${pr.number}`, body: pr.body, author: "example-author[bot]",
      createdAt: pr.createdAt, labels: pr.labels, branch: `codex/pr-${pr.number}`, closes: pr.closes.map((issue) => Number(issue.split("#")[1])), comments: pr.comments.map(eventComment),
      reviews: pr.reviews.map(({ id, url, body, submittedAt, login, state, commit }) => ({
        id, url, body, submittedAt, author: `${login}[bot]`, ...state === undefined ? {} : { state }, ...commit === undefined ? {} : { commit },
      })),
    })),
  });
  const hubReads = (issues: number[], waiting: string[] = [], running: string[] = []) => {
    const facts = Object.fromEntries(issues.map((issue) => [issue, roleFacts(issue)]));
    const lookups: Record<string, CreationReceipt | null> = {};
    const hubIssues = issues.map((issue) => {
      const events = roleEvents(facts[issue], logins, admittedAt) as Exclude<ReturnType<typeof roleEvents>, string>;
      return {
        issue, checkpoint: "Hub" as const, events: events.filter((event) => !("keyId" in event)).map((event) => {
          const key = roleKey(repository, event.role, event.id);
          lookups[key] = waiting.includes(event.id) ? null
            : { idempotencyKey: key, phase: "completed", agentId: derivedAgentId(key), error: null, outcomeUnknown: false };
          return { role: event.role, eventId: event.id, url: event.url, operationId: key, agentId: derivedAgentId(key), start: waiting.includes(event.id) ? "pending" : "exists" };
        }),
      };
    });
    const agents = Object.values(hubIssues).flatMap(({ events }) => events.filter((event) => running.includes(event.eventId)).map((event) => ({
      id: event.agentId, labels: {}, status: "running", activeTurnId: "turn-1", pendingPermissions: 0, lastError: null,
      updatedAt: "2026-10-26T09:29:00Z", createdAt: "2026-10-26T09:00:00Z", archivedAt: null, workspaceId: null,
    })));
    // The comments as readIssueFacts gives them from the same read: logins without [bot].
    const read = Object.fromEntries(issues.map((issue) => [issue, stored(issue).map(({ id, url, body, createdAt, login }) => ({
      id, url, body, createdAt, lastEditedAt: null, author: login, editor: null,
    }))]));
    return { hub: { issues: hubIssues, actions: [], now: "2026-10-26T09:30:00Z", creation: null }, reads: { facts, comments: read, lookups, agents } };
  };
  // An issue's labels now, after the label events that the fake keeps, in their order.
  const labelsNow = (issue: number) => {
    const now = new Set<string>();
    for (const { label, added } of labels[issue] ?? []) added ? now.add(label) : now.delete(label);
    return { totalCount: now.size, nodes: [...now].map((name) => ({ name })) };
  };
  // The board read's issues with a card, each with its state: each parent, issue 1 unless a test adds more, with its sub-issues, and each
  // created issue with a card.
  const parents = [1];
  const state = (number: number) => ({ state: states[number]?.state ?? "OPEN", stateReason: states[number]?.stateReason ?? null });
  const items = () => [
    ...parents.map((parent) => ({
      issue: parent, issueId: `I_${parent}`, itemId: `PVTI_${parent}`, ...state(parent), status: cards[parent] ?? "Planned", labels: labelsNow(parent).nodes.map(({ name }) => name),
      labelChanges: (labels[parent] ?? []).map(({ label, added, login, bot, createdAt }) => ({ label, added, actor: bot ? `${login}[bot]` : login, createdAt })), parent: null,
      subIssues: created.filter((issue) => issue.parent === parent).map(({ id, number, title, body }) => ({
        id, number, ...state(number), author: "example-author", firstLine: body.split("\n", 1)[0], title,
      })),
      blockedBy: [],
    })),
    ...created.filter((issue) => issue.card !== null).map(({ id, number, parent, card, blockedBy }) => ({
      issue: number, issueId: id, itemId: card!, ...state(number), status: cards[number] ?? null, labels: [],
      labelChanges: [], parent, subIssues: [],
      blockedBy: blockedBy.map((blocker) => ({ number: blocker, state: states[blocker]?.state ?? "OPEN", stateReason: states[blocker]?.stateReason ?? null })),
    })),
  ];
  return {
    comments, unrecorded, recordLabels, current, labels, cards, cardSubIssues, pulls, states, texts, merges, retargets, identity, posts, apps, created, parents, order, cardOrder, operations, variables, actions, fetch: fetch as typeof globalThis.fetch, add, open, pullOf, tick, hubReads, items,
  };
}

// A fake Decisions API that answers each question sure and favorable, and records each request.
function decisions(respond: (body: any) => Response = (body) => Response.json({ answers: body.questions.map(({ name }: { name: string }) => ({
  name, type: "predicate", probability: name === "spec_has_mockups" ? 0.02 : 0.98,
})) })) {
  const requests: any[] = [];
  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return respond(body);
  };
  return { requests, connection: { url: "https://decisions.test/v1/decisions", fetch: fetch as typeof globalThis.fetch, sleep: async () => {} } };
}

const specBody = "📋 **Product Manager**\n[paseo-pm:spec]\n\n## Acceptance criteria\n- AC-1: Given a listener, when they open the widget, then the cover shows.\n\n<!-- paseo-pm:v1 revision=1 blocked=false -->";
const planBody = "🏛️ **Architect**\n[paseo-architect:plan]\n\n## Subtasks\n### ST-1: Show the cover\n- Depends on: None.\n- Acceptance criteria: AC-1.\n\n<!-- paseo-architect:v1 revision=1 blocked=false -->";
const twoSubtasks = planBody.replace("\n\n<!--", "\n\n### ST-2: Play the widget\n- Depends on: ST-1.\n- Acceptance criteria: AC-1.\n\n<!--");
const marker = (key: string) => `<!-- yada-command:v1 {"key":"${key}"} -->`;
// The brief of a command from the issue text at its admission (Book chapter 22, "Briefs"): one line that quotes none of the text.
const issueBrief = () => `Brief: the text of issue #1 at its admission of ${admittedAt}.`;

// The delivery of an approved plan (Book chapter 22): the owner ran the Architect and added agent:approved after its plan, so the first
// @worker needs no relay. The project requires the pr-checks check from GitHub Actions.
async function delivering(t: TestContext, plan = planBody, viewer?: string, respond?: (body: any) => Response, changes: Partial<DispatchConfiguration> = {}, gateFolder?: URL) {
  const { hubFlow, reportFlow } = await runner();
  const settings = await configuration(t, { delivery: { requiredChecks: ["pr-checks"], reviewRounds: 3, trustedRequiredChecks: { "pr-checks": "github-actions" } } as never, ...changes });
  const github = world(viewer);
  github.add(1, "IC_arch", "alice", false, "@architect");
  github.add(1, "issuecomment-4002", "example-reviewer", true, plan);
  github.labels[1] = [{ label: "agent:approved", added: true, login: "alice", bot: false, createdAt: github.tick() }];
  const connection = { url: "https://api.github.test/graphql", token: "token", fetch: github.fetch };
  const api = decisions(respond);
  // Issue 1 and each of its sub-issues with a card are admitted: the owner's board admits the sub-issues that the split stage moves to
  // Planned.
  const admittedIssues = () => [1, ...github.created.filter((issue) => issue.parent === 1 && issue.card !== null).map((issue) => issue.number)];
  // A downstream test can supply its own gate folder.
  const projects = await mkdtemp(join(tmpdir(), "yada-flow-packs-"));
  t.after(() => rm(projects, { recursive: true, force: true }));
  await mkdir(join(projects, "one"));
  if (gateFolder) await symlink(gateFolder.pathname, join(projects, "one", "gates"));
  const pass = async (options: Readonly<{ waiting?: string[]; running?: string[]; mode?: WriteMode; reads?: ReturnType<typeof github.hubReads> }> = {}) => {
    const { hub, reads } = options.reads ?? github.hubReads(admittedIssues(), options.waiting, options.running);
    return hubFlow({
      configuration: settings, ready: readyOn(github.cards, ...admittedIssues()), hub: hub as never, reads: reads as never, github: connection, decisions: api.connection,
      mode: options.mode ?? "send", items: github.items() as never, order: github.cardOrder(), projects,
    });
  };
  const report = async (options: Parameters<typeof pass>[0] = {}) => (await pass(options)).issues[0].report;
  // The Reviewer's approval of the head, with its P2 advisories.
  const approve = (number: number, advisories: readonly string[] = []) => {
    const pr = github.pullOf(number);
    const p2 = advisories.length === 0 ? "" : `## P2 advisories\n\n${advisories.map((text) => `- ${text}`).join("\n")}\n\n`;
    pr.reviews.push({
      id: `PRR_${pr.reviews.length + 1}`, url: `https://github.test/pull/${number}#review-${pr.reviews.length + 1}`, submittedAt: github.tick(), login: "example-reviewer",
      body: `🔍 **Reviewer**\n[paseo-review:approved]\n\n${p2}<!-- paseo-review:v1 round=1 head=${pr.head} verdict=approved -->`,
    });
    pr.checks = [
      { name: "Paseo review", app: "example-reviewer", result: "success", at: "2026-10-26T09:20:00Z" },
      { name: "pr-checks", app: "github-actions", result: "success", at: "2026-10-26T09:10:00Z" },
    ];
  };
  return { github, pass, report, approve, reportFlow, api, settings, connection };
}


export { runner, dryRun, repository, author, reviewer, role, rule, logins, admittedAt, configuration, admitted, statusField, ready, readyOn, world, decisions, specBody, planBody, twoSubtasks, marker, issueBrief, delivering };
