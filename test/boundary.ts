import { existsSync, readdirSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";

// The layers of YADA and the one-way rule between them (Book chapter 2, "Layers"). The rule is a pure function of a tree of paths and
// texts, so that test/boundary.test.ts runs it on small sample trees and on the repository itself.
//
// - core: the pure decisions under src/, at any depth. A core module does no input or output, and imports an adapter only for its types.
// - adapter: the shell under src/: the commands (cli.ts and *-cli.ts), the runners (*-runner.ts), and the modules of `adapterModules`.
// - pack: the files of one project under projects/<name>/ (except its config.json and test subtree).
// - policy: projects/<name>/config.json, the tracked project policy. It holds host locations only at `hostLocationKeys`.
// - test: the files under test/. Pack tests live under projects/<name>/test/.
//
// Both current and retired pack paths remain reserved even when a pack is absent. The
// local override (the environment, and the files outside the repository) is not in the tree. The core names a project only in a context
// of project reference (`projectReferences`), so a pack with any ordinary name, such as tools or api, adds no finding. Each finding has
// a count, so a second use of an excepted reference or a new imported symbol gives a finding that the list of exceptions does not hold.

export type Layer =
  | Readonly<{ layer: "core" | "adapter" | "other" }>
  | Readonly<{ layer: "test"; pack?: string }>
  | Readonly<{ layer: "pack" | "policy"; pack: string }>;

export type BoundaryRule =
  | "core-io" | "core-adapter" | "core-pack-import" | "core-project-reference" | "pack-import" | "test-pack-scope" | "policy-host-location" | "gate-io";

export type Finding = Readonly<{ rule: BoundaryRule; file: string; detail: string; count: number }>;

// An existing exception: one finding with its exact count.
export type BoundaryException = Finding & Readonly<{ id: string }>;

// The src modules that do input or output, other than the commands and the runners, which their names show.
export const adapterModules: readonly string[] = [
  "src/decisions.ts", "src/git.ts", "src/github-app.ts", "src/github-login.ts", "src/github.ts", "src/hook-runner.ts", "src/host-tools.ts",
  "src/hub-mcp.ts", "src/lock.ts", "src/paseo.ts", "src/project-files.ts", "src/read-cache.ts", "src/role-prompt.ts",
];

// The modules whose types a pack may import. A pack never imports a value of src/: a hook runs as a command of its own and gets its
// input as JSON on its standard input (Book chapter 22, "Hooks"), and a gate gets its input from the flow (Book chapter 22, "Gates").
export const publishedContracts: readonly string[] = ["src/gate.ts", "src/startup.ts"];

// The node built-ins that a core module may import: they do no input or output. A built-in has its node: name (`builtinName`).
export const pureBuiltins: readonly string[] = ["node:crypto", "node:path"];

// The keys of the tracked project policy that hold a host location today: a path of one host. The local override
// projects/<name>/config.local.json can replace each of them (Book chapter 3, "The local override"). A host location at another key is a finding.
export const hostLocationKeys: readonly string[] = [
  "dispatch.checkout", "dispatch.decisionsKeyFile", "dispatch.githubApps.author.keyFile", "dispatch.githubApps.reviewer.keyFile", "dispatch.hooks[].run[]",
];

// The globals of input and output, the clock, and randomness. The shell reads them and passes their values into the core.
const ioGlobals: readonly Readonly<{ name: string; pattern: RegExp }>[] = [
  { name: "fetch", pattern: /(?<![\w.])fetch\s*\(/g },
  { name: "WebSocket", pattern: /\bnew\s+WebSocket\b/g },
  { name: "process", pattern: /(?<![\w.])process\.(env|argv|exit|exitCode|stdin|stdout|stderr|kill|pid|cwd|chdir|platform|on|once|hrtime|uptime)\b/g },
  { name: "Date.now", pattern: /\bDate\.now\s*\(/g },
  { name: "new Date()", pattern: /\bnew\s+Date\s*\(\s*\)/g },
  { name: "Math.random", pattern: /\bMath\.random\s*\(/g },
  { name: "setTimeout", pattern: /(?<![\w.])setTimeout\s*\(/g },
  { name: "setInterval", pattern: /(?<![\w.])setInterval\s*\(/g },
  { name: "console", pattern: /(?<![\w.])console\.\w/g },
];

// The code that a gate module must not run, next to ioGlobals: a dynamic import, eval, require, and the Function constructor.
const dynamicCode = /(?<![\w.])(?:import|eval|require)\s*\(|\bnew\s+Function\s*\(|(?<![\w.])Function\s*\(/g;

// The gate modules of the packs and their pack-local helpers (Book chapter 22, "Gates"): each module under projects/<name>/gates/, and
// each file of the same pack that such a module imports with values, also through another helper. A hook of the pack is not one of them.
function gateClosure(files: Readonly<Record<string, string>>): ReadonlySet<string> {
  const closure = new Set<string>();
  const queue = Object.keys(files).filter((file) => /^projects\/[^/]+\/gates\/.+\.(ts|mts|js|mjs)$/.test(file));
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (closure.has(file) || !Object.hasOwn(files, file)) continue;
    closure.add(file);
    const pack = layerOf(file);
    for (const item of importsOf(withoutComments(files[file]).replace(/`[^`]*`/g, "``"))) {
      if (item.typeOnly || builtinName(item.from) !== null) continue;
      const path = resolved(file, item.from);
      const target = layerOf(path);
      if (target.layer === "pack" && pack.layer === "pack" && target.pack === pack.pack) queue.push(path);
    }
  }
  return closure;
}

const name = "[a-z0-9][a-z0-9_-]*";

// The installed packs: the folders under projects/ of a checkout. A checkout without projects/ has none.
export function installedPacks(root: string): readonly string[] {
  const projects = `${root}/projects`;
  if (!existsSync(projects)) return [];
  return readdirSync(projects).filter((entry) => statSync(`${projects}/${entry}`).isDirectory()).sort();
}

// The layer of a path, by the path alone.
export function layerOf(path: string): Layer {
  const parts = path.split("/");
  const base = parts.at(-1) ?? "";
  if (parts[0] === "src" && parts.length >= 2 && /\.(ts|mts|js|mjs)$/.test(base)) {
    const adapter = adapterModules.includes(path) || /^(cli|.*-cli|.*-runner)\.(ts|mts|js|mjs)$/.test(base);
    return { layer: adapter ? "adapter" : "core" };
  }
  if (parts[0] === "projects" && parts[2] === "test" && parts.length > 3) return { layer: "test", pack: parts[1] };
  if (parts[0] === "projects" && parts.length > 2) return { layer: parts.length === 3 && base === "config.json" ? "policy" : "pack", pack: parts[1] };
  if (parts[0] === "prompts" && parts[1] === "projects" && parts.length > 3) return { layer: "pack", pack: parts[2] };
  if (parts[0] === "test") return { layer: "test" };
  return { layer: "other" };
}

// The text of a module without its comments. Strings stay, also when they hold `//`.
export function withoutComments(text: string): string {
  let out = "";
  let quote: string | null = null;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (quote !== null) {
      out += char;
      if (char === "\\") out += text[++at] ?? "";
      else if (char === quote) quote = null;
    } else if (char === "/" && text[at + 1] === "/") {
      while (at < text.length && text[at] !== "\n") at++;
      out += "\n";
    } else if (char === "/" && text[at + 1] === "*") {
      const end = text.indexOf("*/", at + 2);
      out += text.slice(at, end === -1 ? text.length : end + 2).replace(/[^\n]/g, "");
      at = end === -1 ? text.length : end + 1;
    } else {
      if (char === "\"" || char === "'" || char === "`") quote = char;
      out += char;
    }
  }
  return out;
}

// One import: its specifier, whether it has only types, and the names of the values that it imports. A default import is `default`, a
// namespace import `*`, an import for its side effect `(side effect)`, and a dynamic import `(dynamic)`.
export type Import = Readonly<{ from: string; typeOnly: boolean; values: readonly string[] }>;

// The imports of a module without comments: static imports and re-exports, and dynamic imports.
export function importsOf(code: string): readonly Import[] {
  const found: Import[] = [];
  for (const match of code.matchAll(/\b(import|export)\s+(type\s+)?([^;'"`]*?)\s*from\s*["']([^"']+)["']/g)) {
    const [, , typeWord, clause, from] = match;
    const values: string[] = [];
    if (typeWord === undefined) {
      const braces = /\{([^}]*)\}/.exec(clause);
      const outside = clause.replace(/\{[^}]*\}/, "").split(",").map((part) => part.trim()).filter((part) => part !== "");
      for (const part of outside) values.push(part.startsWith("*") ? "*" : "default");
      for (const item of braces === null ? [] : braces[1].split(",")) {
        const entry = item.trim();
        if (entry === "" || entry.startsWith("type ")) continue;
        values.push(entry.split(/\s+as\s+/)[0].trim());
      }
    }
    found.push({ from, typeOnly: values.length === 0, values });
  }
  for (const match of code.matchAll(/\bimport\s+["']([^"']+)["']/g)) found.push({ from: match[1], typeOnly: false, values: ["(side effect)"] });
  for (const match of code.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) found.push({ from: match[1], typeOnly: false, values: ["(dynamic)"] });
  return found;
}

// The repository path of a relative import from a file, or the import itself for a bare name such as `node:fs`.
export function resolved(file: string, from: string): string {
  if (!from.startsWith(".")) return from;
  const parts = file.split("/").slice(0, -1);
  for (const part of from.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

// The name of a Node built-in with its node: prefix, as the standard library knows it, or null for another specifier.
export function builtinName(specifier: string): string | null {
  if (!isBuiltin(specifier)) return null;
  return specifier.startsWith("node:") ? specifier : `node:${specifier}`;
}

// The functions of the shared source whose first parameter is a project: `project` or `projectName`. A call of one of them with a string
// looks up that project.
export function projectFunctions(files: Readonly<Record<string, string>>): readonly string[] {
  const found = new Set<string>();
  for (const [file, text] of Object.entries(files)) {
    const layer = layerOf(file).layer;
    if (layer !== "core" && layer !== "adapter") continue;
    const code = withoutComments(text);
    for (const match of code.matchAll(/\bfunction\s+(\w+)\s*(?:<[^>]*>)?\(\s*(?:project|projectName)\s*[:,)]/g)) found.add(match[1]);
    for (const match of code.matchAll(/\b(\w+)\s*=\s*(?:async\s*)?\(\s*(?:project|projectName)\s*[:,)]/g)) found.add(match[1]);
  }
  return [...found].sort();
}

// Each place where the code of a module refers to a project by its ID: a project folder (`projects/<id>` in a string, or
// `"projects", "<id>"`), a selection (`projectName: "<id>"`, or a comparison of a project variable with "<id>"), a string in a list
// whose name ends with `Projects` or `projects`, each use, and a lookup: a call of a function of `lookups` with "<id>". A word in
// another string, such as "tools/call", is no reference. The specifier of an import does not count: the import rules read it.
export function projectReferences(code: string, lookups: readonly string[]): readonly string[] {
  const found: string[] = [];
  const bare = code.replace(/\bfrom\s*["'][^"']*["']|\bimport\s*\(?\s*["'][^"']*["']/g, "");
  for (const match of bare.matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`\n]*`/g)) {
    for (const folder of match[0].matchAll(new RegExp(`(?<![\\w-])projects/(${name})(?![\\w-])`, "g"))) {
      found.push(`names the folder of the project ${folder[1]} in ${match[0]}`);
    }
  }
  for (const match of bare.matchAll(new RegExp(`["']projects["']\\s*,\\s*["'](${name})["']`, "g"))) {
    found.push(`names the folder of the project ${match[1]} in ${match[0]}`);
  }
  for (const match of bare.matchAll(new RegExp(`\\bprojectName\\s*:\\s*["'](${name})["']`, "g"))) {
    found.push(`selects the project ${match[1]} in ${match[0]}`);
  }
  const variable = "(?<!typeof\\s+[\\w.]*)(?<![\\w.])(?:[\\w]+\\.)*(?:project|projectName)";
  for (const match of bare.matchAll(new RegExp(`${variable}\\s*(?:===|!==|==|!=)\\s*["'](${name})["']`, "g"))) {
    found.push(`selects the project ${match[1]} in ${match[0]}`);
  }
  for (const list of bare.matchAll(/\b(\w*[pP]rojects)\s*(?::[^=\n]*)?[=:]\s*\[([^\]]*)\]/g)) {
    for (const item of list[2].matchAll(new RegExp(`["'](${name})["']`, "g"))) found.push(`selects the project ${item[1]} in ${list[1]}`);
  }
  for (const lookup of lookups) {
    for (const match of bare.matchAll(new RegExp(`(?<![\\w.])${lookup}\\s*\\(\\s*["'](${name})["']`, "g"))) {
      found.push(`looks up the project ${match[1]} in ${match[0]}`);
    }
  }
  return found;
}

// The key paths of a JSON value whose strings are host locations: absolute paths or paths from a home folder. An array item is `[]`.
export function hostLocations(value: unknown, at = ""): readonly string[] {
  if (typeof value === "string") return /^(\/|~\/|[A-Za-z]:\\)/.test(value) ? [at] : [];
  if (Array.isArray(value)) return value.flatMap((item) => hostLocations(item, `${at}[]`));
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => hostLocations(item, at === "" ? key : `${at}.${key}`));
  }
  return [];
}

const order = (finding: Omit<Finding, "count">) => `${finding.file}\u0000${finding.rule}\u0000${finding.detail}`;

// Each finding of the rule in a tree of paths and texts, with its count, sorted by its file, its rule, and its detail. The rule does not
// depend on the installed packs: the pack paths are reserved, and a project counts only in a context of project reference.
export function boundaryFindings(files: Readonly<Record<string, string>>): readonly Finding[] {
  const lookups = projectFunctions(files);
  const counts = new Map<string, Omit<Finding, "count"> & { count: number }>();
  const add = (rule: BoundaryRule, file: string, detail: string) => {
    const key = order({ rule, file, detail });
    const known = counts.get(key);
    if (known) known.count += 1;
    else counts.set(key, { rule, file, detail, count: 1 });
  };
  for (const [file, text] of Object.entries(files)) {
    const layer = layerOf(file);
    if (layer.layer === "policy") {
      let config: unknown;
      try {
        config = JSON.parse(text);
      } catch {
        continue;
      }
      for (const key of hostLocations(config)) if (!hostLocationKeys.includes(key)) add("policy-host-location", file, `holds a host location at ${key}`);
      continue;
    }
    if (!/\.(ts|mts|js|mjs)$/.test(file)) continue;
    const code = withoutComments(text);
    // An import is never in a template literal, so the scan of imports skips their text, such as the sample trees of a test.
    const imports = importsOf(code.replace(/`[^`]*`/g, "``")).map((item) => ({ ...item, path: builtinName(item.from) ?? resolved(file, item.from) }));
    if (layer.layer === "core" || layer.layer === "adapter") {
      for (const item of imports) {
        const target = layerOf(item.path);
        if (target.layer === "pack" || target.layer === "policy" || target.layer === "test") {
          add("core-pack-import", file, `imports ${item.path}`);
        } else if (layer.layer === "core" && target.layer === "adapter") {
          for (const value of item.values) add("core-adapter", file, `imports ${value} from the adapter ${item.path}`);
        } else if (layer.layer === "core" && item.path.startsWith("node:") && !item.typeOnly && !pureBuiltins.includes(item.path)) {
          add("core-io", file, `imports ${item.path}`);
        }
      }
      if (layer.layer === "core") {
        for (const global of ioGlobals) for (const _ of code.matchAll(global.pattern)) add("core-io", file, `uses ${global.name}`);
      }
      for (const detail of projectReferences(code, lookups)) add("core-project-reference", file, detail);
    } else if (layer.layer === "pack") {
      for (const item of imports) {
        if (item.path.startsWith("node:")) continue;
        const target = layerOf(item.path);
        if (target.layer === "pack" && target.pack === layer.pack) continue;
        if (publishedContracts.includes(item.path) && item.typeOnly) continue;
        add("pack-import", file, publishedContracts.includes(item.path) ? `imports values of the published contract ${item.path}` : `imports ${item.path}`);
      }
    } else if (layer.layer === "test") {
      for (const item of imports) {
        const target = layerOf(item.path);
        if (target.layer !== "pack" && target.layer !== "policy" && !(target.layer === "test" && target.pack)) continue;
        if (layer.pack === target.pack) continue;
        add("test-pack-scope", file, `imports ${item.path} of the pack ${target.pack}`);
      }
    }
  }
  // A gate module and its pack-local helpers do no input or output, as a core module (rule gate-io). This guards reviewed code; it is no
  // sandbox.
  for (const file of gateClosure(files)) {
    const code = withoutComments(files[file]);
    for (const item of importsOf(code.replace(/`[^`]*`/g, "``"))) {
      const path = builtinName(item.from);
      if (path !== null && !item.typeOnly && !pureBuiltins.includes(path)) add("gate-io", file, `imports ${path}`);
    }
    for (const global of ioGlobals) for (const _ of code.matchAll(global.pattern)) add("gate-io", file, `uses ${global.name}`);
    for (const _ of code.matchAll(dynamicCode)) add("gate-io", file, "uses dynamic code");
  }
  return [...counts.values()].sort((a, b) => order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0);
}

// The findings that the list does not hold with their exact count, and the IDs of the listed exceptions that apply but that the findings
// do not hold with their exact count. An exception applies when its file is in the tree.
export function exceptionCheck(
  findings: readonly Finding[], exceptions: readonly BoundaryException[], files: Readonly<Record<string, string>>,
): Readonly<{ unlisted: readonly Finding[]; stale: readonly string[] }> {
  const same = (a: Finding, b: Finding) => a.rule === b.rule && a.file === b.file && a.detail === b.detail && a.count === b.count;
  const applies = (item: BoundaryException) => Object.hasOwn(files, item.file);
  return {
    unlisted: findings.filter((finding) => !exceptions.some((item) => applies(item) && same(item, finding))),
    stale: exceptions.filter((item) => applies(item) && !findings.some((finding) => same(item, finding))).map((item) => item.id),
  };
}
