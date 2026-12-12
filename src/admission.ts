import { createHash } from "node:crypto";
import type { IssueComment } from "./github.ts";
import { markerFields, trusted } from "./questions.ts";
import { firstStep, routeLabels } from "./startup.ts";
import type { FirstStep } from "./startup.ts";

// The admission record (Book chapter 22, "The admission record"): YADA's comments that hold an admitted issue's admission time, its route
// labels, its title, and its text. A head comment holds the first part of the text, and part comments 2 to N hold the rest of a long
// text. Each comment is by the agent login and edited by nobody else. The earliest trusted head counts.

// The values of a record: the admission time, the sorted route labels or null, the title, and the text, or null when unknown.
export type AdmissionValues = Readonly<{ at: string; labels: readonly string[] | null; title: string | null; text: string | null }>;
// The record that counts: url is its head, text the joined text with LF line ends. reason replaces text when a part is missing or the
// joined text has another digest than the head's.
export type AdmissionRecord =
  | Readonly<{ url: string; at: string; labels: readonly string[] | null; title: string | null; text: string | null }>
  | Readonly<{ url: string; at: string; labels: readonly string[] | null; title: string | null; reason: string }>;
// One comment of a record: id names it for the comment stage, "head" or "part-<n>@<digest>".
export type AdmissionComment = Readonly<{ id: string; body: string }>;

const headMarker = "yada-admission:v1";
const partMarker = "yada-admission-text:v1";
const signature = "🤖 **YADA**";
// Each comment has at most 60,000 characters, under GitHub's 65,536. A part of the text takes at most partLength characters of the
// marker's JSON. The other fields of a head, with a title of GitHub's 256 characters, take less than the rest.
export const commentLength = 60_000;
const partLength = 57_000;

const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
// The marker's JSON, with < and > as \u003c and \u003e: no text can end the HTML comment.
const json = (fields: Readonly<Record<string, unknown>>) => JSON.stringify(fields).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
const written = (character: string) => json({ t: character }).length - 8;

// The text in parts, each at most partLength characters as the marker's JSON writes it, split on whole characters.
function split(text: string): string[] {
  const parts: string[] = [];
  let part = "";
  let length = 0;
  for (const character of text) {
    const size = written(character);
    if (length + size > partLength) {
      parts.push(part);
      part = "";
      length = 0;
    }
    part += character;
    length += size;
  }
  return [...parts, part];
}

// The comments of a record in the order that YADA writes them: the parts 2 to N, then the head.
export function admissionComments(values: AdmissionValues): readonly AdmissionComment[] {
  const text = values.text === null ? null : values.text.replace(/\r\n/g, "\n");
  const body = text === null ? null : digest(text);
  const parts = text === null ? [null] : split(text);
  const count = parts.length;
  const later = parts.slice(1).map((part, index): AdmissionComment => ({
    id: `part-${index + 2}@${body}`,
    body: [`<!-- ${partMarker} ${json({ body, part: index + 2, parts: count, text: part })} -->`, signature, "",
      `YADA recorded part ${index + 2} of ${count} of this issue's text at its admission.`].join("\n"),
  }));
  const head = [`<!-- ${headMarker} ${json({ at: values.at, labels: values.labels, title: values.title, body, parts: count, text: parts[0] })} -->`, signature, "",
    "YADA recorded this issue's admission: its time, its route labels, its title, and its text."].join("\n");
  const shown = [...later, { id: "head", body: head }];
  for (const comment of shown) if (comment.body.length > commentLength) throw new Error(`An admission record comment has ${comment.body.length} characters.`);
  return shown;
}

type Head = Readonly<{ comment: IssueComment; at: string; labels: readonly string[] | null; title: string | null; body: string | null; parts: number; text: string | null }>;
type Part = Readonly<{ comment: IssueComment; body: string; part: number; parts: number; text: string }>;

const nullable = (value: unknown) => value === null || typeof value === "string";
const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;

function head(comment: IssueComment): Head | null {
  const fields = markerFields(comment.body, headMarker);
  if (fields === null || typeof fields.at !== "string" || !nullable(fields.title) || !nullable(fields.body) || !nullable(fields.text) || !count(fields.parts)) return null;
  // A text and its digest are both known or both unknown.
  if ((fields.body === null) !== (fields.text === null)) return null;
  const labels = fields.labels;
  if (labels !== null && !(Array.isArray(labels) && labels.every((label) => typeof label === "string"))) return null;
  return {
    comment, at: fields.at, labels: labels as readonly string[] | null, title: fields.title as string | null, body: fields.body as string | null,
    parts: fields.parts as number, text: fields.text as string | null,
  };
}

