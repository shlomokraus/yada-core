import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Run one real shared assertion in a tree without any downstream pack. A green process without a matching test is not a pass.
const root = fileURLToPath(new URL("..", import.meta.url));
async function checkPackFree(testModule: string, namePrefix: string): Promise<void> {
  const tree = await mkdtemp(join(tmpdir(), "core-pack-free-"));
  try {
    const paths = ["package.json", "src", testModule, ...(testModule === "test/config-example.test.ts" ? ["book/3-current-state.md", "projects/example/config.json"] : [])];
    for (const path of paths) {
      await mkdir(dirname(join(tree, path)), { recursive: true });
      await cp(join(root, path), join(tree, path), { recursive: true });
    }
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=^${namePrefix}`, testModule],
      { cwd: tree, env, encoding: "utf8", timeout: 30_000 });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.ifError(result.error);
    assert.equal(result.status, 0, output);
    const selected = result.stdout.split("\n").filter((line) => /^ok \d+ - /.test(line) && line.replace(/^ok \d+ - /, "").startsWith(namePrefix));
    assert.equal(selected.length, 1, output);
    assert.doesNotMatch(selected[0], /#\s*(SKIP|TODO)\b/i, output);
    assert.match(result.stdout, /^# pass 1$/m, output);
    for (const label of ["fail", "cancelled", "skipped", "todo"]) assert.match(result.stdout, new RegExp(`^# ${label} 0$`, "m"), output);
  } finally {
    await rm(tree, { recursive: true, force: true });
  }
}

test(
  "the generic rolePrompt behavior runs and passes in a pack-free core tree",
  async () => {
    await checkPackFree("test/role-prompt.test.ts", "rolePrompt fills each placeholder");
  },
);

test(
  "the Book configuration example comparison runs and passes in a pack-free core tree",
  async () => {
    await checkPackFree("test/config-example.test.ts", "the configuration example in Book chapter 3");
  },
);
