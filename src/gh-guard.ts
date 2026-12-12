// The guard of an agent's gh in login mode (Book chapter 17, "The gh guard"). Every agent holds the owner's own login, so bin/gh asks
// ghRefusal before it runs the host's gh. The guard reads only the arguments and two variables. It stops mistakes and drift, not a
// determined agent, which can run the host's gh by its path.

// repositories are the agent's permitted repositories in owner/name form (YADA_GITHUB_REPOSITORIES), role the agent's role
// (YADA_ROLE), and env the gh variables that choose a repository or a host.
export type GuardContext = Readonly<{
  repositories: readonly string[]; role: string; env?: Readonly<{ GH_REPO?: string; GH_HOST?: string }>;
}>;

// What a command does. read changes nothing on GitHub. write posts or edits, push changes a branch of the repository. A string is the
// reason of a refusal.
type Kind = "read" | "write" | "push";
type Verdict = Kind | string;

// The roles that may push: their branch changes reach GitHub only through them.
const pushers: readonly string[] = ["Worker", "Fixer", "Documenter"];

// The kind of each subcommand that the guard permits. A subcommand that is not listed is refused.
const commands: Readonly<Record<string, Readonly<Record<string, Kind>>>> = {
  issue: { list: "read", view: "read", status: "read", create: "write", comment: "write", edit: "write", develop: "push" },
  pr: {
    list: "read", view: "read", status: "read", diff: "read", checks: "read", checkout: "read",
    create: "write", comment: "write", edit: "write", ready: "write", review: "write", "update-branch": "push",
  },
  repo: { view: "read", list: "read", clone: "read", "set-default": "read" },
  run: { list: "read", view: "read", watch: "read", download: "read" },
  workflow: { list: "read", view: "read" },
  release: { list: "read", view: "read", download: "read" },
  label: { list: "read" },
  cache: { list: "read" },
  project: { list: "read", view: "read", "field-list": "read", "item-list": "read" },
  ruleset: { list: "read", view: "read", check: "read" },
  attestation: { verify: "read", download: "read" },
  org: { list: "read" },
  alias: { list: "read" },
  config: { get: "read", list: "read" },
  auth: { status: "read", "git-credential": "read" },
  search: { code: "read", commits: "read", issues: "read", prs: "read", repos: "read" },
};
// The commands that take no subcommand and only read.
const plain: readonly string[] = ["status", "browse", "help", "version", "completion"];

// The reason of each refused subcommand whose cause the agent must know. Other refusals name the command.
const refusals: Readonly<Record<string, string>> = {
  "pr merge": "merging is YADA's write", "pr close": "closing is YADA's write", "pr reopen": "reopening is YADA's write",
  "issue close": "closing is YADA's write", "issue delete": "deleting an issue is the owner's write", "issue reopen": "reopening is YADA's write",
  "issue transfer": "moving an issue is the owner's write",
  "auth token": "it shows the login's token", "auth login": "it changes the host's login", "auth logout": "it changes the host's login",
  "auth refresh": "it changes the host's login", "auth switch": "it changes the host's login", "auth setup-git": "it changes the host's git setup",
  "config set": "it changes the host's gh setup", "label create": "label definitions are the owner's", "label edit": "label definitions are the owner's",
  "label delete": "label definitions are the owner's", "label clone": "label definitions are the owner's",
};
const refusedCommands: Readonly<Record<string, string>> = {
  secret: "it reads or changes secrets", variable: "it changes the repository's variables", "ssh-key": "it changes the login's keys",
  "gpg-key": "it changes the login's keys", extension: "it installs code into the host's gh", codespace: "it runs codespaces of the login",
  gist: "it publishes gists of the login",
};

// The value flags of gh repo view and gh repo clone, so that their values are not taken for the repository argument.
const repoValueFlags = new Set(["--json", "-q", "--jq", "-t", "--template", "-b", "--branch", "-u", "--upstream-remote-name"]);
// The flags whose values are free text, which can name any URL: a body, a title, a field, or a filter.
const textFlags = new Set([
  "-b", "--body", "-F", "--body-file", "-T", "--title", "-f", "--raw-field", "--field", "-q", "--jq", "-t", "--template", "-S", "--search", "-c", "--comment",
]);

// The labels that pass a human gate (Book chapter 22): only the owner adds them. A role may remove them, and may add each other label.
// GitHub's label names do not depend on case.
export const gateLabels: readonly string[] = ["agent:spec-approved", "agent:approved"];

// The first gate label among label names, each value a comma-separated list as gh takes it, or null.
function gateLabel(values: readonly string[]): string | null {
  const names = values.flatMap((value) => value.split(",")).map((name) => name.trim().toLowerCase());
  return gateLabels.find((label) => names.includes(label)) ?? null;
}

