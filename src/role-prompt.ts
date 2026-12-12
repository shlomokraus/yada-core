import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Role } from "./request.ts";

// The role prompts (Book chapter 17): the base prompt in prompts/base.md, the code rules in prompts/code.md for the roles that change
// code, and one generic prompt per role in prompts/<role>.md, with
// {{name}} placeholders and {{block:name}} slots. A project gives the values in projects/<project>/prompts/values.json. Its rules for a
// prompt, projects/<project>/prompts/<name>.md, define blocks in "## block:name" sections, and anything else in that file is appended
// at the end. prompts/defaults/<name>.md gives the generic text of a block that a project can replace, such as the Reviewer's check run.

const placeholder = /\{\{([a-z_]+)\}\}/g;
const slot = /^\s*\{\{block:([a-z_]+)\}\}\s*$/;
const blockHeading = /^## block:([a-z_]+)$/;

// The names of the text's placeholders, in the order of their first use, each once.
export function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(placeholder)].map(([, name]) => name))];
}

// The names of the template's block slots, in order, each once. A slot stands alone on its line.
export function blockSlots(template: string): string[] {
  return [...new Set(template.split("\n").flatMap((line) => slot.exec(line)?.[1] ?? []))];
}

// A project's rules for a role: the text of each "## block:name" section, which runs to the next level-2 heading, without its leading
// and trailing blank lines, and the rest of the file, the appendix, or null when the rest is blank. A block defined twice is an error.
export function projectRules(text: string): Readonly<{ blocks: Readonly<Record<string, string>>; appendix: string | null }> | Error {
  const blocks: Record<string, string> = {};
  const rest: string[] = [];
  let current: string[] | null = null;
  const close = (name: string | null, lines: string[] | null) => {
    if (name !== null && lines !== null) blocks[name] = lines.join("\n").replace(/^\n+|\n+$/g, "");
  };
  let name: string | null = null;
  for (const line of text.split("\n")) {
    const heading = blockHeading.exec(line);
    if (heading !== null || line.startsWith("## ")) {
      close(name, current);
      name = null;
      current = null;
    }
    if (heading !== null) {
      if (Object.hasOwn(blocks, heading[1])) return new Error(`The project rules define the block ${heading[1]} twice.`);
      name = heading[1];
      current = [];
    } else if (current !== null) current.push(line);
    else rest.push(line);
  }
  close(name, current);
  const appendix = rest.join("\n").replace(/^\n+/, "").replace(/\n+$/, "\n");
  return { blocks, appendix: appendix.trim() === "" ? null : appendix };
}

// The generic prompt with each block slot replaced by the project's block, else by the default block of defaults, the blocks of
// prompts/defaults/<name>.md, or removed with its line when neither defines it or the project's block is empty (then a blank line that
// would follow another one goes too), and the rest of the project rules after one blank line. The rest of the defaults is their
// description, not prompt text. Then each placeholder is replaced by its value. A value is text: it is never filled again. A placeholder
// without a value, and a {{block:name}} inside a line, are errors. The rendered prompt holds no data of a run: YADA sends it as the system
// prompt (Book chapter 18).
export function rolePrompt(template: string, values: Readonly<Record<string, string>>, rules: string | null, defaults: string | null = null): string | Error {
  const inline = template.split("\n").find((line) => line.includes("{{block:") && !slot.test(line));
  if (inline !== undefined) return new Error(`The role prompt has ${/\{\{block:[^}]*\}\}/.exec(inline)?.[0]} inside a line: a block stands alone on its line.`);
  const own = rules === null ? { blocks: {}, appendix: null } : projectRules(rules);
  if (own instanceof Error) return own;
  const generic = defaults === null ? { blocks: {} } : projectRules(defaults);
  if (generic instanceof Error) return generic;
  const blocks = Object.fromEntries(Object.entries({ ...generic.blocks, ...own.blocks }).filter(([, text]) => text !== ""));
  const parsed = { blocks, appendix: own.appendix };
  const lines: string[] = [];
  let removed = false;
  for (const line of template.split("\n")) {
    const name = slot.exec(line)?.[1];
    if (name === undefined) {
      if (!(removed && line === "" && lines.at(-1) === "")) lines.push(line);
      removed = false;
    } else if (Object.hasOwn(parsed.blocks, name)) {
      lines.push(parsed.blocks[name]);
      removed = false;
    } else removed = true;
  }
  const filled = lines.join("\n");
  const text = parsed.appendix === null ? filled : `${filled.replace(/\n*$/, "")}\n\n${parsed.appendix}`;
  const missing = placeholders(text).filter((name) => !Object.hasOwn(values, name));
  if (missing.length > 0) return new Error(`The role prompt has no value for ${missing.map((name) => `{{${name}}}`).join(", ")}.`);
  return text.replace(placeholder, (_match, name: string) => values[name]);
}

