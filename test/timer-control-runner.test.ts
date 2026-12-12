import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// The shell of npm run timer:status and npm run timer:stop (#26, plan C-8, C-9): the /proc reads against a small fake tree, the
// stop's signal and wait with a fake kill and clock, the commands against a real stub loop in a temporary checkout, and the usage.

const runner = () => import("../src/timer-control-runner.ts");
const controlCli = fileURLToPath(new URL("../src/timer-control-cli.ts", import.meta.url));
const lockModule = new URL("../src/lock.ts", import.meta.url).href;
const packageJson = fileURLToPath(new URL("../package.json", import.meta.url));

async function temporary(t: TestContext, prefix: string) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await chmod(directory, 0o700).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

// A stat line whose comm holds a space and a parenthesis, as /proc allows. startTime is field 22, the state field 3.
const statLine = (pid: number, state: string, startTime: string) =>
  `${pid} (node (x) y) ${state} 1 ${pid} 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${startTime} 100 10 18446744073709551615\n`;
const lockLine = "lock:\t1: FLOCK  ADVISORY  WRITE 99999 08:11:2945449 0 EOF\n";

type FakeProcess = { pid: number; argv: string[]; cwd: string; fds: Record<string, { target: string; locked: boolean }>; state?: string; startTime?: string };
async function fakeProc(root: string, processes: FakeProcess[]) {
  for (const process of processes) {
    const base = join(root, String(process.pid));
    await mkdir(join(base, "fd"), { recursive: true });
    await mkdir(join(base, "fdinfo"), { recursive: true });
    await writeFile(join(base, "cmdline"), process.argv.map((arg) => `${arg}\0`).join(""));
    await symlink(process.cwd, join(base, "cwd"));
    await writeFile(join(base, "stat"), statLine(process.pid, process.state ?? "S", process.startTime ?? "777"));
    for (const [fd, { target, locked }] of Object.entries(process.fds)) {
      await symlink(target, join(base, "fd", fd));
      await writeFile(join(base, "fdinfo", fd), `pos:\t0\nflags:\t02402002\nmnt_id:\t33\nino:\t1\n${locked ? lockLine : ""}`);
    }
  }
}

async function fakeCheckout(t: TestContext) {
  const directory = await temporary(t, "yada-control-");
  const checkout = join(directory, "checkout");
  const lock = join(checkout, ".yada", "locks", "timer.loop.lock");
  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, "");
  await writeFile(join(directory, "other.lock"), "");
  const proc = join(directory, "proc");
  await mkdir(proc);
  return { directory, checkout, lock, proc };
}

test("the scan holds only the processes with a descriptor on the loop lock's inode, with their lock line, argv, cwd, and stat", async (t) => {
  const { scanLock } = await runner();
  const { directory, checkout, lock, proc } = await fakeCheckout(t);
  await fakeProc(proc, [
    { pid: 4100, argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, fds: { 0: { target: "/dev/null", locked: false }, 20: { target: lock, locked: true } } },
    { pid: 4200, argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, fds: { 21: { target: lock, locked: false } }, state: "R", startTime: "800" },
    { pid: 4300, argv: ["bash", "-c", "src/timer-loop-cli.ts"], cwd: checkout, fds: { 3: { target: join(directory, "other.lock"), locked: true } } },
    { pid: 4400, argv: ["node"], cwd: checkout, fds: { 5: { target: join(directory, "gone"), locked: false } } },
  ]);
  await mkdir(join(proc, "self"));
  await mkdir(join(proc, "4500"));
  assert.deepEqual(await scanLock(lock, proc), {
    kind: "rows",
    rows: [
      { pid: 4100, startTime: "777", state: "S", argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, locked: true },
      { pid: 4200, startTime: "800", state: "R", argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, locked: false },
    ],
  });
});