const gateReason = (label: string) => `adding the label ${label} passes a human gate: only the owner adds it`;

// The values of the flags that add labels to an issue or a pull request: --add-label of edit, and -l or --label of create, in each form.
function addedLabels(flags: readonly string[], names: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    for (const name of names) {
      if (flag === name) values.push(flags[index + 1] ?? "");
      else if (flag.startsWith(`${name}=`)) values.push(flag.slice(name.length + 1));
      else if (name.length === 2 && flag.startsWith(name) && flag.length > 2 && !flag.startsWith("--")) values.push(flag.slice(2).replace(/^=/, ""));
    }
  }
  return values;
}

export function ghRefusal(args: readonly string[], context: GuardContext): string | null {
  const verdict = classify(args, context);
  if (typeof verdict === "string" && !["read", "write", "push"].includes(verdict)) return `yada gh guard: refused: ${verdict}.`;
  if (verdict !== "read" && context.role === "Auditor") return "yada gh guard: refused: the Auditor only reads GitHub.";
  if (verdict === "push" && !pushers.includes(context.role)) return `yada gh guard: refused: the ${context.role} does not push.`;
  return null;
}

function classify(args: readonly string[], context: GuardContext): Verdict {
  if (args.includes("--help")) return "read";
  if (args.length === 0) return "read";
  if (args[0] === "--version") return "read";
  const host = context.env?.GH_HOST;
  if (host !== undefined && host !== "" && host !== "github.com") return `GH_HOST names the host ${host}, not github.com`;
  if (context.env?.GH_REPO) {
    const problem = repositoryProblem(context.env.GH_REPO, context.repositories);
    if (problem) return `GH_REPO ${problem}`;
  }
  // Each -R or --repo value, and each GitHub URL outside a text value, must name a permitted repository.
  for (const [index, arg] of args.entries()) {
    if (index > 0 && textFlags.has(args[index - 1])) continue;
    if (/^--(?:body|title|field|raw-field|jq|template|search|comment)=/.test(arg)) continue;
    const repo = arg === "-R" || arg === "--repo" ? args[index + 1] ?? "" : arg.startsWith("--repo=") ? arg.slice(7) : /^-R./.test(arg) ? arg.slice(2).replace(/^=/, "") : null;
    if (repo !== null) {
      const problem = repositoryProblem(repo, context.repositories);
      if (problem) return `${arg.startsWith("--") ? "--repo" : "-R"} ${problem}`;
    }
    const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+)/i.exec(arg);
    if (url && !permitted(`${url[1]}/${url[2]}`, context.repositories)) return `the URL names ${url[1]}/${url[2]}, which is not a permitted repository`;
  }
  const [command, sub = ""] = args;
  if (command === "api") return apiVerdict(args.slice(1), context);
  if (refusedCommands[command]) return `gh ${command}: ${refusedCommands[command]}`;
  if (plain.includes(command)) return "read";
  const table = commands[command];
  if (!table) return `gh ${command} is not a command that YADA's agents use`;
  const reason = refusals[`${command} ${sub}`];
  if (reason) return `gh ${command} ${sub}: ${reason}`;
  const kind = Object.hasOwn(table, sub) ? table[sub] : undefined;
  if (kind === undefined) return `gh ${command} ${sub || "without a subcommand"} is not a command that YADA's agents use`;
  const flags = args.slice(2);
  const has = (...names: string[]) => flags.some((flag) => names.some((name) => flag === name || flag.startsWith(`${name}=`)));
  if (command === "auth" && sub === "status" && has("-t", "--show-token")) return "gh auth status --show-token shows the login's token";
  if ((command === "issue" || command === "pr") && (sub === "edit" || sub === "create")) {
    // --recover reads earlier input from a file, which can hold labels.
    if (sub === "create" && has("--recover")) return `gh ${command} create --recover: the guard cannot see the labels of the recovered input`;
    const label = gateLabel(addedLabels(flags, sub === "edit" ? ["--add-label"] : ["-l", "--label"]));
    if (label) return gateReason(label);
  }
  if (command === "pr" && sub === "review" && (has("--approve") || flags.includes("-a"))) return "gh pr review --approve: approval is the owner's";
  // A repository of repo view or repo clone is its first positional argument.
  if (command === "repo" && (sub === "view" || sub === "clone")) {
    const target = positionals(flags)[0];
    if (target !== undefined) {
      const problem = repositoryProblem(target, context.repositories);
      if (problem) return `gh repo ${sub} ${problem}`;
    }
  }
  return kind;
}

