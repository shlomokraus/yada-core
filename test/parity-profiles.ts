import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { admissionComments } from "../src/admission.ts";
import { roleEvents } from "../src/events.ts";
import type { EventLogins, EventPullRequest, RoleFacts } from "../src/events.ts";
import { flowCards, flowStep } from "../src/flow.ts";
import type { FlowFacts, MergeSettings } from "../src/flow.ts";
import { mergeReadyNoticeBody } from "../src/questions.ts";

// The parity baselines of the flow (Book chapter 2, "Layers"): the exact step and card of one issue in each of five states, for three
// profiles of a project. test/parity-baselines.test.ts compares them with test/fixtures/parity/baselines.json, so that a change of a
// decision, a notice, or a marker shows in a review. The names are neutral: no profile is a real project.
//
// - neutral: GitHub Apps, no required check, no human merge, and no hook: a project without a pack and without an extra gate.
// - app: GitHub Apps and one required check of a trusted app.
// - login: one ordinary login for every role, a human merge with two human gates, and one hook on review-ready.
//
// After a deliberate change of the flow, write the file again with `node test/parity-profiles.ts --write`, and review its diff.

export const baselinesFile = fileURLToPath(new URL("fixtures/parity/baselines.json", import.meta.url));

export type Profile = Readonly<{ name: string; project: string; logins: EventLogins; merge: MergeSettings }>;

const apps: EventLogins = { owner: "owner-one", author: "author-app[bot]", reviewer: "reviewer-app[bot]" };
const single: EventLogins = { owner: "dev-one", author: "dev-one", reviewer: "dev-one" };
const announce = { name: "announce", on: "review-ready" as const, run: ["node", "hooks/announce.ts"], timeoutSeconds: 30 };

export const profiles: readonly Profile[] = [
  { name: "neutral", project: "plain", logins: apps, merge: { requiredChecks: [], trustedChecks: {} } },
  { name: "app", project: "gated", logins: apps, merge: { requiredChecks: ["ci-gate"], trustedChecks: { "ci-gate": "github-actions" } } },
  {
    name: "login", project: "human", logins: single,
    merge: {
      requiredChecks: ["ci-gate"], trustedChecks: { "ci-gate": "github-actions" }, humanMerge: true, humanGates: ["owner-review", "ci-gate"],
      hooks: { project: "human", list: [announce] },
    },
  },
];

export const scenarios = ["admitted", "worker-running", "review-approved", "check-failed", "notice-posted"] as const;
export type Scenario = typeof scenarios[number];

const repository = "example/one";
const issueUrl = "https://github.test/issues/1";
const prUrl = "https://github.test/pull/10";
const admittedAt = "2026-11-23T09:00:00Z";
const now = "2026-11-23T12:00:00Z";
const head = "a".repeat(40);
const rule = { words: "YADA may approve a spec or a plan for me when the Decisions API approves every answer.", at: "2026-11-20T09:00:00Z" };
const marker = (key: string) => `<!-- yada-command:v1 {"key":"${key}"} -->`;

type Comment = Readonly<{ id: string; url: string; body: string; createdAt: string; author: string }>;