test("the scan skips a process whose descriptors it may not read, and reports a missing lock file", async (t) => {
  const { scanLock } = await runner();
  const { checkout, lock, proc } = await fakeCheckout(t);
  await fakeProc(proc, [
    { pid: 4100, argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, fds: { 20: { target: lock, locked: true } } },
    { pid: 4200, argv: ["node", "x"], cwd: checkout, fds: { 20: { target: lock, locked: true } } },
  ]);
  await chmod(join(proc, "4200", "fd"), 0o000);
  let scan;
  try {
    scan = await scanLock(lock, proc);
  } finally {
    await chmod(join(proc, "4200", "fd"), 0o700);
  }
  assert.deepEqual(scan.kind === "rows" ? scan.rows.map((row) => row.pid) : scan, [4100]);
  assert.deepEqual(await scanLock(join(checkout, "missing.lock"), proc), { kind: "missing" });
  assert.equal((await scanLock(lock, join(checkout, "no-proc"))).kind, "error");
});

test("the recheck reads one pid again, and nothing for a pid that is gone", async (t) => {
  const { recheck } = await runner();
  const { checkout, lock, proc } = await fakeCheckout(t);
  await fakeProc(proc, [{ pid: 4100, argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, fds: { 20: { target: lock, locked: true } } }]);
  assert.deepEqual(await recheck(lock, 4100, proc), { pid: 4100, startTime: "777", state: "S", argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, locked: true });
  assert.equal(await recheck(lock, 4999, proc), null);
});

async function stopWith(t: TestContext, kill: (pid: number, signal: string, proc: string) => Promise<void> | void) {
  const { runStop } = await runner();
  const { checkout, lock, proc } = await fakeCheckout(t);
  await fakeProc(proc, [
    { pid: 4100, argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, fds: { 20: { target: lock, locked: true } } },
    { pid: 4101, argv: ["bash", "-c", "npm run timer:stop # src/timer-loop-cli.ts"], cwd: checkout, fds: {} },
  ]);
  let clock = 1_000;
  const signals: Array<[number, string]> = [];
  const report = await runStop({
    checkout, proc, now: () => clock, sleep: async (ms: number) => { clock += ms; },
    kill: async (pid: number, signal: string) => { signals.push([pid, signal]); await kill(pid, signal, proc); },
  });
  return { report, signals, clock };
}

test("stop sends SIGTERM to the loop alone and reports it once its /proc entry is gone", async (t) => {
  const { report, signals } = await stopWith(t, async (pid, _signal, proc) => { await rm(join(proc, String(pid)), { recursive: true }); });
  assert.deepEqual(report, { stdout: "Loop stopped: pid 4100.\n", stderr: "", exitStatus: 0 });
  assert.deepEqual(signals, [[4100, "SIGTERM"]]);
});

test("stop waits 30 s for a loop that does not end, reports it with exit status 1, and sends nothing else", async (t) => {
  const { report, signals, clock } = await stopWith(t, () => {});
  assert.deepEqual(report, { stdout: "", stderr: "The loop (pid 4100) did not end within 30 s.\n", exitStatus: 1 });
  assert.deepEqual(signals, [[4100, "SIGTERM"]]);
  assert.equal(clock, 31_000);
});

test("stop treats ESRCH as a loop that already ended", async (t) => {
  const { report } = await stopWith(t, () => { throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }); });
  assert.deepEqual(report, { stdout: "No loop runs.\n", stderr: "", exitStatus: 0 });
});

test("the status prints the newest log's last line, and none without a log", async (t) => {
  const { runStatus } = await runner();
  const { checkout, lock, proc } = await fakeCheckout(t);
  await fakeProc(proc, [{ pid: 4100, argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, fds: { 20: { target: lock, locked: true } } }]);
  assert.deepEqual(await runStatus({ checkout, proc }), { stdout: "Loop running: pid 4100.\nLast log line: none.\n", stderr: "", exitStatus: 0 });
  const logs = join(checkout, ".yada", "logs");
  await mkdir(logs, { recursive: true });
  await writeFile(join(logs, "timer-2026-10-24.log"), "old\n");
  // A long last line spans more than one read from the file's end.
  const long = `| ${"x".repeat(200_000)}`;
  await writeFile(join(logs, "timer-2026-10-25.log"), `${"y".repeat(100_000)}\nfirst\n${long}\n\n`);
  assert.deepEqual(await runStatus({ checkout, proc }), { stdout: `Loop running: pid 4100.\nLast log line: ${long}\n`, stderr: "", exitStatus: 0 });
  await writeFile(join(logs, "timer-2026-10-25.log"), "");
  assert.deepEqual(await runStatus({ checkout, proc }), { stdout: "Loop running: pid 4100.\nLast log line: none.\n", stderr: "", exitStatus: 0 });
  await rm(join(proc, "4100"), { recursive: true });
  assert.deepEqual(await runStatus({ checkout, proc }), { stdout: "No loop runs.\nLast log line: none.\n", stderr: "", exitStatus: 3 });
});

