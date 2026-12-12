import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The check command of the Auditor's report (#295, Book chapter 23): node src/audit-check-cli.ts <report.json> runs auditReport on the
// file. The Auditor runs it and changes its report until it passes.
const command = fileURLToPath(new URL("../src/audit-check-cli.ts", import.meta.url));
const check = (...args: string[]) => spawnSync(process.execPath, [command, ...args], { encoding: "utf8" });
const report = {
  version: 1, summary: "The Worker read files twice.",
  agents: [{ agentId: "agent-1", brief: "done", drift: "", time: [{ what: "Tests", ms: 1000, evidence: "Entry 3." }], wasted: [] }],
  promptFaults: [{ kind: "duplicate", file: "prompts/base.md", line: 12, text: "The rule." }],
  bottlenecks: [{ title: "Cause", evidence: "Step 1.", fix: { title: "Fix", body: "Change it.", kind: "bug", target: "yada" } }],
};

test("the check command passes a valid report, and names the first fault of a report that is not valid", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "yada-audit-check-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "report.json");
  await writeFile(file, JSON.stringify(report));
  const passed = check(file);
  assert.deepEqual([passed.status, passed.stdout, passed.stderr], [0, "report.json is valid.\n", ""]);
  // The fault of #1711: a time item without ms makes agents[0] not valid. Only the first fault shows.
  await writeFile(file, JSON.stringify({ ...report, agents: [{ ...report.agents[0], time: [{ what: "Tests", evidence: "" }] }], bottlenecks: "none" }));
  const failed = check(file);
  assert.deepEqual([failed.status, failed.stdout, failed.stderr], [1, "", "report.json has no valid agents[0].\n"]);
  await writeFile(file, "{");
  assert.deepEqual([check(file).status, check(file).stderr], [1, "report.json is not valid JSON.\n"]);
  // A file that cannot be read, and a call without exactly one file, fail too.
  const missing = check(join(directory, "none.json"));
  assert.deepEqual([missing.status, missing.stderr], [1, `Cannot read ${join(directory, "none.json")}.\n`]);
  for (const args of [[], [file, file]]) {
    const usage = check(...args);
    assert.deepEqual([usage.status, usage.stderr], [1, "Usage: node src/audit-check-cli.ts <report.json>\n"]);
  }
});
