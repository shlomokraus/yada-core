// Role results (Book chapter 20): what a finished role run produced, from GitHub alone. It is the newest output of the role's login
// after the event that started the run, in the forms that the role prompts define. Hub mode's flow uses it.

import { pullRequestLead, pullRequestSubtask, roleSignatures, signedBy, singleLogin, type EventLogins, type Role, type RoleEvent, type RoleFacts } from "./events.ts";
import { endMarkers } from "./hub-plan.ts";

export type Verdict = "approved" | "changes-requested" | "manual";
// What makes an approving round no approval: a map row that is not present, after merge, or an approved scope change, or a verification-limit line.
export type ApprovalGap = "row" | "limit";
// comment and review are the URL of the output. reply is the URL of the role's newest signed comment without an output, or null.
export type RoleResult =
  | Readonly<{ result: "spec" | "plan"; revision: number; blocked: boolean; comment: string }>
  | Readonly<{ result: "pr"; number: number; st: number | "brief" }>
  | Readonly<{ result: "docs-pr"; number: number }>
  | Readonly<{ result: "verdict"; kind: Verdict; head: string; round: number | null; review: string; gaps?: readonly ApprovalGap[] }>
  | Readonly<{ result: "blocked" | "ready" | "report"; comment: string }>
  | Readonly<{ result: "stacked"; comment: string; branch: string; head: string; base: string }>
  | Readonly<{ result: "none"; reply: string | null }>;

// The first line of everything that a role writes, from its prompt. A command such as @review, or a marker, may come before it.
export const signatures: Readonly<Record<Role, string>> = roleSignatures;
const signed = signedBy;

// The Reviewer's end markers: a review round, the conflict gate, the closing gate, and the checks gate. The gates are no round.
const sha = "[0-9a-f]{40}";
const roundMarker = new RegExp(`<!-- paseo-review:v1 round=(\\d+) head=(${sha}) verdict=(approved|changes-requested|manual) -->`);
const gateMarker = new RegExp(`<!-- paseo-(?:conflict|closes):v1 head=(${sha}) -->`);
const checksMarker = new RegExp(`<!-- paseo-checks:v1 head=(${sha}) base=${sha} verdict=(changes-requested|manual) -->`);

type Text = Readonly<{ at: string; body: string; url: string }>;
type Found = Readonly<{ at: string; result: RoleResult }>;

// The cells of a table row. A pipe that a backslash escapes stays in its cell.
const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
const delimiter = (row: readonly string[]) => row.every((cell) => /^:?-+:?$/.test(cell));
const bare = (cell: string) => cell.replace(/^[*_`\s]+|[*_`\s]+$/g, "");
const passes = (cell: string) => ["present", "after merge", "approved scope change"].includes(bare(bare(cell).replace(/\.$/, "")).toLowerCase());
// A line of a verification limit after its marks of a quote, a heading, a list, or emphasis, unless it says that there is none.
const limitLine = (line: string) => {
  const text = line.replace(/^(?:\s|>|#|[-*+_]|\d+\.)+/, "");
  const limit = /^verification limits?/i.exec(text);
  return limit !== null && !/^:?\s*none\.?$/i.test(text.slice(limit[0].length).replace(/[*_]/g, "").trim());
};

// The gaps of an approving review body (Book chapter 20), each one time, the row before the limit. A table is a run of lines that start
// with "|". A map is a table whose first line has the cells "Required item" and "Result": each other row, but the delimiter row, passes
// only with the Result "present", "after merge", or "approved scope change". A limit is a line that is no table row and starts with
// "Verification limit".
export function approvalGaps(body: string): readonly ApprovalGap[] {
  const lines = body.split(/\r?\n/);
  let row = false;
  let result: number | null = null;
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].trim().startsWith("|")) { result = null; continue; }
    const line = cells(lines[index]);
    const first = index === 0 || !lines[index - 1].trim().startsWith("|");
    if (first) {
      const header = line.map((cell) => cell.toLowerCase());
      result = header.includes("required item") && header.includes("result") ? header.indexOf("result") : null;
    } else if (result !== null && !delimiter(line) && !passes(line[result] ?? "")) row = true;
  }
  const limit = lines.some((line) => !line.trim().startsWith("|") && limitLine(line));
  return [...row ? ["row" as const] : [], ...limit ? ["limit" as const] : []];
}

function verdict({ body, url: review }: Text): RoleResult | null {
  const round = roundMarker.exec(body);
  if (round !== null) {
    const kind = round[3] as Verdict;
    const gaps = kind === "approved" ? approvalGaps(body) : [];
    const head = round[2], number = Number(round[1]);
    return gaps.length > 0 ? { result: "verdict", kind: "manual", head, round: number, review, gaps } : { result: "verdict", kind, head, round: number, review };
  }
  const gate = gateMarker.exec(body);
  if (gate !== null) return { result: "verdict", kind: "changes-requested", head: gate[1], round: null, review };
  const checks = checksMarker.exec(body);
  return checks === null ? null : { result: "verdict", kind: checks[2] as Verdict, head: checks[1], round: null, review };
}

// The verdict of one review body by the Reviewer's end markers, or null without one. An approving round with gaps is manual. The
// flow's merge rule reads the newest review with it (Book chapter 22).
export const reviewVerdict = (body: string, url: string) => verdict({ at: "", body, url }) as Extract<RoleResult, { result: "verdict" }> | null;

