import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bookCheck, bookCheckReport } from "./book-check.ts";
import type { BookTree } from "./book-check.ts";

// npm run book:check -- <base commit> <impact list file>: the Book check (#17 plan C-9) of the commit at HEAD in the current
// directory's repository, against the base commit. It prints book-coverage, book-code-links, and book-links with passed or
// failed, and exits with status 0 only when all three pass. The Documenter runs it and reports its output.
const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error("Usage: npm run book:check -- <base commit> <impact list file>");
  process.exit(1);
}
const [base, impactFile] = args;

// git's output, or the reason with git's first error line.
const git = (gitArgs: readonly string[], reason: string): string => {
  try {
    return execFileSync("git", gitArgs, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? "";
    console.error(`${reason}: ${stderr.trim().split("\n")[0] || (error as Error).message}`);
    process.exit(1);
  }
};
const list = (text: string) => text.split("\0").filter((path) => path !== "");

const changed = list(git(["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"], `Cannot read the change from ${base} to HEAD`));
const paths = list(git(["ls-tree", "-r", "-z", "--name-only", "HEAD"], "Cannot read the files at HEAD")).sort();
const markdown = Object.fromEntries(paths.filter((path) => path.endsWith(".md"))
  .map((path) => [path, git(["show", `HEAD:${path}`], `Cannot read ${path} at HEAD`)]));
const tree: BookTree = { paths, markdown };

let impact: string | null = null;
let unreadable: string | null = null;
try {
  impact = readFileSync(impactFile, "utf8");
} catch {
  unreadable = `Cannot read the impact list ${impactFile}.`;
}
const results = bookCheck(tree, changed, impact).map((check) =>
  unreadable !== null && check.name === "book-coverage" ? { ...check, passed: false, problems: [unreadable] } : check);
process.stdout.write(bookCheckReport(results));
process.exitCode = results.every((check) => check.passed) ? 0 : 1;
