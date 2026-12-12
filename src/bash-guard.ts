import { join } from "node:path";

// The Bash guard of a Claude role agent in login mode (Book chapter 17, "The Bash guard"): a Claude Code PreToolUse hook that refuses a
// Bash command that would go around YADA's bin/gh and its guard. It reads only the command's text, so it stops mistakes and drift, not a
// determined agent.

// Each check: the reason of its refusal and whether the command matches.
type Check = Readonly<{ reason: string; matches: (command: string, gh: string) => boolean }>;

// A gh binary by a path: a word that ends in /gh, other than YADA's bin/gh.
const ghPaths = /(?:^|[\s;&|()`'"=<>])((?:~|\.{1,2}|\$\{?\w+\}?)?(?:\/[^\s;&|()`'"<>]*)?\/gh)(?=$|[\s;&|()`'"<>])/g;

// The lookup commands that list the paths of a command, each with the flags that make it list them: which -a, type -a, -p, or -P,
// command -v or -V, and whereis and zsh's where with any flag.
const listings: Readonly<Record<string, RegExp | null>> = { which: /a/, type: /[apP]/, command: /[vV]/, whereis: null, where: null };

// Whether a simple command of the text looks up the paths of gh. The text splits at each command separator and substitution.
function listsGh(command: string): boolean {
  return command.split(/[;&|\n`()$]+/).some((part) => {
    const [name, ...args] = part.trim().split(/\s+/);
    if (!Object.hasOwn(listings, name) || !args.includes("gh")) return false;
    const flags = listings[name];
    return flags === null || args.some((arg) => /^-[A-Za-z]+$/.test(arg) && flags.test(arg));
  });
}

const checks: readonly Check[] = [
  {
    reason: "it runs a gh other than YADA's bin/gh. Run gh by its name",
    matches: (command, gh) => [...command.matchAll(ghPaths)].some((match) => match[1] !== gh),
  },
  {
    reason: "it lists the paths of gh, which show the host's gh. Run gh by its name",
    matches: (command) => listsGh(command),
  },
  {
    reason: "it changes PATH for gh. Run gh by its name with the agent's PATH",
    matches: (command) => /(?:^|[\s;&|(`])(?:export\s+)?PATH=/.test(command) && /(?:^|[\s;&|(`'"])gh(?=$|[\s;&|)`'"])/.test(command),
  },
  {
    // An expansion, printenv, or an assignment. A search for the name, such as grep GITHUB_TOKEN .github/, is not a read of the variable.
    reason: "it reads or sets a GitHub token variable",
    matches: (command) => {
      const names = "(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)";
      return new RegExp(`\\$\\{?${names}\\b|\\bprintenv\\s+${names}\\b|(?:^|[\\s;&|(\`])${names}=`).test(command);
    },
  },
  {
    reason: "it reads the stored login of the host's gh",
    matches: (command) => /(?:\.config\/gh\b|\bhosts\.ya?ml\b|\bGH_CONFIG_DIR\b|gh:github\.com)/.test(command),
  },
  {
    reason: "it reads the host's keychain",
    matches: (command) => /\bsecurity\s+(?:[^\s;&|]+\s+)*?(?:find-generic-password|find-internet-password|dump-keychain|export)\b/.test(command)
      || /\bsecret-tool\s+lookup\b/.test(command),
  },
  {
    reason: "it asks git's credential helper for the login's token",
    matches: (command) => /\bgit(?:\s+-\S+(?:\s+\S+)?)*\s+credential\b|\bgit-credential\b|\bauth\s+git-credential\b|credential\.helper/.test(command),
  },
  {
    reason: "it calls the GitHub API with its own authorization. Use gh api",
    matches: (command) => /\b(?:curl|wget|http|https|xh)\b/.test(command) && /(?:api\.github\.com|uploads\.github\.com|github\.com\/api\/)/i.test(command)
      && /(?:authorization|-u\s|--user\b|--oauth2-bearer|bearer\s|token\s)/i.test(command),
  },
];

// The reason why the guard refuses the Bash command, or null. root is YADA's root directory, whose bin/gh is the only gh path allowed.
export function bashRefusal(command: string, root: string): string | null {
  const gh = join(root, "bin", "gh");
  const check = checks.find((entry) => entry.matches(command, gh));
  return check ? `YADA's Bash guard refused the command: ${check.reason}.` : null;
}

// The hook's answer to Claude Code's PreToolUse input: a denial with the reason, or null for no decision. Only Bash commands count.
export function hookAnswer(input: unknown, root: string): object | null {
  if (input === null || typeof input !== "object") return null;
  const { tool_name: tool, tool_input: toolInput } = input as Record<string, unknown>;
  if (tool !== "Bash" && tool !== "Monitor") return null;
  const command = toolInput !== null && typeof toolInput === "object" ? (toolInput as Record<string, unknown>).command : undefined;
  if (typeof command !== "string") return null;
  const reason = bashRefusal(command, root);
  return reason === null ? null : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

// The path of the settings file that registers the hook, relative to the agent's worktree. Claude Code reads it as local settings, and
// Paseo starts Claude with the user, project, and local settings (Book chapter 17).
export const hookSettingsPath = ".claude/settings.local.json";

// The contents of .claude/settings.local.json that register the hook for Bash commands: node runs src/bash-guard-cli.ts in exec form,
// and a hook that fails blocks the command.
export function hookSettings(root: string, node: string): object {
  return {
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: node, args: [join(root, "src", "bash-guard-cli.ts")], onFailure: "block" }] }],
    },
  };
}
