import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { IssueComment } from "../src/github.ts";

// The admission record (Book chapter 22, "The admission record"): YADA's head comment, and part comments for a long text. The module
// loads inside the tests, as it did while they were marked todo.
const admission = () => import("../src/admission.ts");

const login = "example-author";
const at = "2026-10-31T18:56:35Z";
const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
let clock = Date.parse("2026-10-31T19:00:00Z");
// A comment as readIssueComments returns it: by the agent login and unedited, unless changes say otherwise.
const comment = (body: string, changes: Partial<IssueComment> = {}): IssueComment => {
  const createdAt = new Date(clock += 60_000).toISOString();
  return { id: `IC_${clock}`, url: `https://github.test/issues/1#IC_${clock}`, body, author: login, editor: null, createdAt, lastEditedAt: null, ...changes };
};
// The comments that YADA posts for the values, one per pass, in the order of admissionWrite.
async function posted(values: Parameters<Awaited<ReturnType<typeof admission>>["admissionWrite"]>[2], earlier: IssueComment[] = []) {
  const { admissionWrite } = await admission();
  const comments = [...earlier];
  for (let write = admissionWrite(comments, login, values); write !== null; write = admissionWrite(comments, login, values)) comments.push(comment(write.body));
  return comments;
}

test("a record gives back its time, labels, title, and text: <, >, and --> stay in the marker's JSON, CRLF becomes LF, and null fields stay null", async () => {
  const { admissionRecord, admissionComments } = await admission();
  const title = "Show <b>bold</b> --> titles";
  const text = "A body with <html> and --> and --!>\r\nand a CRLF line.\r\n";
  const comments = await posted({ at, labels: ["bug", "skip-pm"], title, text });
  assert.equal(comments.length, 1);
  const [head] = comments;
  const [first, second] = head.body.split("\n");
  assert.ok(first.startsWith("<!-- yada-admission:v1 {") && first.endsWith("} -->"), first);
  // The marker's JSON writes < and > as < and >, so the text cannot end the HTML comment.
  assert.equal(first.slice("<!-- ".length, -" -->".length).replace(/[^<>]/g, ""), "");
  assert.ok(first.includes("\\u003cb\\u003e") && first.includes("--\\u003e"), first);
  assert.equal(second, "🤖 **YADA**");
  const fields = JSON.parse(first.slice("<!-- yada-admission:v1 ".length, -" -->".length));
  assert.deepEqual(fields, {
    at, labels: ["bug", "skip-pm"], title, body: digest("A body with <html> and --> and --!>\nand a CRLF line.\n"), parts: 1,
    text: "A body with <html> and --> and --!>\nand a CRLF line.\n",
  });
  assert.deepEqual(admissionRecord(comments, login), {
    url: head.url, at, labels: ["bug", "skip-pm"], title, text: "A body with <html> and --> and --!>\nand a CRLF line.\n",
  });
  // Unknown labels and an unknown text give null fields, and one head.
  const unknown = await posted({ at, labels: null, title: null, text: null });
  assert.equal(unknown.length, 1);
  assert.deepEqual(JSON.parse(unknown[0].body.split("\n")[0].slice("<!-- yada-admission:v1 ".length, -" -->".length)),
    { at, labels: null, title: null, body: null, parts: 1, text: null });
  assert.deepEqual(admissionRecord(unknown, login), { url: unknown[0].url, at, labels: null, title: null, text: null });
  // An empty text is a text.
  assert.deepEqual(admissionComments({ at, labels: [], title: "", text: "" }).length, 1);
  assert.deepEqual(admissionRecord(await posted({ at, labels: [], title: "", text: "" }), login)?.text, "");
});

