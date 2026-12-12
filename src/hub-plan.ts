// The plan comment of the Architect (Book chapter 17): the revision and blocked flag of its marker, and each `### ST-n` subtask
// under `## Subtasks` with the predecessors that its `Depends on:` line names. The plan gate and hub mode's
// delivery use it.

// The revision, blocked flag, and base commit of each end marker in a comment, `<!-- paseo-<name>:v1 revision=R blocked=B commit=SHA -->`,
// where `commit=SHA` may be absent: `architect` for a plan, `pm` for a spec. The drift check compares a plan's commit with the base
// branch (Book chapter 22, "The drift check").
export function endMarkers(body: string, name: "architect" | "pm"): { revision: number; blocked: boolean; commit?: string }[] {
  const marker = new RegExp(`<!-- paseo-${name}:v1 revision=(\\d+) blocked=(true|false)(?: commit=([0-9a-f]+))? -->`, "g");
  return [...body.matchAll(marker)].map(([, revision, blocked, commit]) =>
    ({ revision: Number(revision), blocked: blocked === "true", ...commit === undefined ? {} : { commit } }));
}

// A predecessor is `ST-k` of the same plan, `#N ST-k` of issue N, or `#N` for the whole issue N.
export type HubSubtask = Readonly<{ id: string; number: number; title: string; dependsOn: readonly string[] }>;
export type HubPlan = Readonly<{ revision: number; blocked: boolean; subtasks: readonly HubSubtask[] }>;