// The facts of the issue in one scenario of one profile. Every comment of YADA is by the profile's author login, as the agent login.
export function profileFacts(profile: Profile, scenario: Scenario): FlowFacts {
  const { logins } = profile;
  const at = (id: string, createdAt: string, body: string, author = logins.author): Comment => ({ id, url: `${issueUrl}#${id}`, body, createdAt, author });
  const record = admissionComments({ at: admittedAt, labels: [], title: "One", text: "Body of one" }).at(-1)!.body;
  const worker = at("IC_w", "2026-11-23T10:00:00Z", `@worker\n🤖 **YADA**\n\n${marker(`worker@admission-${admittedAt}`)}`);
  const review = {
    id: "PRR_ok", url: `${prUrl}#PRR_ok`, submittedAt: "2026-11-23T11:30:00Z", author: logins.reviewer,
    body: ["🔍 **Reviewer**", "[paseo-review:approved]", "", `<!-- paseo-review:v1 round=1 head=${head} verdict=approved -->`].join("\n"),
  };
  const opened: EventPullRequest = {
    id: "PR_10", number: 10, url: prUrl, title: "Show the cover", body: "🔨 **Worker**\nST-1 of #1\nPart of #1", author: logins.author,
    createdAt: "2026-11-23T11:10:00Z", labels: ["agent:subtask"], branch: "yada/issue-1-st-1-cover", closes: [], comments: [],
    reviews: scenario === "review-approved" || scenario === "check-failed" || scenario === "notice-posted" ? [review] : [],
  };
  const notice = at("IC_notice", "2026-11-23T11:50:00Z", mergeReadyNoticeBody({
    repository, issue: 1, owner: logins.owner, pr: { number: 10, url: prUrl, head }, review: review.url, gates: ["owner-review"],
  }));
  const comments = scenario === "admitted" ? [] : scenario === "notice-posted" ? [worker, notice] : [worker];
  const pullRequests = scenario === "admitted" || scenario === "worker-running" ? [] : [opened];
  const facts: RoleFacts = { issue: { number: 1, url: issueUrl, title: "One", body: "Body of one", author: logins.owner }, comments, pullRequests };
  const events = roleEvents(facts, logins, admittedAt);
  if (typeof events === "string") throw new Error(events);
  const passed = scenario !== "check-failed";
  const checks = [
    { name: "ci-gate", app: "github-actions", result: passed ? "success" : "failure", at: "2026-11-23T11:20:00Z" },
    { name: "owner-review", app: null, result: "failure", at: "2026-11-23T11:15:00Z" },
    // The Reviewer's check run, which only an app creates (Book chapter 22, "The merge rule").
    ...logins.reviewer === logins.author ? [] : [{ name: "Paseo review", app: logins.reviewer.replace(/\[bot\]$/, ""), result: "success", at: "2026-11-23T11:40:00Z" }],
  ];
  return {
    repository, issue: 1, admittedAt, route: { product: false, architect: false }, owner: logins.owner, logins, agentLogin: logins.author,
    answerLogin: logins.owner, rule, facts, events,
    runs: Object.fromEntries(events.map((event) => [event.id, scenario === "worker-running" ? "running" : "ended"])),
    comments: [
      { id: "IC_record", url: `${issueUrl}#IC_record`, body: record, createdAt: admittedAt, author: logins.author, editor: null, lastEditedAt: null },
      ...comments.map((item) => ({ ...item, editor: null, lastEditedAt: null })),
    ],
    labels: [], issueLabels: [], now, merge: profile.merge,
    pulls: pullRequests.length === 0 ? { 1: [] } : {
      1: [{
        id: "PR_10", number: 10, url: prUrl, title: "Show the cover", body: opened.body, st: 1, state: "OPEN", head, mergeState: passed ? "CLEAN" : "BLOCKED",
        closes: [], checks, branch: opened.branch, base: "main",
      }],
    } as FlowFacts["pulls"],
    states: { 1: { id: "I_1", state: "OPEN", stateReason: null } }, items: [],
  };
}

// The baseline of one profile: for each scenario, the step and the cards of the flow.
export function profileBaseline(profile: Profile): Record<Scenario, unknown> {
  return Object.fromEntries(scenarios.map((scenario) => {
    const facts = profileFacts(profile, scenario);
    const step = flowStep(facts);
    return [scenario, { step, cards: flowCards(facts, step) }];
  })) as Record<Scenario, unknown>;
}

export function baselines(): Record<string, Record<Scenario, unknown>> {
  return Object.fromEntries(profiles.map((profile) => [profile.name, profileBaseline(profile)]));
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--write") {
  writeFileSync(baselinesFile, `${JSON.stringify(baselines(), null, 2)}\n`);
}
