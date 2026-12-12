import { fileURLToPath } from "node:url";
import { hookAnswer } from "./bash-guard.ts";

// The shell of the Bash guard (Book chapter 17, "The Bash guard"): Claude Code runs it as a PreToolUse hook with the tool call's JSON
// on stdin. It prints a denial for a refused command and nothing otherwise, and exits with status 0. Input that is not JSON gives
// status 1, which blocks the command, because the hook is registered with onFailure "block".

const root = fileURLToPath(new URL("..", import.meta.url));
let text = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) text += chunk;
try {
  const answer = hookAnswer(JSON.parse(text), root);
  if (answer !== null) process.stdout.write(`${JSON.stringify(answer)}\n`);
} catch {
  process.stderr.write("YADA's Bash guard cannot read the hook input.\n");
  process.exitCode = 1;
}
