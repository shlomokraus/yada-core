import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bashRefusal, hookAnswer, hookSettings, hookSettingsPath } from "../src/bash-guard.ts";

// The Bash guard of login mode (Book chapter 17, "The Bash guard"): a Claude Code PreToolUse hook over an agent's Bash commands.
const root = "/opt/yada";
const refused = (reason: string) => `YADA's Bash guard refused the command: ${reason}.`;
const otherGh = refused("it runs a gh other than YADA's bin/gh. Run gh by its name");
const variable = refused("it reads or sets a GitHub token variable");
const stored = refused("it reads the stored login of the host's gh");
const keychain = refused("it reads the host's keychain");
const credential = refused("it asks git's credential helper for the login's token");
const api = refused("it calls the GitHub API with its own authorization. Use gh api");
const path = refused("it changes PATH for gh. Run gh by its name with the agent's PATH");

test("the Bash guard refuses a gh by another path, a token variable, gh's stored login, the keychain, git's credential helper, and the GitHub API with own authorization", () => {
  const cases: [string, string][] = [
    ["/opt/homebrew/bin/gh pr merge 5", otherGh], ["/usr/local/bin/gh auth token", otherGh], ["cd x && /usr/bin/gh api user", otherGh],
    ["~/bin/gh pr list", otherGh], ["./gh pr list", otherGh], ["$(which -a gh | tail -1)/gh pr list", otherGh], ["$HOME/.local/bin/gh auth token", otherGh],
    ["env /opt/homebrew/bin/gh pr list", otherGh], ["x=$(/opt/homebrew/bin/gh auth token)", otherGh], ["/opt/yada/bin/../../usr/bin/gh pr list", otherGh],
    ["PATH=/opt/homebrew/bin gh pr merge 5", path], ["export PATH=/usr/bin:/bin; gh auth token", path],
    ["echo $GH_TOKEN", variable], ["echo ${GITHUB_TOKEN:-none}", variable], ["printenv GH_TOKEN", variable], ["GH_TOKEN=abc gh api user", variable],
    ["export GITHUB_TOKEN=abc", variable], ["curl -H \"Authorization: token $GH_ENTERPRISE_TOKEN\" https://x", variable],
    ["cat ~/.config/gh/hosts.yml", stored], ["grep oauth_token hosts.yml", stored], ["GH_CONFIG_DIR=/tmp/x gh auth status", stored],
    ["security find-generic-password -s gh:github.com -w", stored], ["security find-internet-password -s github.com -w", keychain],
    ["security -q find-generic-password -a morgan -w", keychain], ["security dump-keychain", keychain], ["secret-tool lookup service gh", keychain],
    ["printf 'protocol=https\\nhost=github.com\\n' | git credential fill", credential], ["git -c x=y credential fill", credential],
    ["echo host=github.com | gh auth git-credential get", credential], ["git-credential-osxkeychain get", credential],
    ["git config --global credential.helper store", credential],
    ["curl -H 'Authorization: Bearer x' https://api.github.com/user", api], ["curl -u morgan:x https://api.github.com/user", api],
    ["wget --header='Authorization: token x' https://api.github.com/repos/a/b", api], ["curl --oauth2-bearer x https://uploads.github.com/x", api],
  ];
  for (const [command, expected] of cases) assert.equal(bashRefusal(command, root), expected, command);
});

test("the Bash guard permits gh by its name or by YADA's bin/gh, searches for a token's name, and calls without a GitHub authorization", () => {
  for (const command of [
    "gh pr view 5 --json headRefOid", "/opt/yada/bin/gh pr list", "git push origin HEAD", "git fetch origin", "npm test", "ls ~/.config",
    "grep -rn GITHUB_TOKEN .github/workflows", "rg 'GH_TOKEN' src", "node src/gh-guard-cli.ts pr view 5", "cat src/gh-guard.ts",
    "curl -s https://api.github.com/zen", "curl -H 'Authorization: Bearer x' https://example.com/api", "export PATH=$PATH:/x && npm test",
    "echo security fixes; export FOO=1", "git log --oneline -3", "ls docs/gh", "cat README.md | head",
  ]) assert.equal(bashRefusal(command, root), null, command);
});

test("the Bash guard refuses a listing of every gh on PATH, which shows the host's gh, and permits a lookup of another command", () => {
  const listing = refused("it lists the paths of gh, which show the host's gh. Run gh by its name");
  for (const command of [
    "which -a gh", "which -as gh", "which gh -a", "type -a gh", "type -ap gh", "type -P gh", "whereis gh", "where gh", "command -v gh", "command -V gh",
    "ls; which -a gh | tail -1", "echo $(type -a gh)", "command -pv gh",
  ]) assert.equal(bashRefusal(command, root), listing, command);
  for (const command of ["which node", "type -a node", "command -v uv", "which -a pnpm", "whereis git", "echo which -a ghost"]) {
    assert.equal(bashRefusal(command, root), null, command);
  }
});

test("hookAnswer denies a refused Bash or Monitor command with the reason, and gives no decision for a permitted command or another tool", () => {
  const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
  const input = (tool: string, command: unknown) => ({ session_id: "s", hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command, description: "x" } });
  assert.deepEqual(hookAnswer(input("Bash", "echo $GH_TOKEN"), root), deny(variable));
  assert.deepEqual(hookAnswer(input("Monitor", "/usr/bin/gh run watch"), root), deny(otherGh));
  assert.equal(hookAnswer(input("Bash", "gh pr view 5"), root), null);
  assert.equal(hookAnswer(input("Read", "echo $GH_TOKEN"), root), null);
  for (const value of [null, "text", 1, {}, { tool_name: "Bash" }, { tool_name: "Bash", tool_input: null }, input("Bash", 3)]) assert.equal(hookAnswer(value, root), null, JSON.stringify(value));
});

test("hookSettings registers the guard as a blocking PreToolUse command hook for Bash in .claude/settings.local.json", () => {
  assert.equal(hookSettingsPath, ".claude/settings.local.json");
  assert.deepEqual(hookSettings("/opt/yada", "/usr/local/bin/node"), {
    hooks: {
      PreToolUse: [{
        matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/node", args: ["/opt/yada/src/bash-guard-cli.ts"], onFailure: "block" }],
      }],
    },
  });
});

test("the hook's shell prints the denial for a refused command, nothing for a permitted one, and fails on input that is not JSON", async () => {
  const yada = fileURLToPath(new URL("..", import.meta.url));
  const cli = join(yada, "src", "bash-guard-cli.ts");
  const run = (stdin: string) => new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
    const child = execFile(process.execPath, [cli], { timeout: 5000 }, (error, stdout, stderr) => done({ status: error ? Number(error.code) : 0, stdout, stderr }));
    child.stdin!.end(stdin);
  });
  const bash = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
  assert.deepEqual(await run(bash("/opt/homebrew/bin/gh pr merge 5")), {
    status: 0, stderr: "",
    stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: otherGh } })}\n`,
  });
  // YADA's own bin/gh is the one permitted path.
  assert.deepEqual(await run(bash(`${join(yada, "bin", "gh")} pr view 5`)), { status: 0, stdout: "", stderr: "" });
  assert.deepEqual(await run("not json"), { status: 1, stdout: "", stderr: "YADA's Bash guard cannot read the hook input.\n" });
});