// A spec or a plan: its opening marker and exactly one end marker.
function revision(result: "spec" | "plan", name: "pm" | "architect", { body, url }: Text): RoleResult | null {
  const markers = endMarkers(body, name);
  return body.includes(`[paseo-${name}:${result}]`) && markers.length === 1 ? { result, revision: markers[0].revision, blocked: markers[0].blocked, comment: url } : null;
}

// The Worker's stacked comment (#702): exactly five lines, the Worker's signature, the marker, `Branch: <branch>`, `Head: <commit>`, and
// `Base: <commit>`, with trailing blank lines. A bad line makes it no output.
const stackedLines = new RegExp(`^${signatures.Worker.replace(/\*/g, "\\*")}\\n\\[paseo-worker:stacked\\]\\nBranch: ([A-Za-z0-9._/][A-Za-z0-9._/-]*)\\nHead: (${sha})\\nBase: (${sha})$`);
function stacked({ body, url }: Text): RoleResult | null {
  const lines = stackedLines.exec(body.replace(/\r\n/g, "\n").replace(/\s+$/, ""));
  return lines === null ? null : { result: "stacked", comment: url, branch: lines[1], head: lines[2], base: lines[3] };
}

// The stacked comment of one comment body by the author app, or null when it is none. The flow reads a sub-issue's newest one for the
// branch and the base of a restack (Book chapter 22, "The stack of a sub-issue").
export const stackedComment = (body: string, url: string) => stacked({ at: "", body, url }) as Extract<RoleResult, { result: "stacked" }> | null;

function fix({ body, url }: Text): RoleResult | null {
  if (body.split(/\r?\n/, 1)[0].trimEnd() === "@review" && body.includes("[paseo-fix:ready]")) return { result: "ready", comment: url };
  return body.includes("[paseo-fix:blocked]") ? { result: "blocked", comment: url } : null;
}

// The newest of the found outputs. At equal times the later in the facts' order.
const newest = (found: readonly Found[]) =>
  found.reduce<Found | null>((last, next) => last === null || Date.parse(next.at) >= Date.parse(last.at) ? next : last, null);
const outputs = (texts: readonly Text[], read: (text: Text) => RoleResult | null): Found[] =>
  texts.flatMap((text) => { const result = read(text); return result === null ? [] : [{ at: text.at, result }]; });

// The result of the run that the event started, from the issue's facts after the run ended. The Product Manager, the Architect, the
// Reviewer, and the Fixer write as the reviewer app, the Worker and the Documenter as the author app. Only their texts created after
// the event count: the comments on the issue, or for the Reviewer and the Fixer on the event's pull request, the Reviewer's reviews
// of it, and the pull requests of the Worker and the Documenter. A comment whose body as created is unknown counts as neither.
export function roleResult(role: Role, event: RoleEvent, facts: RoleFacts, logins: EventLogins): RoleResult {
  const login = role === "Worker" || role === "Documenter" ? logins.author : logins.reviewer;
  // In login mode every text has the same author: the role's signature tells whose output it is (Book chapter 20, "Login mode").
  const own = (body: string) => !singleLogin(logins) || signed(body, role);
  const mine = (author: string | null, at: string | null): at is string => author === login && at !== null && Date.parse(at) > Date.parse(event.createdAt);
  const onPullRequest = role === "Reviewer" || role === "Fixer";
  const pullRequest = event.item.type === "pull_request" ? facts.pullRequests.find((pr) => pr.number === event.item.number) : undefined;
  const comments: Text[] = (onPullRequest ? pullRequest?.comments ?? [] : facts.comments)
    .flatMap(({ author, createdAt, body, url }) => mine(author, createdAt) && body !== null && own(body) ? [{ at: createdAt, body, url }] : []);
  const reviews: Text[] = role !== "Reviewer" ? [] : (pullRequest?.reviews ?? [])
    .flatMap(({ author, submittedAt, body, url }) => mine(author, submittedAt) && own(body) ? [{ at: submittedAt, body, url }] : []);
  const pullRequests = onPullRequest ? [] : facts.pullRequests.filter((pr) => mine(pr.author, pr.createdAt) && own(pr.body))
    .map((pr) => ({ ...pr, lead: pullRequestLead(pr.body, facts.issue.number), st: pullRequestSubtask(pr, facts.issue.number) }));

  const found = {
    Product: () => newest(outputs(comments, (text) => revision("spec", "pm", text))),
    Architect: () => newest(outputs(comments, (text) => revision("plan", "architect", text))),
    Worker: () => newest([
      ...pullRequests.flatMap(({ st, number, createdAt }) =>
        st !== null && st !== "docs" ? [{ at: createdAt, result: { result: "pr", number, st } as const }] : []),
      ...outputs(comments, ({ body, url }) => body.includes("[paseo-worker:blocked]") ? { result: "blocked", comment: url } : null),
      ...outputs(comments, stacked),
    ]),
    Reviewer: () => newest(outputs(reviews, verdict)),
    Fixer: () => newest(outputs(comments, fix)),
    // A docs pull request comes before the report that the Documenter posts after it.
    Documenter: () => newest(pullRequests.flatMap(({ lead, number, createdAt }) => lead === "docs" ? [{ at: createdAt, result: { result: "docs-pr", number } as const }] : []))
      ?? newest(outputs(comments, ({ body, url }) => signed(body, "Documenter") ? { result: "report", comment: url } : null)),
  }[role]();
  if (found !== null) return found.result;
  const reply = newest(outputs([...comments, ...reviews], ({ body, url }) => signed(body, role) ? { result: "none", reply: url } : null));
  return reply?.result ?? { result: "none", reply: null };
}
