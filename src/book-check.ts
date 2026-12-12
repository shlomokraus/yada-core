// The Book check (#17 spec R-21, plan C-9): what "the Book reflects the code" means at a head, against the issue's base commit.
// BK-1 book-coverage: every changed path outside book/ is in the Documenter's impact list. BK-2 book-code-links: every tracked
// file under src/, test/, projects/, and prompts/, and package.json, is linked from a Book chapter. BK-3 book-links: every
// relative link in book/ resolves to a file, and each anchor into a Markdown file to a heading. These rules are pure.

// A repository tree at one commit: every tracked path, and the text of every tracked Markdown file.
export type BookTree = Readonly<{ paths: readonly string[]; markdown: Readonly<Record<string, string>> }>;
export type BookCheckName = "book-coverage" | "book-code-links" | "book-links";
export type BookCheckResult = Readonly<{ name: BookCheckName; passed: boolean; problems: readonly string[] }>;

// The Book's directory, which the Documenter alone changes on the pull request.
export const bookPath = "book/";
// The header of the impact list's table, and the dispositions of its rows.
export const impactHeader = "| Path | Disposition | Book section or reason |";
const dispositions = ["updated", "already current", "no Book impact"] as const;

const result = (name: BookCheckName, problems: readonly string[]): BookCheckResult => ({ name, passed: problems.length === 0, problems });
const projectChapter = (path: string) => /^projects\/[^/]+\/book\/.+\.md$/.test(path);
const chapters = (tree: BookTree) => Object.keys(tree.markdown).filter((path) => path.startsWith(bookPath) || projectChapter(path)).sort();

// The three checks in the order of their names.
export function bookCheck(tree: BookTree, changed: readonly string[], impact: string | null): readonly BookCheckResult[] {
  return [bookCoverage(tree, changed, impact), bookCodeLinks(tree), bookLinks(tree)];
}

// One line per check, followed by the problems of a failed check.
export function bookCheckReport(results: readonly BookCheckResult[]): string {
  return results.map(({ name, passed, problems }) => [`${name}: ${passed ? "passed" : "failed"}`, ...problems.map((problem) => `- ${problem}`)].join("\n")).join("\n") + "\n";
}

// BK-1: each changed path outside book/ needs an impact row. A row is updated or already current with a link to an existing Book
// section, written from the repository's root such as book/12-delivery.md#the-walk, or no Book impact with a reason.
export function bookCoverage(tree: BookTree, changed: readonly string[], impact: string | null): BookCheckResult {
  if (impact === null) return result("book-coverage", ["No impact list was given."]);
  const rows = impactRows(impact);
  if (rows === null) return result("book-coverage", [`The impact list has no table with the header ${impactHeader}.`]);
  const problems: string[] = [];
  for (const [path, disposition, cell] of rows) {
    if (!(dispositions as readonly string[]).includes(disposition)) {
      problems.push(`The impact row of ${path} has the disposition ${disposition}, not updated, already current, or no Book impact.`);
    } else if (disposition === "no Book impact") {
      if (cell === "") problems.push(`The impact row of ${path} (no Book impact) gives no reason.`);
    } else if (!links(cell).some((target) => bookSection(tree, target))) {
      problems.push(`The impact row of ${path} (${disposition}) names no existing Book section.`);
    }
  }
  const listed = new Set(rows.map(([path]) => path));
  for (const path of changed) {
    if (!path.startsWith(bookPath) && !listed.has(path)) problems.push(`${path} changed and is not in the impact list.`);
  }
  return result("book-coverage", problems);
}

// BK-2: a file counts as linked when a link of a Book chapter resolves to it, with or without an anchor.
export function bookCodeLinks(tree: BookTree): BookCheckResult {
  const linked = new Set<string>();
  for (const chapter of chapters(tree)) {
    // Optional chapters can document their own pack, not satisfy another installation's coverage.
    const scope = projectChapter(chapter) ? chapter.split("/").slice(0, 2).join("/") + "/" : "";
    for (const target of links(tree.markdown[chapter])) {
      const resolved = resolveLink(chapter, target);
      if (resolved && "path" in resolved && resolved.path.startsWith(scope)) linked.add(resolved.path);
    }
  }
  const covered = (path: string) => path === "package.json" || !/^projects\/[^/]+\/book\/README\.md$/.test(path) && ["src/", "test/", "projects/", "prompts/"].some((directory) => path.startsWith(directory));
  return result("book-code-links", tree.paths.filter((path) => covered(path) && !linked.has(path)).map((path) => `${path} is not linked from the Book.`));
}

// BK-3: a relative link resolves when its path is a tracked file or a directory of one, and its anchor, into a Markdown file, is
// one of that file's headings. Anchors into other files, such as line anchors, are not checked.
export function bookLinks(tree: BookTree): BookCheckResult {
  const paths = new Set(tree.paths);
  const problems: string[] = [];
  for (const chapter of chapters(tree)) {
    for (const target of links(tree.markdown[chapter])) {
      const resolved = resolveLink(chapter, target);
      if (resolved === null) continue;
      if ("outside" in resolved) {
        problems.push(`${chapter} links to ${target}: it leaves the repository.`);
        continue;
      }
      const { path, anchor } = resolved;
      const exists = paths.has(path) || (path === "" ? tree.paths.length > 0 : tree.paths.some((other) => other.startsWith(`${path.replace(/\/$/, "")}/`)));
      if (!exists) problems.push(`${chapter} links to ${target}: ${path} does not exist.`);
      else if (anchor !== null && path.endsWith(".md") && !headingAnchors(tree.markdown[path] ?? "").includes(anchor)) {
        problems.push(`${chapter} links to ${target}: ${path} has no heading #${anchor}.`);
      }
    }
  }
  return result("book-links", problems);
}