// The macOS process table (#macos): lsof lists the processes with a descriptor on the lock file, ps gives the start time, the state,
// and the arguments of each, and lsof its working directory. lsof shows no flock lock, so a probe with F_GETLK tells whether any
// process holds the lock, and each process with a descriptor counts as locked while it is held.
type Call = Readonly<{ file: string; args: readonly string[] }>;
function fakeRun(answers: (call: Call) => { status: number; stdout: string } | undefined) {
  const calls: Call[] = [];
  const run = async (file: string, args: readonly string[]) => {
    calls.push({ file, args });
    const answer = answers({ file, args });
    return answer ? { ...answer, stderr: "" } : { status: 1, stdout: "", stderr: "unexpected" };
  };
  return { calls, run };
}
const psLine = (start: string, state: string, command: string) => ({ status: 0, stdout: `${start} ${state}    ${command}\n` });
function darwinAnswers(lock: string, checkout: string, held: boolean, processes: Record<number, { command: string; state?: string; start?: string; cwd?: string } | null>) {
  return (call: Call) => {
    if (call.file === "perl") return call.args.at(-1) === lock ? { status: 0, stdout: held ? "held\n" : "free\n" } : undefined;
    if (call.file === "lsof" && call.args[0] === "-t") {
      const pids = Object.keys(processes);
      return pids.length === 0 ? { status: 1, stdout: "" } : { status: 0, stdout: `${pids.join("\n")}\n` };
    }
    const pid = Number(call.args[call.args.indexOf("-p") + 1]);
    const process = processes[pid];
    if (!process) return { status: 1, stdout: "" };
    if (call.file === "ps") return psLine(process.start ?? "Mon Nov  2 10:07:00 2026", process.state ?? "Ss", process.command);
    if (call.file === "lsof") return { status: 0, stdout: `p${pid}\nfcwd\nn${process.cwd ?? checkout}\n` };
    return undefined;
  };
}

test("on macOS the scan reads lsof and ps, and counts every process with a descriptor as locked only while the probe finds the lock held", async (t) => {
  const { darwinTable } = await runner() as any;
  const { checkout, lock } = await fakeCheckout(t);
  const processes = { 4100: { command: "node src/timer-loop-cli.ts" }, 4300: { command: "perl -e x", state: "R", start: "Mon Nov 23 10:07:00 2026", cwd: "/" } };
  const held = fakeRun(darwinAnswers(lock, checkout, true, processes));
  assert.deepEqual(await darwinTable(held.run).scan(lock), {
    kind: "rows",
    rows: [
      { pid: 4100, startTime: "Mon Nov 2 10:07:00 2026", state: "S", argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, locked: true },
      { pid: 4300, startTime: "Mon Nov 23 10:07:00 2026", state: "R", argv: ["perl", "-e", "x"], cwd: "/", locked: true },
    ],
  });
  assert.deepEqual(held.calls.slice(0, 2).map((call) => [call.file, call.args[0]]), [["perl", "-MFcntl=F_GETLK,F_WRLCK,F_UNLCK,SEEK_SET"], ["lsof", "-t"]]);
  const free = fakeRun(darwinAnswers(lock, checkout, false, { 4100: processes[4100] }));
  assert.deepEqual(await darwinTable(free.run).scan(lock), {
    kind: "rows", rows: [{ pid: 4100, startTime: "Mon Nov 2 10:07:00 2026", state: "S", argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, locked: false }],
  });
  // A process that ends between lsof and ps is skipped.
  const gone = fakeRun(darwinAnswers(lock, checkout, true, { 4100: processes[4100], 4200: null }));
  assert.deepEqual(((await darwinTable(gone.run).scan(lock)) as any).rows.map((row: any) => row.pid), [4100]);
  assert.deepEqual(await darwinTable(fakeRun(darwinAnswers(lock, checkout, false, {})).run).scan(lock), { kind: "rows", rows: [] });
  assert.deepEqual(await darwinTable(held.run).scan(join(checkout, "missing.lock")), { kind: "missing" });
  const broken = fakeRun((call) => call.file === "perl" ? { status: 2, stdout: "" } : undefined);
  assert.equal((await darwinTable(broken.run).scan(lock)).kind, "error");
});

