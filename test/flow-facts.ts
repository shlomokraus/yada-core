import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { roleEvents } from "../src/events.ts";
import type { EventPullRequest, RoleFacts } from "../src/events.ts";
import type { IssueComment } from "../src/github.ts";
import { planGateQuestions, specQuestions } from "../src/hub-judgments.ts";
import { hubRuleset, judgmentBody } from "../src/judgment.ts";
import type { DecisionAnswers } from "../src/judgment.ts";
import { admissionComments } from "../src/admission.ts";
import { roleKey } from "../src/role-start.ts";

// The flow of hub mode (Book chapter 22): flowStep gives an admitted issue's one next write from its facts. The module loads inside
// the tests, as it did while they were marked todo.
export const flow = () => import("../src/flow.ts");

export const repository = "example/one";
export const logins = { owner: "alice", author: "example-author[bot]", reviewer: "example-reviewer[bot]" };
export const rule = { words: "YADA may approve a spec or a plan for me when the Decisions API approves every answer.\nIt quotes this rule.", at: "2026-10-20T09:00:00Z" };
export const admittedAt = "2026-10-26T09:00:00Z";
export const now = "2026-10-26T12:00:00Z";
export const issueUrl = "https://github.test/issues/1";
// The done line's effect on the question of a Worker run that ended without a pull request (#348).
export const doneEffect = "close this issue as completed without a pull request, because no change is necessary.";

// A comment as the two reads give it: in the role facts with an app's login with [bot], in the issue's comments without it.
export type Posted = Readonly<{ id: string; body: string; createdAt: string; author: string }>;
export const posted = (id: string, author: string, createdAt: string, body: string): Posted => ({ id, body, createdAt, author });
export const url = (id: string) => `${issueUrl}#${id}`;

export const specBody = (revision = 3, extra = "") => [
  "📋 **Product Manager**", "[paseo-pm:spec]", "", "## Acceptance criteria", "- AC-1: Given a listener, when they open the widget, then the cover shows.", extra, "",
  `<!-- paseo-pm:v1 revision=${revision} blocked=false -->`,
].join("\n");
export const planBody = (revision = 2, blocked = false, extra = "") => [
  "🏛️ **Architect**", "[paseo-architect:plan]", "", "## Subtasks", "### ST-1: Show the cover", "- Depends on: None.", "- Acceptance criteria: AC-1.", extra, "",
  `<!-- paseo-architect:v1 revision=${revision} blocked=${blocked} -->`,
].join("\n");

// YADA's comments: the agent login writes them. The owner's answers and commands: alice.
export const pm = posted("IC_pm", "example-author[bot]", "2026-10-26T09:01:00Z", "@pm\n🤖 **YADA**");
export const spec = posted("IC_spec", "example-reviewer[bot]", "2026-10-26T09:30:00Z", specBody());
export const architect = posted("IC_arch", "example-author[bot]", "2026-10-26T10:01:00Z", "@architect\n🤖 **YADA**");
export const plan = posted("issuecomment-4002", "example-reviewer[bot]", "2026-10-26T10:30:00Z", planBody());

export const productKey = roleKey(repository, "Product", "IC_pm");
export const architectKey = roleKey(repository, "Architect", "IC_arch");
export const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
export const specSubject = { operationId: productKey, point: "Product" as const, resultUrl: url("IC_spec"), digest: digest(specBody()), questions: specQuestions, ruleset: hubRuleset };
// The plan gate's ruleset (plan C-4 of #365). The spec gate keeps hubRuleset.
export const planRuleset = "yada.judgment.v4";
export const planSubject = { operationId: architectKey, point: "Architect" as const, resultUrl: url("issuecomment-4002"), digest: digest(planBody()), questions: planGateQuestions, ruleset: planRuleset };
export const issue = { repository, number: 1, title: "One", body: "Body of one" };
// The text of the issue at its admission, as the plan gate gives it to the judge without an approved spec (plan C-1 of #365).
export const issueText = "One\n\nBody of one";

export const sure = (questions: readonly { name: string }[], probability = (name: string) => name === "spec_has_mockups" ? 0.02 : 0.98): DecisionAnswers =>
  Object.fromEntries(questions.map(({ name }) => [name, { type: "predicate", probability: probability(name) }]));
