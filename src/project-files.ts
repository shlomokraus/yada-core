import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

// The files of one project (Book chapter 3, "The local override"): the tracked policy projects/<name>/config.json, and the host's local
// override projects/<name>/config.local.json. Every entry point that loads a project reads it here: the Tracker, the timer and its
// hooks, the token command, and the agent command. The read has three outcomes:
// - missing: no directory entry exists at either path. A broken symbolic link is an entry. Only this outcome keeps the behavior of a
//   project without a configuration.
// - unreadable: config.json exists but cannot be read (for example a directory, or no read permission), or config.local.json exists
//   without config.json. A broken symbolic link at either path is present. The reason names the paths only, never file content.
//   Each entry point fails closed on it.
// - read: the text of config.json, and localOverride: absent without the local file, and null when it exists but cannot be read.
export type ProjectFiles =
  | Readonly<{ status: "missing" }>
  | Readonly<{ status: "unreadable"; reason: string }>
  | Readonly<{ status: "read"; contents: string; localOverride?: string | null }>;

// The text of one configuration file, or why there is none: absent when no directory entry exists at the path, or unreadable when an
// entry exists but its read fails. readFile also fails with ENOENT for a symbolic link whose target is gone. Such a link is present, so
// after an ENOENT the entry itself is checked with lstat, which does not follow the link. Only a missing entry is absent.
export type FileRead = Readonly<{ status: "read"; text: string }> | Readonly<{ status: "absent" | "unreadable" }>;

export async function readConfigFile(path: string): Promise<FileRead> {
  try {
    return { status: "read", text: await readFile(path, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { status: "unreadable" };
    return lstat(path).then(() => ({ status: "unreadable" as const }), (missing) =>
      ({ status: (missing as NodeJS.ErrnoException).code === "ENOENT" ? "absent" as const : "unreadable" as const }));
  }
}

export async function readProjectFiles(projects: string, projectName: string): Promise<ProjectFiles> {
  const directory = join(projects, projectName);
  const policy = `projects/${projectName}/config.json`;
  const local = `projects/${projectName}/config.local.json`;
  const localRead = await readConfigFile(join(directory, "config.local.json"));
  const localOverride = localRead.status === "read" ? localRead.text : localRead.status === "absent" ? undefined : null;
  const policyRead = await readConfigFile(join(directory, "config.json"));
  if (policyRead.status === "unreadable") return { status: "unreadable", reason: `Cannot read ${policy}.` };
  if (policyRead.status === "absent") {
    return localOverride === undefined ? { status: "missing" } : { status: "unreadable", reason: `${local} exists without ${policy}.` };
  }
  return { status: "read", contents: policyRead.text, ...localOverride === undefined ? {} : { localOverride } };
}