const heading = /^ {0,3}#{1,6}\s/;
const listItem = /^\s*(?:[-*+]|\d+[.)])\s/;
const dependsLine = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*)?Depends on\b(?:\*\*)?\s*:?(?:\*\*)?\s*(.*)$/i;
const none = /^\s*(?:(?:none|nothing|no other)\b|—)/i;
const reference = /ST-\d|#\d/;
// An aside reason at the end of the first sentence: `ST-4, for C-4`, `ST-1, only to avoid a conflict`.
const reason = /(?<=[\s,])(?:which|so that|because|only to|for)\b.*/is;
// One part of a first sentence: a comma, a head word, a reference `ST-k` or a range `ST-a through ST-b`, each also after `#N`, or
// `#N` alone.
const part = /\s*(?:,|and\b|merged into main\b|merged first\b|merged\b|completed\b|(?:#(\d+)\s+)?ST-(\d+)(?:\s*(?:to|through|–)\s*ST-(\d+))?\b|#(\d+)\b)\s*/iy;
// Each reference in a text, in the groups of `part`.
const anyReference = /(?:#(\d+)\s+)?ST-(\d+)(?:\s*(?:to|through|–)\s*ST-(\d+))?\b|#(\d+)\b/gi;

// The text of the first `Depends on` line of a subtask, to the end of its list item: a blank line, the next list item, or a heading.
function dependsText(lines: readonly string[]): string | null {
  const at = lines.findIndex((line) => dependsLine.test(line));
  if (at === -1) return null;
  const text = [dependsLine.exec(lines[at])![1]];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === "" || listItem.test(line) || heading.test(line)) break;
    text.push(line.trim());
  }
  return text.join(" ");
}

// The predecessors that one match of `part` or `anyReference` names: none for a comma or a head word, and null for a reversed range.
function named([, issue, first, last, whole]: RegExpMatchArray): string[] | null {
  if (whole !== undefined) return [`#${Number(whole)}`];
  if (first === undefined) return [];
  const from = Number(first);
  const to = last === undefined ? from : Number(last);
  if (to < from) return null;
  return Array.from({ length: to - from + 1 }, (_, at) => issue === undefined ? `ST-${from + at}` : `#${Number(issue)} ST-${from + at}`);
}

// The references of a first sentence that holds only references, commas, the head words, asides in brackets, and one aside reason at
// its end, or null.
function headReferences(sentence: string): string[] | null {
  let head = sentence;
  for (let before = ""; before !== head;) {
    before = head;
    head = head.replace(/\(([^()]*)\)/g, (aside, inside: string) => reference.test(inside) ? aside : "");
  }
  const end = reason.exec(head);
  if (end !== null && !reference.test(end[0])) head = head.slice(0, end.index);
  const found: string[] = [];
  part.lastIndex = 0;
  while (part.lastIndex < head.length) {
    const match = part.exec(head);
    const names = match === null ? null : named(match);
    if (names === null) return null;
    found.push(...names);
  }
  return found.length === 0 ? null : found;
}

// Each reference in the whole line, whatever words are around it, such as `Not ready. It waits for ST-4 and the coordinator's go.`, or null
// for a line without one or with a reversed range.
function lineReferences(text: string): string[] | null {
  const found: string[] = [];
  for (const match of text.matchAll(anyReference)) {
    const names = named(match);
    if (names === null) return null;
    found.push(...names);
  }
  return found.length === 0 ? null : found;
}

// The predecessors that a `Depends on` line names, without the subtask itself and without `#N` of the plan's own issue: none for
// `None`, `nothing`, or `no other` at the start. Otherwise the references of a first sentence that holds only references, or else each
// reference in the line. null when the line has no reference.
function predecessors(sentence: string, text: string, self: number, issue?: number): string[] | null {
  const found = none.test(sentence) ? [] : headReferences(sentence) ?? lineReferences(text);
  if (found === null) return null;
  return [...new Set(found)].filter((other) => other !== `ST-${self}` && (issue === undefined || other !== `#${issue}`));
}

// A plan comment's subtasks in plan order with their predecessors, or the reason why the plan cannot be read. issue is the number of
// the plan's issue, when known.
export function hubPlan(body: string, issue?: number): HubPlan | string {
  const markers = endMarkers(body, "architect");
  if (markers.length === 0) return "it has no plan marker";
  if (markers.length > 1) return "it has more than one plan marker";
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => /^## +Subtasks\b/.test(line));
  const end = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
  const section = start === -1 ? [] : lines.slice(start + 1, end === -1 ? lines.length : end);
  const heads = section.flatMap((line, index) => /^#{3,6} +ST-/.test(line) ? [index] : []);
  if (heads.length === 0) return "it has no ST-n heading under ## Subtasks";
  const read: { number: number; title: string; dependsOn: string[]; local: number[] }[] = [];
  for (const at of heads) {
    const head = /^#{3,6} +ST-(\d+): +(\S.*?)\s*$/.exec(section[at].replace(/ \((?:new|changed)\)/g, ""));
    if (head === null) return `its heading "${section[at]}" cannot be read`;
    const number = Number(head[1]);
    if (read.some((subtask) => subtask.number === number)) return `its ST-${number} repeats`;
    const next = section.findIndex((line, index) => index > at && heading.test(line));
    const text = dependsText(section.slice(at + 1, next === -1 ? section.length : next));
    if (text === null) return `its ST-${number} has no Depends on line`;
    const line = text.replace(/[*`]/g, "");
    const sentence = line.split(/\.(?:\s|$)/)[0].trim();
    const dependsOn = predecessors(sentence, line, number, issue);
    if (dependsOn === null) return `its ST-${number} has a Depends on line that cannot be read: "${sentence}"`;
    // Only the predecessors in this plan can be checked here: they must be its subtasks, without a cycle.
    const local = dependsOn.flatMap((other) => other.startsWith("ST-") ? [Number(other.slice(3))] : []);
    read.push({ number, title: head[2], dependsOn, local });
  }
  for (const subtask of read) {
    const unknown = subtask.local.find((number) => !read.some((other) => other.number === number));
    if (unknown !== undefined) return `its ST-${subtask.number} depends on ST-${unknown}, which the plan does not have`;
  }
  // Kahn's order: a subtask is placed once each predecessor is placed. Subtasks that are never placed lie on a cycle.
  const placed = new Set<number>();
  for (;;) {
    const ready = read.filter((subtask) => !placed.has(subtask.number) && subtask.local.every((number) => placed.has(number)));
    if (ready.length === 0) break;
    for (const subtask of ready) placed.add(subtask.number);
  }
  if (placed.size !== read.length) return "its Depends on lines form a cycle";
  return {
    revision: markers[0].revision, blocked: markers[0].blocked,
    subtasks: read.map(({ number, title, dependsOn }) => ({ id: `ST-${number}`, number, title, dependsOn })),
  };
}

// For each line, whether it is a fence line or inside a fenced code block. A fence opens with three or more backticks or tildes, but
// a backtick run with a backtick after it opens none. It closes with a bare run of the same character that is at least as long.
function fenced(lines: string[]): boolean[] {
  let fence: string | null = null;
  return lines.map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null) {
      if (!marker || (marker[0] === "`" && line.slice(line.indexOf(marker) + marker.length).includes("`"))) return false;
      fence = marker;
    } else if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
    return true;
  });
}

// The text of subtask st under `## Subtasks`: from its `### ST-n` heading to the next heading of level 3 or less, or to the end of the
// section, without trailing blank lines or the plan's end marker. A heading line in a fenced code block does not count. null when the
// plan has no such subtask. A sub-issue's description holds it (Book chapter 13).
export function subtaskText(body: string, st: string): string | null {
  const lines = body.split(/\r?\n/);
  const code = fenced(lines);
  const start = lines.findIndex((line, index) => !code[index] && /^## +Subtasks\b/.test(line));
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && !code[index] && /^#{1,2}\s/.test(line));
  const stop = end === -1 ? lines.length : end;
  const at = lines.findIndex((line, index) => {
    const head = index > start && index < stop && !code[index] ? /^#{3,6} +(ST-\d+)\b/.exec(line) : null;
    return head !== null && `ST-${Number(head[1].slice(3))}` === st;
  });
  if (at === -1) return null;
  const next = lines.findIndex((line, index) => index > at && index < stop && !code[index] && /^ {0,3}#{1,3}\s/.test(line));
  const text = lines.slice(at, next === -1 ? stop : next);
  while (text.length > 0 && (text.at(-1)!.trim() === "" || endMarkers(text.at(-1)!, "architect").length > 0)) text.pop();
  return text.join("\n");
}
