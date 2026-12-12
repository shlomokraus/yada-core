import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

// The host's tools (Book chapter 21): the folder of each command that a project lists, from the host's PATH. The module loads inside the
// tests, as it did while they were marked todo.
const tools = () => import("../src/host-tools.ts") as Promise<Record<string, any>>;

// Three folders: one and two each hold an executable git, two also an executable corepack, a file named pnpm without the execute bit,
// and a folder named node.
async function folders(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "yada-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [one, two, three] = ["one", "two", "three"].map((name) => join(root, name));
  for (const folder of [one, two, three]) await mkdir(folder);
  const command = async (folder: string, name: string, mode = 0o755) => {
    await writeFile(join(folder, name), "#!/bin/sh\n");
    await chmod(join(folder, name), mode);
  };
  await command(one, "git");
  await command(two, "git");
  await command(two, "corepack");
  await command(two, "pnpm", 0o644);
  await mkdir(join(two, "node"));
  return { one, two, three };
}

test("findCommands gives the folder of each listed command: the first PATH folder with an executable file of its name", async (t) => {
  const { findCommands } = await tools();
  const { one, two, three } = await folders(t);
  const path = [three, one, two].join(":");
  assert.deepEqual(await findCommands(["git", "corepack"], path), { git: one, corepack: two });
  assert.deepEqual(await findCommands([], path), {});
  // Empty and relative PATH entries are not searched.
  assert.deepEqual(await findCommands(["git"], `:.:relative:${two}`), { git: two });
});

test("findCommands names the first listed command that the host's PATH does not hold", async (t) => {
  const { findCommands } = await tools();
  const { one, two } = await folders(t);
  const path = [one, two].join(":");
  await assert.rejects(findCommands(["git", "pnpm", "corepack"], path), { message: "pnpm is not on this host." });
  await assert.rejects(findCommands(["node"], path), { message: "node is not on this host." });
  await assert.rejects(findCommands(["git"], ""), { message: "git is not on this host." });
});