test("on macOS the recheck reads one pid again, and the poll gives its start time and state, or nothing once it is gone", async (t) => {
  const { darwinTable } = await runner() as any;
  const { checkout, lock } = await fakeCheckout(t);
  const table = darwinTable(fakeRun(darwinAnswers(lock, checkout, true, { 4100: { command: "node src/timer-loop-cli.ts", state: "Z" } })).run);
  assert.deepEqual(await table.recheck(lock, 4100), { pid: 4100, startTime: "Mon Nov 2 10:07:00 2026", state: "Z", argv: ["node", "src/timer-loop-cli.ts"], cwd: checkout, locked: true });
  assert.equal(await table.recheck(lock, 4999), null);
  assert.deepEqual(await table.poll(4100), { startTime: "Mon Nov 2 10:07:00 2026", state: "Z" });
  assert.equal(await table.poll(4999), null);
});

test("stop and status take a process table, and stop on macOS signals the loop alone and ends when ps no longer shows it", async (t) => {
  const { darwinTable, runStatus, runStop } = await runner() as any;
  const { checkout, lock } = await fakeCheckout(t);
  const processes: Record<number, { command: string } | null> = { 4100: { command: "node src/timer-loop-cli.ts" }, 4101: { command: "bash -c npm run timer:stop # src/timer-loop-cli.ts" } };
  const table = darwinTable(fakeRun(darwinAnswers(lock, checkout, true, processes)).run);
  assert.deepEqual(await runStatus({ checkout, table }), { stdout: "Loop running: pid 4100.\nLast log line: none.\n", stderr: "", exitStatus: 0 });
  let clock = 1_000;
  const signals: Array<[number, string]> = [];
  const report = await runStop({
    checkout, table, now: () => clock, sleep: async (ms: number) => { clock += ms; },
    kill: (pid: number, signal: string) => { signals.push([pid, signal]); processes[pid] = null; },
  });
  assert.deepEqual(report, { stdout: "Loop stopped: pid 4100.\n", stderr: "", exitStatus: 0 });
  assert.deepEqual(signals, [[4100, "SIGTERM"]]);
});

