import { spawnSync } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

// The helper that locks the open file description on its inherited descriptor 3 with flock(2), nonblocking and exclusive, and
// exits with status 75 when another description holds the lock. On Linux it is util-linux flock. macOS has no flock command,
// so there the system perl calls flock(2) on descriptor 3, which BSD also ties to the open file description.
export type LockHelper = Readonly<{ file: string; args: readonly string[] }>;

const perlFlock = 'open(my $lock, "+<&=", 3) or die "Cannot open descriptor 3: $!\\n"; '
  + 'exit 0 if flock($lock, LOCK_EX | LOCK_NB); exit 75 if $!{EWOULDBLOCK}; die "flock: $!\\n";';

export function lockHelper(platform: NodeJS.Platform): LockHelper {
  if (platform === "darwin") return { file: "perl", args: ["-MFcntl=:flock", "-e", perlFlock] };
  return { file: "flock", args: ["--exclusive", "--nonblock", "--conflict-exit-code", "75", "3"] };
}

// The parent retains the open file description locked by the helper on inherited fd 3.
// Closing this handle (or exiting) releases the lock. Never unlink the lock file:
// another process could otherwise lock a new inode while this one is still held.
export async function acquireProjectLock(path: string, helper: LockHelper = lockHelper(process.platform)): Promise<FileHandle | null> {
  await mkdir(dirname(path), { recursive: true });
  const handle = await open(path, "a+", 0o600);
  let acquired = false;
  try {
    const result = spawnSync(helper.file, helper.args, {
      stdio: ["ignore", "pipe", "pipe", handle.fd],
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    if (result.status === 75) return null;
    if (result.status !== 0) {
      throw new Error(result.stderr.trim() || `${helper.file} failed (${result.signal ?? result.status}).`);
    }
    acquired = true;
    return handle;
  } finally {
    if (!acquired) await handle.close();
  }
}
