import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireProjectLock } from "../src/lock.ts";

test("the lock stays with its file descriptor and can be reacquired after close", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "yada-lock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "locks", "one.lock");
  const first = await acquireProjectLock(path);
  assert.ok(first);
  t.after(() => first.close());
  const original = await stat(path);
  assert.equal(await acquireProjectLock(path), null);

  await first.close();
  const next = await acquireProjectLock(path);
  assert.ok(next);
  t.after(() => next.close());
  assert.equal((await stat(path)).ino, original.ino, "The lock file must not be unlinked or replaced.");
});

test("the lock helper is util-linux flock on Linux and the flock(2) call of perl on macOS, both on descriptor 3 with exit status 75 on a conflict", async () => {
  const { lockHelper } = await import("../src/lock.ts");
  assert.deepEqual(lockHelper("linux"), { file: "flock", args: ["--exclusive", "--nonblock", "--conflict-exit-code", "75", "3"] });
  const darwin = lockHelper("darwin");
  assert.equal(darwin.file, "perl");
  const script = darwin.args.join(" ");
  for (const part of ['"+<&=", 3', "LOCK_EX | LOCK_NB", "exit 75 if $!{EWOULDBLOCK}"]) assert.ok(script.includes(part), part);
});