// YADA's judgment comment of a subject, as the judging stage records it.
export const judged = (id: string, createdAt: string, subject: typeof specSubject | typeof planSubject, answers: DecisionAnswers) =>
  posted(id, "example-author[bot]", createdAt, judgmentBody({ ...subject, answers }));

export type Label = Readonly<{ label: string; added: boolean; actor: string | null; createdAt: string }>;
export const labeled = (label: string, createdAt: string, actor = "example-author[bot]", added = true): Label => ({ label, added, actor, createdAt });

// YADA's admission record of the issue, which each test's issue has unless it sets record to false, or to the title and text that the
// record holds (Book chapter 22, "The admission record"). It comes before every other comment.
export const record = (title: string | null = "One", text: string | null = "Body of one"): IssueComment => ({
  id: "IC_record", url: url("IC_record"), body: admissionComments({ at: admittedAt, labels: [], title, text }).at(-1)!.body, createdAt: admittedAt,
  author: "example-author", editor: null, lastEditedAt: null,
});

// The issue's labels now, after its label events in their order.
function currentLabels(events: readonly Label[] = []): string[] {
  const labels = new Set<string>();
  for (const event of events) event.added ? labels.add(event.label) : labels.delete(event.label);
  return [...labels].sort();
}

// The step read YADA's description of each sub-issue #11 to #19 for its first @worker.
const ownedDescriptions = Object.fromEntries([11, 12, 13, 14, 15, 16, 17, 18, 19].map((issue) => [issue, { body: `YADA's description of #${issue}.` }]));
export function facts(comments: readonly Posted[], given: Record<string, unknown> = {}, pullRequests: readonly EventPullRequest[] = []) {
  const { record: recorded, ...changes } = given;
  const roleFacts: RoleFacts = {
    issue: { number: 1, url: issueUrl, title: "One", body: "Body of one", author: "alice" },
    comments: comments.map(({ id, body, createdAt, author }) => ({ id, url: url(id), body, createdAt, author })),
    pullRequests,
  };
  const shown = recorded as false | { title: string | null; text: string | null } | undefined;
  const issueComments: IssueComment[] = [...shown === false ? [] : [shown ? record(shown.title, shown.text) : record()], ...comments.map(({ id, body, createdAt, author }) => ({
    id, url: url(id), body, createdAt, author: author.replace(/\[bot\]$/, ""), editor: null, lastEditedAt: null,
  }))];
  const events = roleEvents(roleFacts, logins, admittedAt);
  assert.ok(typeof events !== "string");
  return {
    repository, issue: 1, admittedAt, route: { product: true, architect: true }, owner: "alice", logins, agentLogin: "example-author", rule,
    facts: roleFacts, events, runs: Object.fromEntries(events.map((event) => [event.id, "ended"])), comments: issueComments, labels: [] as Label[], now,
    owned: ownedDescriptions, issueLabels: currentLabels(changes.labels as Label[] | undefined), ...changes,
  } as Parameters<Awaited<ReturnType<typeof flow>>["flowStep"]>[0];
}
export const marker = (key: string) => `<!-- yada-command:v1 {"key":"${key}"} -->`;
export const open = { id: "I_1", state: "OPEN" as const, stateReason: null };
// The briefs of YADA's commands (Book chapter 22, "Briefs"): the admitted issue text, the approved spec, or a subtask of the approved plan.
// A brief names its text in one line and quotes nothing: YADA gives the text to the agent (Book chapter 18).
export const issueBrief = ["Brief: the text of issue #1 at its admission of 2026-10-26T09:00:00Z."];
export const specBrief = [`Brief: the approved spec revision 3, ${url("IC_spec")}.`];
export const planBrief = (st: number, revision = 2, id = "issuecomment-4002") => [`Brief: ST-${st} of the approved plan revision ${revision}, ${url(id)}.`];
// A command as YADA posts it: the command, the signature, the relay and the brief after blank lines, and the marker.
export const commandOf = (first: string, key: string, relay: readonly string[], brief: readonly string[]) =>
  [first, "🤖 **YADA**", ...relay.length > 0 ? ["", ...relay] : [], "", ...brief, "", marker(key)].join("\n");
export const skipPm = { product: false, architect: true };
export const keeps = (probability: number) => sure(planGateQuestions, (name) => name === "plan_keeps_brief" ? probability : 0.98);