// The anchors that GitHub gives the ATX headings of a Markdown text, in their order: the heading's text with code and link text
// kept, in lowercase, without punctuation, and with each space as a hyphen. A repeated anchor gets -1, -2, and so on.
export function headingAnchors(markdown: string): string[] {
  const seen = new Map<string, number>();
  const anchors: string[] = [];
  for (const line of outsideFences(markdown)) {
    const match = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (!match) continue;
    const text = codeSpans(match[1] ?? "", (content) => content)
      .replace(/!?\[((?:[^[\]]|\[[^[\]]*\])*)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, "");
    const anchor = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
    const count = seen.get(anchor);
    seen.set(anchor, (count ?? -1) + 1);
    anchors.push(count === undefined ? anchor : `${anchor}-${count + 1}`);
  }
  return anchors;
}

// The rows of the impact list's first table with the header: path, disposition, and the third cell, with the backticks around
// the path and the disposition removed. null when no line is that header.
function impactRows(impact: string): (readonly [string, string, string])[] | null {
  const lines = impact.split("\n").map((line) => line.replace(/\r$/, "").trim());
  const header = lines.findIndex((line) => cells(line)?.join("|") === "Path|Disposition|Book section or reason");
  if (header < 0) return null;
  const rows: (readonly [string, string, string])[] = [];
  for (const line of lines.slice(header + 1)) {
    const row = cells(line);
    if (row === null) break;
    if (row.every((cell) => /^:?-+:?$/.test(cell))) continue;
    const plain = (cell: string | undefined) => (cell ?? "").replace(/^`(.*)`$/, "$1").trim();
    rows.push([plain(row[0]), plain(row[1]), (row[2] ?? "").trim()]);
  }
  return rows;
}

// The cells of a table row, or null when the line is not one.
function cells(line: string): string[] | null {
  if (!line.startsWith("|")) return null;
  const inner = line.replace(/^\|/, "").replace(/\|$/, "");
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

// True when the target, written from the repository's root, is a Book chapter at the tree, and its anchor one of its headings.
function bookSection(tree: BookTree, target: string): boolean {
  const resolved = resolveLink("", target);
  if (resolved === null || "outside" in resolved) return false;
  const { path, anchor } = resolved;
  if (!path.startsWith(bookPath) || !path.endsWith(".md") || tree.markdown[path] === undefined || !tree.paths.includes(path)) return false;
  return anchor === null || headingAnchors(tree.markdown[path]).includes(anchor);
}

// The targets of a Markdown text's inline links, images, and link definitions, outside code. Autolinks are external.
function links(markdown: string): string[] {
  const text = codeSpans(outsideFences(markdown).join("\n"), () => "code");
  const targets: string[] = [];
  for (const match of text.matchAll(/!?\[(?:[^[\]]|\[[^[\]]*\])*\]\(\s*(<[^>]*>|[^\s()]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g)) {
    targets.push(match[1].replace(/^<(.*)>$/, "$1"));
  }
  for (const match of text.matchAll(/^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/gm)) targets.push(match[1].replace(/^<(.*)>$/, "$1"));
  return targets;
}

// A link of the file at from, as a repository path and its anchor. null for an external link, such as https: or mailto:.
// outside is a relative link that leaves the repository. An empty from resolves the target from the repository's root.
function resolveLink(from: string, target: string): Readonly<{ path: string; anchor: string | null }> | Readonly<{ outside: true }> | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) return null;
  const hash = target.indexOf("#");
  const [raw, anchor] = hash < 0 ? [target, null] : [target.slice(0, hash), target.slice(hash + 1)];
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  if (decoded === "") return { path: from, anchor };
  const parts = decoded.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return { outside: true };
      parts.pop();
    } else parts.push(part);
  }
  return { path: parts.join("/") + (decoded.endsWith("/") && parts.length > 0 ? "/" : ""), anchor };
}

// The lines of a Markdown text outside its fenced code blocks.
function outsideFences(markdown: string): string[] {
  const lines: string[] = [];
  let fence: string | null = null;
  for (const raw of markdown.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null) {
      if (marker && !(marker[0] === "`" && line.slice(line.indexOf(marker) + marker.length).includes("`"))) fence = marker;
      else lines.push(line);
    } else if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
      fence = null;
    }
  }
  return lines;
}

// The text with each code span, a run of backticks up to the next run of the same length, replaced by what replace gives for its
// content. A run without its closing run stays as it is.
function codeSpans(text: string, replace: (content: string) => string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("`", index);
    if (start < 0) break;
    let end = start;
    while (text[end] === "`") end++;
    const run = end - start;
    let close = end;
    let found = -1;
    while (close < text.length) {
      const next = text.indexOf("`", close);
      if (next < 0) break;
      let after = next;
      while (text[after] === "`") after++;
      if (after - next === run) {
        found = next;
        break;
      }
      close = after;
    }
    if (found < 0) {
      out += text.slice(index, end);
      index = end;
      continue;
    }
    out += text.slice(index, start) + replace(text.slice(end, found).replace(/^ (.*) $/s, "$1"));
    index = found + run;
  }
  return out + text.slice(index);
}