test("a text of 130,000 characters gives three comments of at most 60,000 characters, its two parts first and then the head", async () => {
  const { admissionRecord, admissionComments } = await admission();
  const text = "x".repeat(129_999) + "\n";
  const shown = admissionComments({ at, labels: [], title: "Long", text });
  assert.equal(shown.length, 3);
  assert.deepEqual(shown.map(({ body }) => body.split(" ", 2)[1]), ["yada-admission-text:v1", "yada-admission-text:v1", "yada-admission:v1"]);
  for (const { body } of shown) assert.ok(body.length <= 60_000, String(body.length));
  const parts = shown.map(({ body }) => JSON.parse(body.split("\n")[0].replace(/^<!-- [\w:-]+ /, "").slice(0, -" -->".length)));
  assert.deepEqual(parts.map(({ part, parts: count, body }) => [part, count, body]), [[2, 3, digest(text)], [3, 3, digest(text)], [undefined, 3, digest(text)]]);
  assert.equal(parts[2].text + parts[0].text + parts[1].text, text);
  const comments = await posted({ at, labels: [], title: "Long", text });
  assert.equal(comments.length, 3);
  assert.equal(admissionRecord(comments, login)?.text, text);
  // A text that JSON writes longer, such as < as <, and characters outside the BMP, are split on whole characters.
  for (const long of ["<".repeat(70_000), "😀".repeat(50_000), "a\n".repeat(40_000)]) {
    const split = admissionComments({ at, labels: null, title: null, text: long });
    assert.ok(split.length > 1);
    for (const { body } of split) assert.ok(body.length <= 60_000, String(body.length));
    assert.equal(admissionRecord(await posted({ at, labels: null, title: null, text: long }), login)?.text, long);
  }
});

test("only the earliest trusted head counts, with the earliest trusted part of each number that has its digest, and another digest or a missing part gives a reason", async () => {
  const { admissionRecord, admissionComments } = await admission();
  const text = "y".repeat(130_000);
  const [part2, part3, head] = admissionComments({ at, labels: [], title: "Long", text });
  // Another account's head, and YADA's head that another account edited, do not count. Then the earliest trusted head counts.
  const later = admissionComments({ at: "2026-10-31T20:00:00Z", labels: ["bug"], title: "Other", text: "Other" })[0];
  const forged = comment(later.body, { author: "mallory" });
  const edited = comment(later.body, { editor: "mallory" });
  assert.equal(admissionRecord([forged, edited], login), null);
  const p2 = comment(part2.body);
  const p3 = comment(part3.body);
  const first = comment(head.body);
  const second = comment(later.body);
  assert.equal(admissionRecord([forged, edited, p2, p3, first, second], login)?.at, at);
  assert.equal(admissionRecord([forged, edited, p2, p3, first, second], login)?.text, text);
  // A part with another digest, or by another account, does not count: the earliest part with the head's digest does.
  const otherText = admissionComments({ at, labels: [], title: "Long", text: "z".repeat(130_000) });
  const wrong = comment(otherText[0].body);
  const foreign = comment(part2.body, { author: "mallory" });
  assert.equal(admissionRecord([wrong, foreign, comment(part2.body), p3, first], login)?.text, text);
  // A missing part gives the reason, and so does a joined text with another digest than the head's.
  const missing = admissionRecord([p3, first], login);
  assert.ok(missing !== null && "reason" in missing);
  assert.equal(missing.reason, `Part 2 of 3 of the admission record ${first.url} is missing.`);
  const changed = part2.body.replace(/"text":"y/, "\"text\":\"Y");
  const bad = admissionRecord([comment(changed), p3, first], login);
  assert.ok(bad !== null && "reason" in bad);
  assert.equal(bad.reason, `The text of the admission record ${first.url} does not match its digest ${digest(text)}.`);
  // A head with fields of the wrong type is no head.
  assert.equal(admissionRecord([comment(`<!-- yada-admission:v1 {"at":1,"labels":null,"title":null,"body":null,"parts":1,"text":null} -->\n🤖 **YADA**`)], login), null);
});

