import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RoleFacts } from "./events.ts";
import type { ChangeKey, IssueComment, OwnComment, SubtaskPull } from "./github.ts";

// The read cache of hub mode (Book chapter 21, "The read cache"): two files per issue in .yada/cache/<project>/, each with the issue's
// change key and the time of its read. <issue>.json holds the role facts and comments of readIssueFacts, and <issue>.pulls.json the
// subtask pull requests of readSubtaskPullRequests. A later send pass uses a file only for an equal key and a read under 60 minutes old,
// and a pulls file only when none of its pull requests is open. A missing or malformed file is a miss, so the folder is safe to remove.
// YADA's own comment on an issue goes into its files at once, so that it is not a change (#405).

export type CachedRead = Readonly<{ facts: RoleFacts; comments: readonly IssueComment[] | null }>;
// The file of an issue's role facts, or of its subtask pull requests.
export type CacheKind = "facts" | "pulls";

// The maximum age of a file's read, in milliseconds. A pass reads an unchanged issue again only at this age (#391).
export const cacheAge = 60 * 60 * 1000;

// The text of an issue's file: its read at readAt, with the key that the pass probed before that read.
export function cacheText(issue: number, key: ChangeKey, readAt: string, read: CachedRead): string {
  return JSON.stringify({ version: 1, issue, key, readAt, facts: read.facts, comments: read.comments });
}

// The probed key of an issue for its files, or null: a branch-matched pull request of the issue (branchPulls) that the key does not
// hold has no cross-reference yet, so its opening did not change the key.
export function probedKey(key: ChangeKey | null, branched: readonly number[]): ChangeKey | null {
  return key !== null && branched.every((number) => key.pullRequests.some((pr) => pr.number === number)) ? key : null;
}

// The fields of the issue's file in text, or null: no file, no key, another key, a read that is not under cacheAge old at now, or a
// malformed file.
function current(text: string | null, issue: number, key: ChangeKey | null, now: string): Record<string, any> | null {
  if (text === null || key === null) return null;
  let file: Record<string, any>;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (file === null || typeof file !== "object" || file.version !== 1 || file.issue !== issue) return null;
  if (JSON.stringify(file.key) !== JSON.stringify(key)) return null;
  const age = typeof file.readAt === "string" ? Date.parse(now) - Date.parse(file.readAt) : NaN;
  return age >= 0 && age < cacheAge ? file : null;
}

// The read in the file's text, or null by the rules of current, or for malformed facts or comments.
export function cachedRead(text: string | null, issue: number, key: ChangeKey | null, now: string): CachedRead | null {
  const file = current(text, issue, key, now);
  if (file === null) return null;
  const { facts, comments } = file;
  if (facts?.issue?.number !== issue || !Array.isArray(facts.comments) || !Array.isArray(facts.pullRequests)) return null;
  if (comments !== null && !Array.isArray(comments)) return null;
  return { facts, comments };
}

// The text of an issue's pulls file: its subtask pull requests read at readAt, with the key that the pass probed before that read.
export function pullsText(issue: number, key: ChangeKey, readAt: string, pulls: readonly SubtaskPull[]): string {
  return JSON.stringify({ version: 1, issue, key, readAt, pulls });
}

// The subtask pull requests in the pulls file's text, or null by the rules of current, for a malformed list, or while one of them is
// open: the checks of an open pull request change without a key change.
export function cachedPulls(text: string | null, issue: number, key: ChangeKey | null, now: string): SubtaskPull[] | null {
  const file = current(text, issue, key, now);
  if (file === null || !Array.isArray(file.pulls)) return null;
  const closed = (pull: Record<string, any> | null) => pull !== null && typeof pull === "object" && (pull.state === "CLOSED" || pull.state === "MERGED")
    && Number.isSafeInteger(pull.number) && Array.isArray(pull.closes) && Array.isArray(pull.checks);
  return file.pulls.every(closed) ? file.pulls : null;
}

// A comment's fields in one order, for a comparison.
const commentFields = (comment: IssueComment) => [comment.id, comment.url, comment.body, comment.author, comment.editor, comment.createdAt, comment.lastEditedAt];

