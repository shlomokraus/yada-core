// Role events (Book chapter 19): YADA's rules for the GitHub events that start a role's agent, which match the Paseo Hub's trigger
// matching, and YADA's @fix, over one admitted issue's facts. Dispatch does not use them yet.

import { commandKey } from "./questions.ts";

export type Role = "Product" | "Architect" | "Worker" | "Documenter" | "Reviewer" | "Fixer";
// The Hub's names of the events: an issue comment created, a comment on a pull request created, a pull request opened, and a review.
export type EventKind = "issue_comment_created" | "pull_request_comment_created" | "pull_request_created" | "pull_request_review";

// An issue or a pull request as the facts hold it. author is the login, with [bot] for an app, or null for a deleted account.
export type ItemFacts = Readonly<{ number: number; url: string; title: string; body: string; author: string | null }>;
// The issue or pull request that an event is on, as the Hub gives it in the event's context.
export type EventItem = ItemFacts & Readonly<{ type: "issue" | "pull_request" }>;
// A comment with its body as created: null when the comment was edited and GitHub does not show its first version.
export type EventComment = Readonly<{ id: string; url: string; body: string | null; createdAt: string; author: string | null }>;
// A review with its current body. submittedAt is null for a pending review. When GitHub gives them: state is the review's state, such
// as APPROVED, CHANGES_REQUESTED, COMMENTED, or DISMISSED, and commit the head that it names, or null when that commit is gone. The AI
// review's verdict needs both (Book chapter 22, "The AI review").
export type EventReview = Readonly<{ id: string; url: string; body: string; submittedAt: string | null; author: string | null; state?: string; commit?: string | null }>;
// labels holds the names of the pull request's labels, branch its head branch, and closes the numbers of the issues of the same
// repository that its merge closes. merged is present only for a merged pull request: its merge commit, the branch that it merged
// into, and the merge time.
export type EventPullRequest = ItemFacts & Readonly<{
  id: string; createdAt: string; labels: readonly string[]; branch: string; closes: readonly number[]; comments: readonly EventComment[];
  reviews: readonly EventReview[]; merged?: Readonly<{ commit: string; base: string; at: string }>;
}>;
// One admitted issue: its comments, and every pull request of the same repository that cross-references it. A pull request's events
// are the issue's when its body names the issue (belongsTo) or its facts tie it to the issue (pullRequestSubtask).
export type RoleFacts = Readonly<{ issue: ItemFacts; comments: readonly EventComment[]; pullRequests: readonly EventPullRequest[] }>;
// The project owner's login, and the bot logins of the author and reviewer apps, with [bot].
export type EventLogins = Readonly<{ owner: string; author: string; reviewer: string }>;

// id is the GitHub node ID of the comment, review, or pull request. issue is the number of the issue or pull request that it is on.
// keyId is present only on an event that joins an earlier round of its role on the same pull request (Book chapter 19, "The key"): the
// node ID of the round's first event.
export type RoleEvent = Readonly<{
  role: Role; id: string; issue: number; kind: EventKind; createdAt: string; author: string | null; url: string; item: EventItem; keyId?: string;
}>;

// The first line of everything that a role writes, from its prompt. A command such as @review, or a marker, may come before it.
export const roleSignatures: Readonly<Record<Role, string>> = {
  Product: "📋 **Product Manager**", Architect: "🏛️ **Architect**", Worker: "🔨 **Worker**",
  Reviewer: "🔍 **Reviewer**", Fixer: "🛠️ **Fixer**", Documenter: "📚 **Documenter**",
};
// Whether a role signed the text: one of its first two lines starts with the role's signature.
export const signedBy = (body: string, role: Role) => body.split(/\r?\n/, 2).some((line) => line.startsWith(roleSignatures[role]));

// Login mode (Book chapter 19, "Login mode"): one ordinary login is the owner, the author, and the reviewer, so YADA cannot tell their
// texts apart by the author.
export const singleLogin = (logins: EventLogins) => logins.author === logins.owner && logins.reviewer === logins.owner;