test("admissionWrite gives one comment for each pass, the missing parts and then the head, and nothing once a record exists", async () => {
  const { admissionWrite, admissionComments, admissionPosted } = await admission();
  const values = { at, labels: [], title: "Long", text: "w".repeat(130_000) };
  const [part2, part3, head] = admissionComments(values);
  assert.deepEqual(admissionWrite([], login, values), part2);
  const p2 = comment(part2.body);
  assert.deepEqual(admissionWrite([p2], login, values), part3);
  // A part that another account wrote does not count.
  assert.deepEqual(admissionWrite([p2, comment(part3.body, { author: "mallory" })], login, values), part3);
  const p3 = comment(part3.body);
  assert.deepEqual(admissionWrite([p2, p3], login, values), head);
  assert.equal(admissionWrite([p2, p3, comment(head.body)], login, values), null);
  // Any record stops the writes, also one with other values or one whose text does not match.
  assert.equal(admissionWrite([comment(admissionComments({ ...values, at: "2026-10-31T20:00:00Z", text: "short" })[0].body)], login, values), null);
  assert.equal(admissionWrite([comment(head.body)], login, values), null);
  // The comment stage finds a posted comment by its ID before it posts it again.
  assert.equal(admissionPosted([p2, p3], login, part2.id), p2);
  assert.equal(admissionPosted([p2, p3], login, head.id), null);
  assert.equal(admissionPosted([comment(head.body, { author: "mallory" })], login, head.id), null);
  assert.equal(admissionPosted([p2, p3, comment(head.body)], login, head.id)?.body, head.body);
  assert.notEqual(part2.id, part3.id);
});

// The admission of an issue (#330 C-3): its time and its first step from its record, its parent, and the delivery setting. Without a
// record, the issue waits.
const facts = { repository: "example/one", issue: 1, parent: null };
const recordOf = async (labels: readonly string[] | null, title: string | null = "One", text: string | null = "Body of one") => {
  const { admissionRecord } = await admission();
  return admissionRecord(await posted({ at, labels, title, text }), login)!;
};

test("admission gives the record's time and labels, and the first step from the record's labels, the parent, and delivery", async () => {
  const { admission: admit, admissionWait } = await admission();
  assert.equal(admit(null, facts, true, "one"), null);
  assert.equal(admissionWait(7), "Issue #7 waits for its admission record.");
  const plain = await recordOf([]);
  assert.deepEqual(admit(plain, facts, true, "one"), { step: "Product", admittedAt: at, labels: [], record: plain });
  // A sub-issue skips Product. skip-pm skips Product, and a bug or a quickfix skips both.
  assert.equal(admit(plain, { ...facts, parent: 9 }, true, "one")!.step, "Architect");
  assert.equal(admit(await recordOf(["skip-pm"]), facts, true, "one")!.step, "Architect");
  for (const label of ["bug", "quickfix"]) assert.equal(admit(await recordOf([label]), facts, true, "one")!.step, "Worker", label);
  const skipping = await recordOf(["skip-architect"]);
  assert.deepEqual(admit(skipping, facts, true, "one"), { step: "Product", skipsArchitect: true, admittedAt: at, labels: ["skip-architect"], record: skipping });
  // Without delivery, a skip of the Architect fails the request. Unknown labels give a reason.
  assert.equal(admit(skipping, facts, false, "one")!.reason, 'The label skip-architect needs dispatch.delivery in project "one".');
  const unknown = await recordOf(null);
  assert.deepEqual(admit(unknown, facts, true, "one"), {
    step: "Product", admittedAt: at, labels: null, record: unknown,
    reason: "Issue example/one#1 has more than 50 labels or more than 100 label changes. Its labels at the admission are unknown.",
  });
});

test("recordText gives the record's title and text, or the reason why they are unknown", async () => {
  const { recordText } = await admission();
  assert.deepEqual(recordText(await recordOf([], "One", "Body\r\nof one")), { title: "One", body: "Body\nof one" });
  const empty = await recordOf([], null, null);
  assert.deepEqual(recordText(empty), { reason: `The admission record ${empty.url} holds no text.` });
  const missing = { url: "https://github.test/issues/1#IC_1", at, labels: [], title: "One", reason: "Part 2 of 2 of the admission record https://github.test/issues/1#IC_1 is missing." };
  assert.deepEqual(recordText(missing), { reason: missing.reason });
});