// The issue's file in text with YADA's own comment, or null: no file, another issue's file or answer, a malformed file, a file whose key
// is not key, this pass's probe key, or a sign of another change since the read. key keeps a file that this pass did not probe, such
// as a held issue's or one whose write failed, from a key that is newer than its read (#412 review). read is the issue's comments that
// the comment stage read just before its post. They must equal the file's comments, or have the IDs of its facts' comments when the
// file has no comments: an edit of an earlier comment also moves Issue.updatedAt. The answer must show the file's title and body, a
// comment count of the file's and YADA's, the file's last comment before YADA's, and no comment after it. The file takes the issue's
// updatedAt from the answer as its key, so the next probe matches, and keeps its readAt, so a change that neither read shows waits at
// most 60 minutes from the read.
export function ownCommentText(text: string | null, issue: number, own: OwnComment, key: ChangeKey, read: readonly IssueComment[]): string | null {
  if (text === null || own.issue.number !== issue) return null;
  let file: Record<string, any>;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (file === null || typeof file !== "object" || file.version !== 1 || file.issue !== issue || JSON.stringify(file.key) !== JSON.stringify(key)) return null;
  const { facts, comments } = file;
  if (facts?.issue?.number !== issue || !Array.isArray(facts.comments) || !Array.isArray(facts.pullRequests)) return null;
  if (comments !== null && !Array.isArray(comments)) return null;
  const same = comments === null
    ? JSON.stringify(read.map((comment) => comment.id)) === JSON.stringify(facts.comments.map((comment: { id: string }) => comment.id))
    : JSON.stringify(read.map(commentFields)) === JSON.stringify(comments.map(commentFields));
  if (!same) return null;
  const shown = own.issue;
  if (shown.title !== facts.issue.title || shown.body !== facts.issue.body || shown.comments !== facts.comments.length + 1
    || shown.previous !== (facts.comments.at(-1)?.id ?? null) || shown.last !== own.comment.id) return null;
  return JSON.stringify({
    ...file, key: { ...file.key, updatedAt: shown.updatedAt }, facts: { ...facts, comments: [...facts.comments, own.comment] },
    comments: comments === null ? null : [...comments, own.shown],
  });
}

// The issue's pulls file in text with the issue's updatedAt after YADA's own comment, or null: no file, another issue's or a malformed
// file, or a file whose key is not key, this pass's probe key. The subtask pull requests do not change with a comment on the issue, and
// a change of a pull request still changes the key's pull requests. The file keeps its readAt.
export function ownPullsText(text: string | null, issue: number, key: ChangeKey, updatedAt: string): string | null {
  if (text === null) return null;
  let file: Record<string, any>;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (file === null || typeof file !== "object" || file.version !== 1 || file.issue !== issue || !Array.isArray(file.pulls)) return null;
  return JSON.stringify(file.key) === JSON.stringify(key) ? JSON.stringify({ ...file, key: { ...file.key, updatedAt } }) : null;
}

const fileOf = (folder: string, issue: number, kind: CacheKind) => join(folder, kind === "facts" ? `${issue}.json` : `${issue}.pulls.json`);

// The text of the issue's file, or null when it has none.
export async function readCache(folder: string, issue: number, kind: CacheKind = "facts"): Promise<string | null> {
  try {
    return await readFile(fileOf(folder, issue, kind), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// Replaces the issue's file atomically: the text goes to a temporary file, which then takes the file's name. The project lock keeps
// one writer per folder, so a temporary file of a stopped write is only overwritten.
export async function writeCache(folder: string, issue: number, text: string, kind: CacheKind = "facts"): Promise<void> {
  await mkdir(folder, { recursive: true });
  const temporary = `${fileOf(folder, issue, kind)}.tmp`;
  await writeFile(temporary, text);
  await rename(temporary, fileOf(folder, issue, kind));
}

// Puts YADA's own comment into the issue's file by the rules of ownCommentText, and the issue's new updatedAt into its pulls file by the
// rules of ownPullsText. Otherwise a file stays as it is, and the next pass reads again.
export async function recordOwnComment(folder: string, issue: number, own: OwnComment, key: ChangeKey, read: readonly IssueComment[]): Promise<void> {
  if (own.issue.number !== issue) return;
  const text = ownCommentText(await readCache(folder, issue), issue, own, key, read);
  if (text !== null) await writeCache(folder, issue, text);
  const pulls = ownPullsText(await readCache(folder, issue, "pulls"), issue, key, own.issue.updatedAt);
  if (pulls !== null) await writeCache(folder, issue, pulls, "pulls");
}