// Agent text: one of the first three lines of the body starts with a role's signature, with an agent's signature, such as YADA's
// "🤖 **YADA**", a Chief's "🤖 **the coordinator**", or "🧑‍💻 **Paseo agent**", or with a yada marker other than the decision marker. The prompts tell every agent to sign
// everything it posts on the first line, or on the second line after a command. The owner's text is unsigned.
export function agentSigned(body: string): boolean {
  const signs = [...Object.values(roleSignatures), "🤖 **", "🧑‍💻 **Paseo agent**", "<!-- yada-"];
  // The owner's decision marker is no agent's: a short decision can have it on its third line.
  return body.split(/\r?\n/, 3).some((line) => signs.some((sign) => line.startsWith(sign)) && !line.startsWith("<!-- yada-decision:"));
}

type Authored = Readonly<{ author: string | null; body: string }>;
// The owner's text for a decision or a note (Book chapter 22): the owner's or the author app's. In login mode the login's text that is
// no agent text.
export function ownerText({ author, body }: Authored, logins: EventLogins): boolean {
  if (!singleLogin(logins)) return author === logins.owner || author === logins.author;
  return author === logins.owner && !agentSigned(body);
}

// A command of the owner or of YADA: an issue command, or @fix. The owner's or the author app's comment. In login mode the login's
// comment that is YADA's command, with the command marker on its last line, or that is no agent text: the owner's command by hand.
export function commandBy({ author, body }: Authored, logins: EventLogins): boolean {
  if (!singleLogin(logins)) return author === logins.owner || author === logins.author;
  return author === logins.owner && (commandKey(body) !== null || !agentSigned(body));
}

// A @review that starts its own round: the owner's, or YADA's command, the author app's with the command marker. In login mode the
// login's comment that is YADA's command or no agent text. A role's signed @review, such as the Worker's or the Fixer's, can join a round.
function roundCommand({ author, body }: Authored, logins: EventLogins): boolean {
  if (!singleLogin(logins)) return author === logins.owner || (author === logins.author && commandKey(body) !== null);
  return author === logins.owner && (commandKey(body) !== null || !agentSigned(body));
}

// The Reviewer's review: the reviewer app's. In login mode the login's review that the Reviewer signed, so that the owner's own review
// is none.
export function reviewerReview({ author, body }: Authored, logins: EventLogins): boolean {
  return author === logins.reviewer && (!singleLogin(logins) || signedBy(body, "Reviewer"));
}

// The Hub's pattern filter: the comment body starts with the command, case-sensitively.
const issueCommands: readonly (readonly [string, Role])[] = [["@pm", "Product"], ["@architect", "Architect"], ["@worker", "Worker"], ["@documenter", "Documenter"]];
const reviewCommand = "@review";
// YADA's command of the Fixer on a pull request, which the retry of a blocked Fixer posts. The Hub has no such trigger.
const fixCommand = "@fix";
// The Fixer's marker: the verdict line of a review's head, never a quote of it later in the body.
const changesRequested = "[paseo-review:changes-requested]";

// The head of a body: its first line, and the first non-blank line after it (after a signature line).
const headLines = (body: string): readonly string[] => {
  const [first = "", ...rest] = body.split(/\r?\n/);
  return [first, rest.find((line) => line.trim() !== "") ?? ""];
};

// What the lead of a pull request's body names for issue N: n for "ST-<n> of #N", "docs" for one of the Documenter's leads, or null.
// The lead is a line of its head. N matches exactly: #45 is not #456.
export function pullRequestLead(body: string, issue: number): number | "docs" | null {
  for (const line of headLines(body)) {
    const subtask = new RegExp(`^ST-(\\d+) of #${issue}(?!\\d)`).exec(line);
    if (subtask !== null) return Number(subtask[1]);
    if (new RegExp(`^(Docs for|Docs audit for|Docs consistency, found while documenting) #${issue}(?!\\d)`).test(line)) return "docs";
  }
  return null;
}

// The facts of a pull request that tie it to an issue: its body, its labels, its head branch, and the numbers of the issues of the
// same repository that its merge closes.
export type PullRequestTies = Readonly<{ body: string; labels: readonly string[]; branch: string; closes: readonly number[] }>;

