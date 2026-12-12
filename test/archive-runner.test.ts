import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

// The stack stop of the archive stage (issue #294) in a real directory, with small shell commands in place of the project's stop
// command. The module loads inside the tests, as it did while they were marked todo.
const runner = async () => await import("../src/archive-runner.ts") as Record<string, any>;

async function worktree(t: TestContext, marked: boolean) {
  const directory = await mkdtemp(join(tmpdir(), "yada-stack-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  if (marked) await writeFile(join(directory, ".env"), "STACK_ID=3\n");
  return directory;
}

test("a stack stop runs the stop command in the worktree only when its marker exists, and a dry run plans it", async (t) => {
  const { stopStack } = await runner();
  const stop = ["sh", "-c", "pwd > stopped"];
  const marked = await worktree(t, true);
  assert.deepEqual(await stopStack(marked, { marker: ".env", stop }, "send"), { type: "StackStopped", directory: marked, result: "stopped" });
  assert.equal((await readFile(join(marked, "stopped"), "utf8")).trim(), marked);
  const plain = await worktree(t, false);
  assert.deepEqual(await stopStack(plain, { marker: ".env", stop }, "send"), { type: "StackStopped", directory: plain, result: "absent" });
  await assert.rejects(readFile(join(plain, "stopped")));
  const planned = await worktree(t, true);
  assert.deepEqual(await stopStack(planned, { marker: ".env", stop }, "plan"), { type: "StackStopped", directory: planned, result: "planned" });
  await assert.rejects(readFile(join(planned, "stopped")));
});

test("a stop command that fails or cannot start gives its reason with the first line of its error output", async (t) => {
  const { stopStack } = await runner();
  const marked = await worktree(t, true);
  assert.deepEqual(await stopStack(marked, { marker: ".env", stop: ["sh", "-c", "echo STACK_STOP_FAILED >&2; echo more >&2; exit 1"] }, "send"), {
    type: "StackStopFailed", directory: marked, reason: `The stack stop sh -c echo STACK_STOP_FAILED >&2; echo more >&2; exit 1 in ${marked} failed: STACK_STOP_FAILED`,
  });
  const missing = await stopStack(marked, { marker: ".env", stop: ["yada-no-such-command"] }, "send");
  assert.equal(missing.type, "StackStopFailed");
  assert.match(missing.reason, new RegExp(`^The stack stop yada-no-such-command in ${marked} failed: .*ENOENT`));
});