// The roles that have a prompt: the roles of the flow, and the Auditor, which hub mode starts for a closed issue outside the flow (#110).
export type PromptRole = Role | "Auditor";

// The templates of each role, by file name, in the order of the role's prompt.
export const roleTemplates: Readonly<Record<PromptRole, readonly string[]>> = {
  Product: ["spec.md", "spec-example.md"], Architect: ["plan.md"], Worker: ["pull_request.md"], Reviewer: ["bug.md"], Fixer: [],
  Documenter: ["pull_request.md", "bug.md"], Auditor: [],
};

// The roles that change code, and so get the code rules after the base prompt.
export const codeRoles: readonly PromptRole[] = ["Worker", "Fixer", "Documenter"];

export type Template = Readonly<{ name: string; text: string }>;

// The prompt that YADA sends to a role: "# Your role" with the role's summary, then the rendered base prompt, then the rendered code
// rules for a role that changes code, then under "# Templates" each rendered template of the role in a <template> tag when it has
// some, then the rendered role prompt under "# Role prompt", each part after one blank line. The summary comes first because the role
// prompt is the last part of a long prompt.
export function withBase(base: string, code: string | null, templates: readonly Template[], role: string): string {
  const trim = (text: string) => text.replace(/\n+$/, "");
  const head = ["# Your role", roleSummary(role), 'Your full role prompt is the last part of this prompt, under "# Role prompt".'];
  const parts = [...head, trim(base), ...(code === null ? [] : [trim(code)])];
  if (templates.length > 0) parts.push("# Templates", ...templates.map(({ name, text }) => `<template name="${name}">\n${trim(text)}\n</template>`));
  return [...parts, "# Role prompt", role].join("\n\n");
}

// The summary of a rendered role prompt: its first paragraph, without the <role> tags that some role prompts put around it.
export function roleSummary(role: string): string {
  const first = role.split(/\n\s*\n/).find((paragraph) => paragraph.trim() !== "") ?? "";
  return first.replace(/<\/?role>/g, "").trim();
}

// The sections of the base prompt that the Auditor gets. The Auditor reads only its audit folder and posts
// nothing. The other sections are rules for agents that work in the repository: they come first in the order of rules, and they
// contradicted its limits, such as the start from the Book and the signatures. A level-2 section, such as Login mode and Titles, stays.
export const auditorBaseSections: readonly string[] = ["The lead, the owner, and decisions", "Hosted environments", "Roles, prompts and templates"];

