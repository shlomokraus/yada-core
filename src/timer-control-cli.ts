import { darwinTable, procTable, runStatus, runStop } from "./timer-control-runner.ts";
import { runCommand } from "./timer-runner.ts";

// The entry point of npm run timer:status and npm run timer:stop: `node src/timer-control-cli.ts status|stop` in the checkout whose
// loop it reports or stops. npm runs it in the checkout's root. Neither command takes further arguments.

const [command, ...rest] = process.argv.slice(2);
if (command !== "status" && command !== "stop") {
  console.error("Usage: node src/timer-control-cli.ts status|stop");
  process.exit(1);
}
if (rest.length > 0) {
  console.error(`Usage: npm run timer:${command}`);
  process.exit(1);
}

const checkout = process.cwd();
// Linux reads /proc. macOS has none: it reads lsof and ps, in the C locale so that ps prints its start time in one form.
const table = process.platform === "darwin"
  ? darwinTable((file, args) => runCommand(file, args, { env: { ...process.env, LC_ALL: "C" }, timeoutMs: 30_000 }))
  : procTable();
const report = command === "status"
  ? await runStatus({ checkout, table })
  : await runStop({
    checkout, table, now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    kill: (pid, signal) => { process.kill(pid, signal); },
  });
process.stdout.write(report.stdout);
process.stderr.write(report.stderr);
process.exitCode = report.exitStatus;