// What a pull request delivers for issue N (Book chapter 22, "Pull requests"), by these facts in this order: its lead with its label,
// ST-<n> of #N with agent:subtask for n and a Documenter's lead with agent:docs for "docs"; else the label agent:subtask and a closing
// reference to N; else a head branch that starts with yada/issue-N-. The last two give n of a branch yada/issue-N-st-<n>-…, or else
// "brief", the issue's own brief. A pull request labeled agent:docs counts only by its lead. null for none.
export function pullRequestSubtask(pr: PullRequestTies, issue: number): number | "docs" | "brief" | null {
  const lead = pullRequestLead(pr.body, issue);
  if (lead !== null && pr.labels.includes(lead === "docs" ? "agent:docs" : "agent:subtask")) return lead;
  if (pr.labels.includes("agent:docs")) return null;
  const prefix = `yada/issue-${issue}-`;
  const branched = pr.branch.startsWith(prefix);
  if (!branched && !(pr.labels.includes("agent:subtask") && pr.closes.includes(issue))) return null;
  const st = branched ? /^st-(\d+)(?:-|$)/.exec(pr.branch.slice(prefix.length)) : null;
  return st ? Number(st[1]) : "brief";
}

// One open or merged pull request of the repository in the pass's branch list (Book chapter 19, "The branch list"): its number and its
// head branch.
export type BranchPull = Readonly<{ number: number; branch: string }>;

// The numbers of the pull requests in the branch list whose head branch starts with yada/issue-N-, in ascending number. GitHub can add
// the cross-reference of such a pull request to issue N many minutes after it opens. N matches exactly: yada/issue-17270- is not #1727.
export function branchPulls(pulls: readonly BranchPull[], issue: number): number[] {
  const prefix = `yada/issue-${issue}-`;
  return pulls.filter((pr) => pr.branch.startsWith(prefix)).map((pr) => pr.number).sort((a, b) => a - b);
}

// Whether a pull request's body names the issue: its lead does, or the body contains "Part of #N".
export function belongsTo(body: string, issue: number): boolean {
  return pullRequestLead(body, issue) !== null || new RegExp(`Part of #${issue}(?!\\d)`).test(body);
}

// Whether the body of a pull request or a Worker comment comes from a run on an earlier scope of issue N (Book chapter 19, "Earlier
// scopes"): it names the text of issue #N at one or more admission times, and none of them is admittedAt. The time is an ISO 8601
// time in UTC, which any character but a digit can follow. A time without a fraction names its whole second, so it matches an admission
// in that second (#567); a time with a fraction names one instant. A body that names no such time is not.
export function earlierScope(body: string, issue: number, admittedAt: string): boolean {
  const time = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z";
  const admitted = Date.parse(admittedAt);
  const named = [...body.matchAll(new RegExp(`the text of issue #${issue} at its admission of (${time})(?!\\d)`, "g"))]
    .map((match) => ({ at: Date.parse(match[1]), fraction: match[2] !== undefined })).filter(({ at }) => !Number.isNaN(at));
  const current = ({ at, fraction }: { at: number; fraction: boolean }) => fraction ? at === admitted : Math.floor(admitted / 1000) * 1000 === at;
  return named.length > 0 && !named.some(current);
}