// A stub loop in a temporary checkout: it takes the loop lock as the loop does, starts a detached child in its own process group
// as a round, prints that child's pid, and exits on SIGTERM. The commands find it through the real /proc.
async function stubLoop(t: TestContext) {
  const checkout = await temporary(t, "yada-control-checkout-");
  await mkdir(join(checkout, "src"));
  await mkdir(join(checkout, ".yada", "logs"), { recursive: true });
  await writeFile(join(checkout, ".yada", "logs", "timer-2026-10-25.log"), "yada-timer-loop: 2026-10-25T16:00:00.000Z Round 1 started.\n");
  await writeFile(join(checkout, "src", "timer-loop-cli.ts"), [
    'import { spawn } from "node:child_process";',
    `import { acquireProjectLock } from ${JSON.stringify(lockModule)};`,
    'const lock = await acquireProjectLock(".yada/locks/timer.loop.lock");',
    'if (!lock) process.exit(0);',
    'const round = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });',
    'round.unref();',
    'process.on("SIGTERM", () => process.exit(0));',
    'process.stdout.write(`ready ${round.pid}\\n`);',
    'setInterval(() => {}, 1000);',
  ].join("\n"));
  const loop = spawn(process.execPath, ["src/timer-loop-cli.ts"], { cwd: checkout, stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((done) => loop.once("exit", done));
  t.after(() => { if (loop.exitCode === null && loop.signalCode === null) loop.kill("SIGKILL"); });
  const round = await new Promise<number>((done, fail) => {
    let output = "";
    loop.stdout.on("data", (chunk) => {
      output += chunk;
      const match = /ready (\d+)\n/.exec(output);
      if (match) done(Number(match[1]));
    });
    loop.once("exit", () => fail(new Error(`The stub loop exited: ${output}`)));
  });
  t.after(() => { try { process.kill(round, "SIGKILL"); } catch {} });
  return { checkout, loop, round, exited };
}

type Run = { status: number; stdout: string; stderr: string };
// Runs the command from a bash wrapper whose own command line contains src/timer-loop-cli.ts. The wrapper prints a line after it.
function fromWrapper(checkout: string, args: string[]): Promise<Run> {
  const script = '"$0" "$@"; status=$?; echo "wrapper alive after src/timer-loop-cli.ts"; exit $status';
  return new Promise((done) => {
    execFile("bash", ["-c", script, process.execPath, controlCli, ...args], { cwd: checkout, timeout: 40_000 }, (error, stdout, stderr) => {
      done({ status: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("the commands find a real loop by its lock, stop only it from a shell that names the loop, and leave its round running", async (t) => {
  const { checkout, loop, round, exited } = await stubLoop(t);
  const line = "Last log line: yada-timer-loop: 2026-10-25T16:00:00.000Z Round 1 started.\n";
  assert.deepEqual(await fromWrapper(checkout, ["status"]), { status: 0, stdout: `Loop running: pid ${loop.pid}.\n${line}wrapper alive after src/timer-loop-cli.ts\n`, stderr: "" });
  assert.deepEqual(await fromWrapper(checkout, ["stop"]), { status: 0, stdout: `Loop stopped: pid ${loop.pid}.\nwrapper alive after src/timer-loop-cli.ts\n`, stderr: "" });
  await exited;
  assert.equal(loop.signalCode, null);
  assert.equal(loop.exitCode, 0);
  assert.equal(alive(round), true);
  assert.deepEqual(await fromWrapper(checkout, ["status"]), { status: 3, stdout: `No loop runs.\n${line}wrapper alive after src/timer-loop-cli.ts\n`, stderr: "" });
  assert.deepEqual(await fromWrapper(checkout, ["stop"]), { status: 0, stdout: "No loop runs.\nwrapper alive after src/timer-loop-cli.ts\n", stderr: "" });
});

test("either command with an argument prints its usage line, exits 1, and signals nothing", async (t) => {
  const { checkout, loop } = await stubLoop(t);
  const wrapper = "wrapper alive after src/timer-loop-cli.ts\n";
  assert.deepEqual(await fromWrapper(checkout, ["status", "now"]), { status: 1, stdout: wrapper, stderr: "Usage: npm run timer:status\n" });
  assert.deepEqual(await fromWrapper(checkout, ["stop", "--force"]), { status: 1, stdout: wrapper, stderr: "Usage: npm run timer:stop\n" });
  assert.deepEqual(await fromWrapper(checkout, []), { status: 1, stdout: wrapper, stderr: "Usage: node src/timer-control-cli.ts status|stop\n" });
  assert.deepEqual(await fromWrapper(checkout, ["start"]), { status: 1, stdout: wrapper, stderr: "Usage: node src/timer-control-cli.ts status|stop\n" });
  assert.equal(alive(loop.pid!), true);
});

test("npm run timer:status and npm run timer:stop run the control command", async () => {
  const { scripts } = JSON.parse(await readFile(packageJson, "utf8"));
  assert.equal(scripts["timer:status"], "node src/timer-control-cli.ts status");
  assert.equal(scripts["timer:stop"], "node src/timer-control-cli.ts stop");
});
