import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

// The host's tools (Book chapter 21): before a creation, hub mode finds each command that the project lists in dispatch.tools on the
// host's PATH, so that the agent's PATH holds its folder. YADA knows no tool paths of its own.

// The folder of each command: the first absolute PATH folder that holds an executable file of its name. The first command that no
// folder holds fails, as "<command> is not on this host."
export async function findCommands(commands: readonly string[], path: string): Promise<Readonly<Record<string, string>>> {
  const folders = path.split(":").filter((folder) => isAbsolute(folder));
  const found: Record<string, string> = {};
  for (const command of commands) {
    let folder: string | undefined;
    for (const candidate of folders) {
      if (await executable(join(candidate, command))) {
        folder = candidate;
        break;
      }
    }
    if (folder === undefined) throw new Error(`${command} is not on this host.`);
    found[command] = folder;
  }
  return found;
}

async function executable(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile() && await access(file, constants.X_OK).then(() => true, () => false);
  } catch {
    return false;
  }
}