// The positional arguments of gh repo view or gh repo clone: what is neither a flag nor a value flag's value. After --, git's own
// arguments follow.
function positionals(flags: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === "--") break;
    if (flag.startsWith("-")) {
      if (!flag.includes("=") && repoValueFlags.has(flag)) index += 1;
      continue;
    }
    result.push(flag);
  }
  return result;
}

// A repository value in owner/name form, with an optional github.com/ or https://github.com/ and .git: null when the repositories
// permit it, or the reason.
function repositoryProblem(value: string, repositories: readonly string[]): string | null {
  const name = value.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/\.git$/, "").replace(/\/$/, "");
  if (!/^[^/\s]+\/[^/\s]+$/.test(name)) return `names ${value || "nothing"}, which is not a permitted repository`;
  return permitted(name, repositories) ? null : `names ${name}, which is not a permitted repository`;
}

// GitHub's owner and repository names do not depend on case.
function permitted(name: string, repositories: readonly string[]): boolean {
  return repositories.some((repository) => repository.toLowerCase() === name.toLowerCase());
}

// One field of gh api: its name and its value, with a file's value unknown.
type Field = Readonly<{ name: string; value: string | null }>;

// gh api: the method, the endpoint, and the fields decide. Without --method, a field or --input makes the call a POST, as in gh.
function apiVerdict(args: readonly string[], context: GuardContext): Verdict {
  let method: string | null = null;
  let input = false;
  const fields: Field[] = [];
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, null];
    const next = () => inline ?? args[++index] ?? "";
    if (flag === "-X" || flag === "--method") method = next().toUpperCase();
    else if (/^-X./.test(flag)) method = flag.slice(2).toUpperCase();
    else if (flag === "-f" || flag === "--raw-field" || flag === "-F" || flag === "--field") {
      const typed = flag === "-F" || flag === "--field";
      const pair = next();
      const at = pair.indexOf("=");
      const name = at < 0 ? pair : pair.slice(0, at);
      const value = at < 0 ? "" : pair.slice(at + 1);
      fields.push({ name, value: typed && value.startsWith("@") ? null : value });
    } else if (flag === "--input") { next(); input = true; }
    else if (flag === "--hostname") {
      const host = next();
      if (host !== "github.com") return `gh api --hostname ${host}: only github.com is permitted`;
    } else if (["-H", "--header", "-q", "--jq", "-t", "--template", "--cache", "-p", "--preview"].includes(flag)) next();
    else if (flag.startsWith("-") && flag !== "-") { /* a boolean flag such as --paginate */ }
    else rest.push(arg);
  }
  const endpoint = rest[0];
  if (endpoint === undefined) return "gh api without an endpoint";
  const verb = method ?? (fields.length > 0 || input ? "POST" : "GET");
  const path = endpoint.replace(/^https:\/\/api\.github\.com\//i, "").replace(/^\//, "").split("?")[0].replace(/\/$/, "");
  if (path === "graphql") return graphqlVerdict(fields, input, context.role);
  const reading = verb === "GET" || verb === "HEAD";
  const segments = path.split("/");
  if (segments[0] === "repos") {
    const [, owner = "", repo = ""] = segments;
    // {owner} and {repo} are the current directory's repository, which is the agent's worktree.
    const current = owner === "{owner}" && repo === "{repo}";
    if (!current && !permitted(`${owner}/${repo}`, context.repositories)) return `gh api ${path}: ${owner}/${repo} is not a permitted repository`;
    if (reading) return "read";
    return repositoryWrite(segments.slice(3).join("/"), path, verb, fields, input);
  }
  if (["orgs", "admin", "enterprises", "app", "applications", "installation", "authorizations", "repositories", "teams", "projects"].includes(segments[0])) {
    return `gh api ${path}: endpoints of organizations, apps, administration, and repositories by ID are not permitted`;
  }
  if (segments[0] === "user" && segments.length > 1 && !["repos", "orgs"].includes(segments[1])) {
    return `gh api ${path}: the login's own settings, keys, and grants are not permitted`;
  }
  if (reading) return "read";
  return `gh api ${verb} ${path}: a write outside the permitted repositories`;
}

