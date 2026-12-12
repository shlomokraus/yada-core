import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The Book check of the repository itself, on every npm test (#17 plan C-9, D-12): BK-2 and BK-3 over the working tree, with every
// file that git tracks or would add.
const root = fileURLToPath(new URL("..", import.meta.url));
export function workingTree() {
  const listed = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" }).split("\0");
  const paths = [...new Set(listed)].filter((path) => path !== "" && existsSync(`${root}${path}`)).sort();
  const markdown = Object.fromEntries(paths.filter((path) => path.endsWith(".md")).map((path) => [path, readFileSync(`${root}${path}`, "utf8")]));
  return { paths, markdown };
}
