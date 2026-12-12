import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { flowStep } from "../src/flow.ts";
import { baselines, baselinesFile, profileBaseline, profileFacts, profiles, scenarios } from "./parity-profiles.ts";

// The parity baselines of the flow (Book chapter 2, "Layers"): the exact steps, notices, and markers of three profiles of a project,
// computed from pure facts. A change of a decision of the core shows as a difference with test/fixtures/parity/baselines.json.
const saved = JSON.parse(readFileSync(baselinesFile, "utf8"));
const kind = (entry: any) => "action" in entry.step ? entry.step.action.type : "waits" in entry.step ? "waits" : "reads";
const markers = (text: string) => [...text.matchAll(/<!-- (yada-[a-z-]+):v1 /g)].map((match) => match[1]);

test("each profile gives the saved step and cards in each scenario", () => {
  for (const profile of profiles) {
    for (const scenario of scenarios) assert.deepEqual(profileBaseline(profile)[scenario], saved[profile.name][scenario], `${profile.name} ${scenario}`);
  }
  assert.deepEqual(baselines(), saved);
});

test("the kinds of the steps and the markers of their texts, by profile and scenario", () => {
  const table = Object.fromEntries(profiles.map((profile) => [profile.name, scenarios.map((scenario) => {
    const entry = saved[profile.name][scenario];
    const action = entry.step.action ?? {};
    return [scenario, kind(entry), ...markers(`${action.body ?? ""}`)].join(" ");
  })]));
  assert.deepEqual(table, {
    neutral: ["admitted Command yada-command", "worker-running waits", "review-approved Merge", "check-failed waits", "notice-posted Merge"],
    app: ["admitted Command yada-command", "worker-running waits", "review-approved Merge", "check-failed Command yada-command", "notice-posted Merge"],
    login: ["admitted Command yada-command", "worker-running waits", "review-approved Notice yada-notice", "check-failed Notice yada-notice", "notice-posted Hook yada-hook"],
  });
});

test("a project without a pack and without an extra gate gets no notice, no hook, and no extra check", () => {
  const neutral = profiles.find((profile) => profile.name === "neutral")!;
  assert.deepEqual(neutral.merge, { requiredChecks: [], trustedChecks: {} });
  for (const scenario of scenarios) assert.ok(!["Notice", "Hook"].includes(kind(saved.neutral[scenario])), scenario);
  // The login profile without its hook: the same steps, except that the issue waits instead of the Hook.
  const login = profiles.find((profile) => profile.name === "login")!;
  const { hooks: _, ...plain } = login.merge;
  const bare = { ...login, merge: plain };
  for (const scenario of scenarios) {
    const step = flowStep(profileFacts(bare, scenario));
    if (scenario === "notice-posted") assert.deepEqual(Object.keys(step), ["waits", "column"]);
    else assert.deepEqual(step, saved.login[scenario].step, scenario);
  }
});

test("two projects in one process: the steps of one do not depend on the steps of the other, in any order", () => {
  const [neutral, app, login] = profiles;
  const first = profileBaseline(login);
  const between = [profileBaseline(neutral), profileBaseline(app)];
  assert.deepEqual(profileBaseline(login), first);
  assert.deepEqual(between, [saved.neutral, saved.app]);
  // Interleaved by scenario: each step equals the saved step of its own profile.
  for (const scenario of scenarios) {
    for (const profile of [login, neutral, login, app]) assert.deepEqual(flowStep(profileFacts(profile, scenario)), saved[profile.name][scenario].step);
  }
  // The hook input names its own project, and no step of the other profiles names it.
  assert.equal(JSON.parse(saved.login["notice-posted"].step.action.input).project, "human");
  assert.doesNotMatch(JSON.stringify([saved.neutral, saved.app]), /"human"|announce/);
});