// The writes of the roles under repos/<owner>/<repo>/: comments, issues and pull requests without a gate label or a state, label adds
// without a gate label, label removals, reviews without an approval, reactions, and check runs. Each other write is refused. path is the rest after the repository, and endpoint the
// whole path, which the reason names.
function repositoryWrite(path: string, endpoint: string, verb: string, fields: readonly Field[], input: boolean): Verdict {
  const field = (name: string) => fields.find((entry) => entry.name === name || entry.name.startsWith(`${name}[`));
  const labels = fields.filter((entry) => entry.name === "labels" || entry.name.startsWith("labels["));
  const id = String.raw`\d+`;
  const match = (pattern: string, ...verbs: string[]) => verbs.includes(verb) && new RegExp(`^${pattern}$`).test(path);
  // The body of --input is unknown: only writes that cannot hold a label, a state, or an approval take it.
  const unseen = (what: string) => input ? `gh api ${verb} ${endpoint} with --input: the guard cannot see ${what}` : null;
  // A label's value from a file is unknown: it can be a gate label.
  const labelled = (): string | null => {
    if (labels.some((entry) => entry.value === null)) return `gh api ${verb} ${endpoint} with a label from a file: the guard cannot see it`;
    const label = gateLabel(labels.map((entry) => entry.value as string));
    return label ? gateReason(label) : null;
  };
  // The repository's label definitions: labels and labels/<name>.
  if (/^labels(\/|$)/.test(path)) return "label definitions are the owner's";
  // An issue's labels: an add or a replacement without a gate label, and each removal.
  if (match(`issues/${id}/labels`, "POST", "PUT")) return unseen("its labels") ?? labelled() ?? "write";
  if (match(`issues/${id}/labels`, "DELETE") || match(`issues/${id}/labels/[^/]+`, "DELETE")) return "write";
  if (/(^|\/)labels(\/|$)/.test(path)) return `gh api ${verb} ${endpoint}: not a label write that YADA's agents make`;
  if (match(`pulls/${id}/merge`, "PUT", "POST") || match("merges", "POST")) return "merging is YADA's write";
  if (match(`pulls/${id}/update-branch`, "PUT")) return "push";
  if (match("issues", "POST") || match(`issues/${id}`, "PATCH") || match("pulls", "POST") || match(`pulls/${id}`, "PATCH")) {
    const hidden = unseen("its labels and its state");
    if (hidden) return hidden;
    const label = labelled();
    if (label) return label;
    if (field("state")) return "closing or reopening is YADA's write";
    return "write";
  }
  if (match(`pulls/${id}/reviews`, "POST") || match(`pulls/${id}/reviews/${id}/events`, "POST")) {
    const hidden = unseen("the review's event");
    if (hidden) return hidden;
    const event = field("event");
    if (event && (event.value === null || event.value.toUpperCase() === "APPROVE")) return "an approval is the owner's";
    return "write";
  }
  if (match(`pulls/${id}/reviews/${id}`, "PUT")) return "write";
  if (match(`issues/${id}/comments`, "POST") || match(`issues/comments/${id}`, "PATCH", "DELETE")) return "write";
  if (match(`pulls/${id}/comments`, "POST") || match(`pulls/${id}/comments/${id}/replies`, "POST") || match(`pulls/comments/${id}`, "PATCH", "DELETE")) return "write";
  if (match(`pulls/${id}/requested_reviewers`, "POST", "DELETE")) return "write";
  if (match(`(issues|issues/comments|pulls/comments)/${id}/reactions`, "POST")) return "write";
  if (match("check-runs", "POST") || match(`check-runs/${id}`, "PATCH")) return "write";
  return `gh api ${verb} ${endpoint}: not a write that YADA's agents make`;
}

// The one mutation that a role may run: the Fixer's resolveReviewThread of a review thread of the AI review, after a fix or a reply (Book
// chapter 22, "The AI review threads"). The operation holds exactly one field, resolveReviewThread, with its selection. The guard cannot
// see whose thread it is: the prompt forbids a person's.
const resolveThread = /^\s*mutation\b(?:\s+\w+)?\s*(?:\([^()]*\))?\s*\{\s*resolveReviewThread\s*\([^()]*\)\s*(?:\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\})?\s*\}\s*$/;

// gh api graphql: a query reads, a mutation is refused, but the Fixer's resolveReviewThread. The query must be visible: in a field, not
// in a file or --input.
function graphqlVerdict(fields: readonly Field[], input: boolean, role: string): Verdict {
  if (input) return "gh api graphql with --input: the guard cannot see the query";
  const query = fields.find((entry) => entry.name === "query");
  if (!query) return "gh api graphql without a query field";
  if (query.value === null) return "gh api graphql with a query from a file: the guard cannot see it";
  // Strings and comments cannot hold an operation.
  const code = query.value.replace(/"""[\s\S]*?"""/g, "").replace(/"(?:\\.|[^"\\])*"/g, "").replace(/#[^\n]*/g, "");
  if (/(^|[^\w$])mutation\b/.test(code)) {
    // The strings removed, the input's threadId must still be a literal or a variable: "" or $name.
    return role === "Fixer" && resolveThread.test(code) ? "write" : "gh api graphql with a mutation: only queries are permitted";
  }
  if (/(^|[^\w$])subscription\b/.test(code)) return "gh api graphql with a subscription: only queries are permitted";
  return "read";
}
