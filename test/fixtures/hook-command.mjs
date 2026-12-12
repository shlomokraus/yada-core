// A small command for the tests of project hooks (Book chapter 22, "Hooks"). Arguments: a folder and a mode. It writes the folder's
// started file and its process ID at once, then its standard input to input.json. ok exits with 0, fail writes two lines to standard
// error and exits with 3, and sleep ignores SIGTERM and sleeps for 30 seconds.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [folder, mode] = process.argv.slice(2);
appendFileSync(join(folder, "started"), "started\n");
writeFileSync(join(folder, "pid"), String(process.pid));
if (mode === "sleep") {
  process.on("SIGTERM", () => {});
  setTimeout(() => {}, 30_000);
} else {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  writeFileSync(join(folder, "input.json"), Buffer.concat(chunks));
  if (mode === "fail") {
    process.stderr.write("first line\nthe last line\n\n");
    process.exitCode = 3;
  }
}