// The role events of one issue that were created at or after since, its admission time, in creation order. Equal times keep the
// facts' order: the issue's comments, then each pull request with its opening, comments, and reviews. A pull request of a run on an
// earlier scope (earlierScope) gives none. An event that joins an earlier round has keyId (rounds). Returns the reason instead when a
// comment that could start a role has no known body as created.
export function roleEvents(facts: RoleFacts, logins: EventLogins, since: string): readonly RoleEvent[] | string {
  const after = (time: string) => Date.parse(time) >= Date.parse(since);
  // The Hub's from_users filter: the exact login, with [bot] for an app.
  const commenter = (author: string | null) => author === logins.owner || author === logins.author;
  const reviewer = (author: string | null) => commenter(author) || author === logins.reviewer;
  // In login mode a command must also be YADA's or the owner's by its text (commandBy).
  const commanded = (comment: EventComment) => commandBy({ author: comment.author, body: comment.body ?? "" }, logins);
  const found: RoleEvent[] = [];
  // The node IDs of the commands of the owner and YADA's commands, which start their own round.
  const commands = new Set<string>();
  const add = (role: Role, kind: EventKind, source: { id: string; url: string; author: string | null }, createdAt: string, item: EventItem) =>
    found.push({ role, id: source.id, issue: item.number, kind, createdAt, author: source.author, url: source.url, item });

  const issue: EventItem = { type: "issue", ...facts.issue };
  for (const comment of facts.comments) {
    if (!after(comment.createdAt) || !commenter(comment.author)) continue;
    const body = comment.body;
    if (body === null) return unknownBody(comment);
    const role = issueCommands.find(([command]) => body.startsWith(command))?.[1];
    if (role && commanded(comment)) add(role, "issue_comment_created", comment, comment.createdAt, issue);
  }
  for (const pr of facts.pullRequests) {
    if (!belongsTo(pr.body, facts.issue.number) && pullRequestSubtask(pr, facts.issue.number) === null) continue;
    if (earlierScope(pr.body, facts.issue.number, since)) continue;
    const item: EventItem = { type: "pull_request", number: pr.number, url: pr.url, title: pr.title, body: pr.body, author: pr.author };
    if (after(pr.createdAt) && reviewer(pr.author)) add("Reviewer", "pull_request_created", pr, pr.createdAt, item);
    for (const comment of pr.comments) {
      if (!after(comment.createdAt) || !reviewer(comment.author)) continue;
      if (comment.body === null) return unknownBody(comment);
      if (comment.body.startsWith(reviewCommand)) {
        add("Reviewer", "pull_request_comment_created", comment, comment.createdAt, item);
        if (roundCommand({ author: comment.author, body: comment.body }, logins)) commands.add(comment.id);
      }
      else if (comment.body.startsWith(fixCommand) && commenter(comment.author) && commanded(comment)) add("Fixer", "pull_request_comment_created", comment, comment.createdAt, item);
    }
    for (const review of pr.reviews) {
      if (review.submittedAt === null || !after(review.submittedAt) || !reviewerReview(review, logins)) continue;
      if (headLines(review.body).some((line) => line.startsWith(changesRequested))) add("Fixer", "pull_request_review", review, review.submittedAt, item);
    }
  }
  return rounds(found.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)), facts.pullRequests, logins, commands);
}

// The rounds of each pull request (Book chapter 19, "The key"), over events in creation order. A Reviewer event joins the round of the
// previous Reviewer event of its pull request when the reviewer app submitted no review of it after that event and at or before this
// one, unless it is in commands. A change-request review joins the round of the previous change-request review of its pull request when
// no Reviewer event of it lies after that review and at or before this one. Every other event starts a round. A joined event gets keyId,
// the node ID of its round's first event.
function rounds(events: readonly RoleEvent[], pullRequests: readonly EventPullRequest[], logins: EventLogins, commands: ReadonlySet<string>): RoleEvent[] {
  const previous = new Map<string, RoleEvent>();
  const within = (time: string, from: RoleEvent, to: RoleEvent) => Date.parse(time) > Date.parse(from.createdAt) && Date.parse(time) <= Date.parse(to.createdAt);
  return events.map((event) => {
    const reviewerRound = event.role === "Reviewer";
    if (event.item.type !== "pull_request" || !(reviewerRound || event.kind === "pull_request_review")) return event;
    const slot = `${event.role}#${event.item.number}`;
    const last = previous.get(slot);
    const ended = last === undefined || commands.has(event.id) || (reviewerRound
      ? (pullRequests.find((pr) => pr.number === event.item.number)?.reviews ?? [])
        .some((review) => reviewerReview(review, logins) && review.submittedAt !== null && within(review.submittedAt, last, event))
      : events.some((other) => other.role === "Reviewer" && other.item.number === event.item.number && other.item.type === "pull_request" && within(other.createdAt, last, event)));
    const joined: RoleEvent = ended ? event : { ...event, keyId: last.keyId ?? last.id };
    previous.set(slot, joined);
    return joined;
  });
}

const unknownBody = (comment: EventComment) => `Comment ${comment.url} was edited, and GitHub does not show its first version.`;
