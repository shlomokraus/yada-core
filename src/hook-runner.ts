import { spawn } from "node:child_process";

// The run of a project hook's command (Book chapter 22, "Hooks"): YADA starts run[0] with the other items as its arguments, without a
// shell, in the directory cwd, with the environment of the pass, writes the input text to its standard input, and closes it. A command
// that does not end within its timeout gets SIGTERM, and SIGKILL 2 seconds later, each for its process group. The run keeps at most the
// last 4,000 characters of each output stream.

// What the command did: its exit status or the signal that ended it, whether it ran past its timeout, or the error that kept it from
// starting, and the kept end of its standard error.
export type HookExit = Readonly<{ status: number | null; signal: string | null; timedOut: boolean; error: string | null; stderr: string }>;
// The effect that runs one hook command. The tests can give another one.
export type HookRunner = (command: Readonly<{ run: readonly string[]; input: string; timeoutSeconds: number; cwd: string }>) => Promise<HookExit>;

const kept = 4_000;
const killAfterMs = 2_000;

export const runHookCommand: HookRunner = ({ run, input, timeoutSeconds, cwd }) => new Promise((resolve) => {
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let error: string | null = null;
  let settled = false;
  let killer: NodeJS.Timeout | undefined;
  const [file, ...args] = run;
  // A group of its own, so that the timeout ends each process that the command started.
  const child = spawn(file, args, { cwd, env: process.env, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const signal = (name: NodeJS.Signals) => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, name);
    } catch {
      // The group has ended.
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    signal("SIGTERM");
    killer = setTimeout(() => signal("SIGKILL"), killAfterMs);
  }, timeoutSeconds * 1_000);
  const finish = (status: number | null, ended: string | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (killer) clearTimeout(killer);
    resolve({ status, signal: ended, timedOut, error, stderr });
  };
  child.stdout.on("data", (chunk: Buffer) => { stdout = (stdout + chunk.toString("utf8")).slice(-kept); });
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-kept); });
  // A command that ends without reading its input closes the pipe: that is no error of the run.
  child.stdin.on("error", () => {});
  child.on("error", (cause) => {
    error = cause.message;
    // A command that did not start gives no close event.
    if (child.pid === undefined) finish(null, null);
  });
  child.on("close", (status, ended) => finish(status, ended));
  child.stdin.end(input);
});

// The reason why a hook run failed, or null when its command exited with 0 within its timeout: the hook, the exit status, the signal, the
// timeout in seconds, or the start error, then the last non-empty line of its standard error, cut to 300 characters.
export function hookFailure(name: string, timeoutSeconds: number, exit: HookExit): string | null {
  if (exit.error === null && !exit.timedOut && exit.status === 0) return null;
  const cause = exit.timedOut ? `did not end within ${timeoutSeconds} seconds`
    : exit.error !== null ? `could not start: ${exit.error}`
    : exit.status !== null ? `exited with status ${exit.status}` : `ended by signal ${exit.signal}`;
  const line = exit.stderr.split(/\r?\n/).map((text) => text.trim()).filter((text) => text !== "").at(-1);
  return `The hook ${name} ${cause}${line === undefined ? "" : `: ${line.slice(0, 300)}`}`;
}