// The base prompt without each level-3 section whose title auditorBaseSections does not name. The text before the first level-3
// section, the order of rules, stays.
export function auditorBase(base: string): string {
  const out: string[] = [];
  let keep = true;
  for (const line of base.split("\n")) {
    const heading = /^(#{1,3}) (.+)$/.exec(line);
    if (heading !== null) keep = heading[1].length < 3 || auditorBaseSections.includes(heading[2].trim());
    if (keep && !(line === "" && out.at(-1) === "")) out.push(line);
  }
  return out.join("\n");
}

// The shell: reads the generic prompt <name>.md, the project's values, its rules for that prompt when it has a file of them, and the
// default blocks of that prompt, defaults/<name>.md, when it has some, from directory (YADA's prompts/), and renders them. run holds the values of the role's configuration, such as max_runtime.
export async function readProjectPrompt(
  project: string, name: string, directory: URL = new URL("../prompts/", import.meta.url), run: Readonly<Record<string, string>> = {},
): Promise<string | Error> {
  const read = (path: string) => readFile(new URL(path, directory), "utf8").catch(() => null);
  const path = (relative: string) => fileURLToPath(new URL(relative, directory));
  const template = await read(`${name}.md`);
  if (template === null) {
    return new Error(`Cannot read the ${name === "base" ? "base prompt" : name === "code" ? "code rules" : "role prompt"} ${path(`${name}.md`)}.`);
  }
  const values = await readValues(project, directory);
  return values instanceof Error ? values : rolePrompt(template, { ...values, ...run }, await read(`../projects/${project}/prompts/${name}.md`), await read(`defaults/${name}.md`));
}

// The shell of a project's values, projects/<project>/prompts/values.json: an object of texts.
async function readValues(project: string, directory: URL): Promise<Record<string, string> | Error> {
  const path = (relative: string) => fileURLToPath(new URL(relative, directory));
  const valuesFile = `../projects/${project}/prompts/values.json`;
  const contents = await readFile(new URL(valuesFile, directory), "utf8").catch(() => null);
  if (contents === null) return new Error(`Cannot read the prompt values ${path(valuesFile)}.`);
  let values: unknown;
  try {
    values = JSON.parse(contents);
  } catch {
    values = null;
  }
  if (values === null || typeof values !== "object" || Array.isArray(values) || !Object.values(values).every((value) => typeof value === "string")) {
    return new Error(`The prompt values ${path(valuesFile)} must be a JSON object of texts.`);
  }
  return values as Record<string, string>;
}

// The shell of a role's templates: each from the project's own projects/<project>/prompts/templates/ when it has that file, otherwise the
// generic one in templates/, each rendered with the project's values.
export async function readRoleTemplates(project: string, role: PromptRole, directory: URL = new URL("../prompts/", import.meta.url)): Promise<Template[] | Error> {
  const values = await readValues(project, directory);
  if (values instanceof Error) return values;
  const templates: Template[] = [];
  for (const name of roleTemplates[role]) {
    const own = await readFile(new URL(`../projects/${project}/prompts/templates/${name}`, directory), "utf8").catch(() => null);
    const text = own ?? await readFile(new URL(`templates/${name}`, directory), "utf8").catch(() => null);
    if (text === null) return new Error(`Cannot read the template ${fileURLToPath(new URL(`templates/${name}`, directory))}.`);
    const rendered = rolePrompt(text, values, null);
    if (rendered instanceof Error) return rendered;
    templates.push({ name, text: rendered });
  }
  return templates;
}

// The prompt of a project's role: its base prompt, prompts/base.md, for the Auditor without the sections for agents that work in the
// repository (auditorBase), the code rules, prompts/code.md, for a role that changes code, its
// templates, and its role prompt, prompts/<role>.md, all rendered with the project's values and rules, and with maxRuntime, the role's
// maxRuntime (roleMaxRuntime), as {{max_runtime}}.
export async function readRolePrompt(
  project: string, role: PromptRole, maxRuntime: string, directory: URL = new URL("../prompts/", import.meta.url),
): Promise<string | Error> {
  const run = { max_runtime: maxRuntime };
  const rolePart = await readProjectPrompt(project, role.toLowerCase(), directory, run);
  if (rolePart instanceof Error) return rolePart;
  const full = await readProjectPrompt(project, "base", directory, run);
  if (full instanceof Error) return full;
  const base = role === "Auditor" ? auditorBase(full) : full;
  const code = codeRoles.includes(role) ? await readProjectPrompt(project, "code", directory, run) : null;
  if (code instanceof Error) return code;
  const templates = await readRoleTemplates(project, role, directory);
  return templates instanceof Error ? templates : withBase(base, code, templates, rolePart);
}