function part(comment: IssueComment): Part | null {
  const fields = markerFields(comment.body, partMarker);
  if (fields === null || typeof fields.body !== "string" || typeof fields.text !== "string" || !count(fields.part) || !count(fields.parts)) return null;
  return { comment, body: fields.body, part: fields.part as number, parts: fields.parts as number, text: fields.text };
}

// The trusted comments of the agent login, earliest first.
const own = (comments: readonly IssueComment[], login: string) =>
  [...comments].filter((comment) => trusted(comment, login)).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

// The earliest trusted part n of the text with the digest body in parts parts.
const findPart = (comments: readonly IssueComment[], login: string, body: string, n: number, parts: number) =>
  own(comments, login).map(part).find((found) => found !== null && found.body === body && found.part === n && found.parts === parts) ?? null;

// The record that counts, or null without a trusted head.
export function admissionRecord(comments: readonly IssueComment[], login: string): AdmissionRecord | null {
  const found = own(comments, login).map(head).find((candidate) => candidate !== null) ?? null;
  if (found === null) return null;
  const shown = { url: found.comment.url, at: found.at, labels: found.labels, title: found.title };
  if (found.body === null || found.text === null) return { ...shown, text: null };
  let text = found.text;
  for (let n = 2; n <= found.parts; n++) {
    const later = findPart(comments, login, found.body, n, found.parts);
    if (later === null) return { ...shown, reason: `Part ${n} of ${found.parts} of the admission record ${found.comment.url} is missing.` };
    text += later.text;
  }
  if (digest(text) !== found.body) return { ...shown, reason: `The text of the admission record ${found.comment.url} does not match its digest ${found.body}.` };
  return { ...shown, text };
}

// The comment of a record with the ID id that the agent login posted, or null.
export function admissionPosted(comments: readonly IssueComment[], login: string, id: string): IssueComment | null {
  if (id === "head") return own(comments, login).find((comment) => head(comment) !== null) ?? null;
  const [, n, body] = /^part-(\d+)@(.+)$/.exec(id) ?? [];
  if (n === undefined) return null;
  return own(comments, login).map(part).find((found) => found !== null && found.body === body && found.part === Number(n))?.comment ?? null;
}

// The next comment of an issue's record, one for each pass: the first missing part, then the head. null once a record exists.
export function admissionWrite(comments: readonly IssueComment[], login: string, values: AdmissionValues): AdmissionComment | null {
  if (admissionRecord(comments, login) !== null) return null;
  const shown = admissionComments(values);
  const count = shown.length;
  return shown.find((comment, index) => {
    if (comment.id === "head") return true;
    const body = comment.id.slice(comment.id.indexOf("@") + 1);
    return findPart(comments, login, body, index + 2, count) === null;
  }) ?? null;
}

// The admission of an issue (#330 C-3): the time of its record, the record's route labels, and the first step from those labels, the
// issue's parent, and whether the project delivers. Each consumer takes the admission time and the first step from it alone. null
// without a record: the issue waits for it.
export type Admission = FirstStep & Readonly<{ admittedAt: string; labels: readonly string[] | null; record: AdmissionRecord }>;

export function admission(
  record: AdmissionRecord | null, facts: Readonly<{ repository: string; issue: number; parent: number | null }>, delivery: boolean, projectName: string,
): Admission | null {
  if (record === null) return null;
  return { ...firstStep({ ...facts, labels: record.labels }, delivery, projectName), admittedAt: record.at, labels: record.labels, record };
}

// The reason of an admitted issue without a record. In hub mode, the flow writes the record in this pass, and the issue gets no other
// write and no start.
// The admission of an issue from YADA's record in its comments, which the hub pass and the flow share. null without a record.
export function recordedAdmission(
  comments: readonly IssueComment[], agentLogin: string, place: Readonly<{ repository: string; issue: number; parent: number | null }>, projectName: string,
): Admission | null {
  return admission(admissionRecord(comments, agentLogin), place, true, projectName);
}

export const admissionWait = (issue: number) => `Issue #${issue} waits for its admission record.`;

// The route labels of a new record: those of the issue's current labels, sorted, or null when the read does not show all labels.
export function recordLabels(labels: readonly string[] | null): readonly string[] | null {
  return labels === null ? null : routeLabels.filter((label) => labels.includes(label));
}

// The issue text of a record, which the brief "the text of issue #N at its admission" names, or the reason why it is unknown.
export function recordText(record: AdmissionRecord): Readonly<{ title: string; body: string }> | Readonly<{ reason: string }> {
  if ("reason" in record) return { reason: record.reason };
  if (record.title === null || record.text === null) return { reason: `The admission record ${record.url} holds no text.` };
  return { title: record.title, body: record.text };
}

