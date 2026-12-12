import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ghRefusal } from "../src/gh-guard.ts";
import type { GuardContext } from "../src/gh-guard.ts";

// The gh guard of login mode (Book chapter 17, "The gh guard"): each command as an agent's bin/gh gets its arguments.
const repositories = ["demo-org/sample-app"];
const as = (role: string, env: GuardContext["env"] = {}): GuardContext => ({ repositories, role, env });
const words = (command: string) => command.split(" ");
const refused = (reason: string) => `yada gh guard: refused: ${reason}.`;

// The commands that the role prompts run, and other reads and writes inside the permitted repository: every role may run them.
const permitted = [
  "pr view 5 --json headRefName,headRefOid", "pr view 5 --json mergeable,headRefOid", "pr view 5 --json closingIssuesReferences",
  "pr diff 5", "pr checks 5", "pr list --state open", "pr status", "issue list --state all --search flaky", "issue view 12 --comments",
  "api repos/demo-org/sample-app/commits/abc/check-runs?check_name=pr-checks&filter=latest --jq .check_runs",
  "api repos/demo-org/sample-app/check-runs/17/annotations", "api /repos/demo-org/sample-app/pulls/5/files --paginate",
  "api https://api.github.com/repos/Demo-Org/Sample-App/issues/5", "api repos/{owner}/{repo}/pulls/5/comments",
  "api user", "api search/issues?q=repo:demo-org/sample-app", "api rate_limit",
  "api graphql -f query={viewer{login}}", "api graphql -F owner=demo-org -f query=query($owner:String!){repositoryOwner(login:$owner){id}}",
  `api graphql -f query=query{repository(owner:"demo-org",name:"sample-app"){issue(number:1){title}}}`,
  "auth status", "auth git-credential get", "repo view", "repo view demo-org/sample-app --json name", "repo clone demo-org/sample-app work -- --depth 1",
  "run view 7 --log", "run list --workflow ci.yml", "workflow list", "release list", "label list", "search issues flaky --repo demo-org/sample-app",
  "status", "--version", "pr merge 5 --help", "", "pr view 5 -R github.com/demo-org/sample-app",
  "pr view https://github.com/demo-org/sample-app/pull/5", "project item-list 1 --owner demo-org",
].map((command) => command === "" ? [] : words(command));

// The writes inside the permitted repository that every role but the Auditor may make.
const writes = [
  ["issue", "comment", "12", "--body-file", "/tmp/tmp.x"], ["pr", "comment", "5", "--body-file", "/tmp/tmp.x"],
  ["pr", "create", "--title", "feat: x", "--body-file", "/tmp/tmp.x", "--base", "dev"], ["pr", "edit", "5", "--body-file", "/tmp/tmp.x"],
  ["pr", "review", "5", "--request-changes", "--body-file", "/tmp/tmp.x"], ["pr", "review", "5", "--comment", "-b", "see https://github.com/other/repo"],
  ["issue", "create", "--title", "bug: x", "--body-file", "/tmp/tmp.x"], ["pr", "ready", "5"], ["issue", "edit", "12", "--title", "New"],
  ["api", "repos/demo-org/sample-app/check-runs", "-f", "name=Paseo review", "-f", "head_sha=abc", "-f", "status=in_progress"],
  ["api", "-X", "PATCH", "repos/demo-org/sample-app/check-runs/17", "-f", "status=completed", "-f", "conclusion=success"],
  ["api", "repos/demo-org/sample-app/issues/12/comments", "-F", "body=@/tmp/tmp.x"],
  ["api", "--method", "PATCH", "repos/demo-org/sample-app/issues/comments/99", "-f", "body=Fixed"],
  ["api", "-X", "DELETE", "repos/demo-org/sample-app/issues/comments/99"],
  ["api", "repos/demo-org/sample-app/pulls/5/comments/7/replies", "-f", "body=Done"],
  ["api", "repos/demo-org/sample-app/pulls/5/reviews", "-f", "event=REQUEST_CHANGES", "-f", "body=x"],
  ["api", "repos/demo-org/sample-app/pulls/5/reviews", "-f", "event=COMMENT", "-f", "body=x"],
  ["api", "-X", "PATCH", "repos/demo-org/sample-app/pulls/5", "-f", "body=new body"],
  ["api", "repos/demo-org/sample-app/issues", "-f", "title=bug", "-f", "body=x"],
  ["api", "repos/demo-org/sample-app/issues/12/reactions", "-f", "content=+1"],
];

test("the guard permits the reads of every role, also the Auditor's, and the commands that the role prompts run in the permitted repository", () => {
  for (const role of ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter", "Auditor"]) {
    for (const args of permitted) assert.equal(ghRefusal(args, as(role)), null, `${role}: ${args.join(" ")}`);
  }
});

test("the guard permits the writes of the roles in the permitted repository, and refuses each of them for the Auditor", () => {
  for (const role of ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"]) {
    for (const args of writes) assert.equal(ghRefusal(args, as(role)), null, `${role}: ${args.join(" ")}`);
  }
  for (const args of writes) assert.equal(ghRefusal(args, as("Auditor")), "yada gh guard: refused: the Auditor only reads GitHub.", args.join(" "));
});

// The approval labels pass a human gate (Book chapter 22): no role adds them. A role removes them and sets other labels, as the role
// prompts say; the owner alone defines labels.
test("the guard refuses each add of an approval label, also on a new issue or pull request, through the REST API, and where it cannot see the labels", () => {
  const gate = (label: string) => refused(`adding the label ${label} passes a human gate: only the owner adds it`);
  const definitions = refused("label definitions are the owner's");
  const cases: [string[], string][] = [
    [["issue", "edit", "12", "--add-label", "agent:spec-approved"], gate("agent:spec-approved")],
    [["issue", "edit", "12", "--add-label=bug,agent:approved"], gate("agent:approved")],
    [["pr", "edit", "5", "--add-label", " Agent:Approved "], gate("agent:approved")],
    [["issue", "edit", "12", "--remove-label", "agent:approved", "--add-label", "agent:spec-approved"], gate("agent:spec-approved")],
    [["issue", "create", "--title", "x", "--label", "agent:approved"], gate("agent:approved")],
    [["issue", "create", "--title", "x", "-l", "bug", "-l", "agent:spec-approved"], gate("agent:spec-approved")],
    [["pr", "create", "-lagent:approved", "--title", "x"], gate("agent:approved")],
    [["pr", "create", "--label=agent:spec-approved", "--title", "x"], gate("agent:spec-approved")],
    [["issue", "create", "--recover", "/tmp/input.json"], refused("gh issue create --recover: the guard cannot see the labels of the recovered input")],
    [["label", "create", "agent:approved"], refused("gh label create: label definitions are the owner's")],
    [["label", "edit", "bug", "--color", "fff"], refused("gh label edit: label definitions are the owner's")],
    [["label", "delete", "bug", "--yes"], refused("gh label delete: label definitions are the owner's")],
    [["label", "clone", "demo-org/sample-app"], refused("gh label clone: label definitions are the owner's")],
    [["api", "repos/demo-org/sample-app/issues/12/labels", "-f", "labels[]=agent:approved"], gate("agent:approved")],
    [["api", "repos/demo-org/sample-app/issues/12/labels", "-f", "labels=agent:spec-approved"], gate("agent:spec-approved")],
    [["api", "repos/demo-org/sample-app/issues/12/labels", "-f", "labels[][name]=agent:approved"], gate("agent:approved")],
    [["api", "-X", "PUT", "repos/demo-org/sample-app/issues/12/labels", "-f", "labels[]=bug", "-f", "labels[]=agent:approved"], gate("agent:approved")],
    [["api", "-X", "PUT", "repos/demo-org/sample-app/issues/12/labels", "--input", "/tmp/labels.json"],
      refused("gh api PUT repos/demo-org/sample-app/issues/12/labels with --input: the guard cannot see its labels")],
    [["api", "repos/demo-org/sample-app/issues/12/labels", "-F", "labels[]=@labels.txt"],
      refused("gh api POST repos/demo-org/sample-app/issues/12/labels with a label from a file: the guard cannot see it")],
    [["api", "repos/demo-org/sample-app/labels", "-f", "name=x"], definitions],
    [["api", "-X", "PATCH", "repos/demo-org/sample-app/labels/bug", "-f", "color=fff"], definitions],
    [["api", "-X", "DELETE", "repos/demo-org/sample-app/labels/bug"], definitions],
    [["api", "repos/demo-org/sample-app/issues", "-f", "title=x", "-f", "labels[]=agent:approved"], gate("agent:approved")],
    [["api", "-X", "PATCH", "repos/demo-org/sample-app/issues/12", "-f", "labels[]=agent:spec-approved"], gate("agent:spec-approved")],
    [["api", "repos/demo-org/sample-app/issues", "-f", "title=x", "-F", "labels[]=@labels.txt"],
      refused("gh api POST repos/demo-org/sample-app/issues with a label from a file: the guard cannot see it")],
    [["api", "-X", "PATCH", "repos/demo-org/sample-app/pulls/5", "-f", "labels[]=agent:approved"], gate("agent:approved")],
  ];
  for (const role of ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"]) {
    for (const [args, expected] of cases) assert.equal(ghRefusal(args, as(role)), expected, `${role}: ${args.join(" ")}`);
  }
});

test("the guard permits the removal of any label and the add of other labels, as the role prompts run them", () => {
  const changes = [
    ["issue", "edit", "12", "--remove-label", "agent:spec-approved"], ["issue", "edit", "12", "--remove-label=agent:approved,agent:spec-approved"],
    ["issue", "edit", "12", "--add-label", "agent:in-progress"], ["pr", "edit", "5", "--add-label", "agent:subtask", "--remove-label", "agent:approved"],
    ["issue", "create", "--title", "x", "--body-file", "/tmp/b", "--label", "bug"], ["issue", "create", "--title", "x", "-l", "backlog,bug"],
    ["pr", "create", "-l", "agent:subtask", "--title", "x"], ["issue", "edit", "12", "--add-label", "agent:spec-ready"],
    ["api", "-X", "DELETE", "repos/demo-org/sample-app/issues/12/labels/agent:approved"], ["api", "-X", "DELETE", "repos/demo-org/sample-app/issues/12/labels"],
    ["api", "repos/demo-org/sample-app/issues/12/labels", "-f", "labels[]=bug"], ["api", "repos/demo-org/sample-app/issues", "-f", "title=x", "-f", "labels[]=backlog"],
  ];
  for (const role of ["Product", "Architect", "Worker", "Reviewer", "Fixer", "Documenter"]) {
    for (const args of changes) assert.equal(ghRefusal(args, as(role)), null, `${role}: ${args.join(" ")}`);
  }
  // The Auditor only reads: also a removal is a write.
  for (const args of changes) assert.equal(ghRefusal(args, as("Auditor")), "yada gh guard: refused: the Auditor only reads GitHub.", args.join(" "));
  // A read of the labels and of the label definitions is no change.
  assert.equal(ghRefusal(["api", "repos/demo-org/sample-app/issues/12/labels"], as("Product")), null);
  assert.equal(ghRefusal(["label", "list", "--limit", "300"], as("Product")), null);
});

test("the guard refuses merges, approvals, closes, reopens, and deletes, through gh's commands and as far as the arguments show them through the API", () => {
  const cases: [string[], string][] = [
    [["pr", "merge", "5", "--squash"], refused("gh pr merge: merging is YADA's write")],
    [["pr", "review", "5", "--approve"], refused("gh pr review --approve: approval is the owner's")],
    [["pr", "review", "5", "-a", "-b", "ok"], refused("gh pr review --approve: approval is the owner's")],
    [["pr", "close", "5"], refused("gh pr close: closing is YADA's write")],
    [["pr", "reopen", "5"], refused("gh pr reopen: reopening is YADA's write")],
    [["issue", "close", "12", "--reason", "completed"], refused("gh issue close: closing is YADA's write")],
    [["issue", "reopen", "12"], refused("gh issue reopen: reopening is YADA's write")],
    [["issue", "delete", "12", "--yes"], refused("gh issue delete: deleting an issue is the owner's write")],
    [["issue", "transfer", "12", "demo-org/other"], refused("gh issue transfer: moving an issue is the owner's write")],
    [["api", "-X", "PUT", "repos/demo-org/sample-app/pulls/5/merge"], refused("merging is YADA's write")],
    [["api", "repos/demo-org/sample-app/merges", "-f", "base=dev", "-f", "head=x"], refused("merging is YADA's write")],
    [["api", "repos/demo-org/sample-app/pulls/5/reviews", "-f", "event=APPROVE"], refused("an approval is the owner's")],
    [["api", "repos/demo-org/sample-app/pulls/5/reviews", "-f", "event=approve"], refused("an approval is the owner's")],
    [["api", "repos/demo-org/sample-app/pulls/5/reviews/3/events", "-F", "event=@/tmp/event"], refused("an approval is the owner's")],
    [["api", "repos/demo-org/sample-app/pulls/5/reviews", "--input", "/tmp/review.json"],
      refused("gh api POST repos/demo-org/sample-app/pulls/5/reviews with --input: the guard cannot see the review's event")],
    [["api", "-X", "PATCH", "repos/demo-org/sample-app/issues/12", "-f", "state=closed"], refused("closing or reopening is YADA's write")],
    [["api", "--method=patch", "repos/demo-org/sample-app/pulls/5", "-f", "state=open"], refused("closing or reopening is YADA's write")],
    [["api", "-X", "PATCH", "repos/demo-org/sample-app/issues/12", "--input", "/tmp/x.json"],
      refused("gh api PATCH repos/demo-org/sample-app/issues/12 with --input: the guard cannot see its labels and its state")],
    [["api", "repos/demo-org/sample-app/pulls/5/reviews/3/dismissals", "-X", "PUT", "-f", "message=x"],
      refused("gh api PUT repos/demo-org/sample-app/pulls/5/reviews/3/dismissals: not a write that YADA's agents make")],
    [["api", "repos/demo-org/sample-app/statuses/abc", "-f", "state=success"], refused("gh api POST repos/demo-org/sample-app/statuses/abc: not a write that YADA's agents make")],
    [["api", "-X", "DELETE", "repos/demo-org/sample-app"], refused("gh api DELETE repos/demo-org/sample-app: not a write that YADA's agents make")],
    [["api", "-X", "DELETE", "repos/demo-org/sample-app/git/refs/heads/dev"], refused("gh api DELETE repos/demo-org/sample-app/git/refs/heads/dev: not a write that YADA's agents make")],
    [["api", "-XPUT", "repos/demo-org/sample-app/contents/a.txt", "-f", "message=x"], refused("gh api PUT repos/demo-org/sample-app/contents/a.txt: not a write that YADA's agents make")],
  ];
  for (const role of ["Worker", "Reviewer"]) {
    for (const [args, expected] of cases) assert.equal(ghRefusal(args, as(role)), expected, `${role}: ${args.join(" ")}`);
  }
});

test("the guard refuses a token's exposure and every change of the host's login, keys, secrets, and gh setup", () => {
  const cases: [string[], string][] = [
    [["auth", "token"], refused("gh auth token: it shows the login's token")],
    [["auth", "token", "--user", "demo-maintainer"], refused("gh auth token: it shows the login's token")],
    [["auth", "status", "--show-token"], refused("gh auth status --show-token shows the login's token")],
    [["auth", "status", "-t"], refused("gh auth status --show-token shows the login's token")],
    ...["login", "logout", "refresh", "switch"].map((sub): [string[], string] => [["auth", sub], refused(`gh auth ${sub}: it changes the host's login`)]),
    [["auth", "setup-git"], refused("gh auth setup-git: it changes the host's git setup")],
    [["config", "set", "git_protocol", "ssh"], refused("gh config set: it changes the host's gh setup")],
    [["secret", "list"], refused("gh secret: it reads or changes secrets")],
    [["secret", "set", "X"], refused("gh secret: it reads or changes secrets")],
    [["variable", "set", "X"], refused("gh variable: it changes the repository's variables")],
    [["ssh-key", "add", "k.pub"], refused("gh ssh-key: it changes the login's keys")],
    [["gpg-key", "list"], refused("gh gpg-key: it changes the login's keys")],
    [["extension", "install", "x/gh-y"], refused("gh extension: it installs code into the host's gh")],
    [["gist", "create", "a.txt"], refused("gh gist: it publishes gists of the login")],
    [["codespace", "list"], refused("gh codespace: it runs codespaces of the login")],
    [["alias", "set", "co", "pr checkout"], refused("gh alias set is not a command that YADA's agents use")],
    [["co", "5"], refused("gh co is not a command that YADA's agents use")],
    [["api", "user/keys"], refused("gh api user/keys: the login's own settings, keys, and grants are not permitted")],
    [["api", "user/emails"], refused("gh api user/emails: the login's own settings, keys, and grants are not permitted")],
  ];
  for (const [args, expected] of cases) assert.equal(ghRefusal(args, as("Worker")), expected, args.join(" "));
});

test("the guard refuses any repository other than the permitted ones, also by GH_REPO or a URL, and organization, admin, and repository-admin commands", () => {
  const other = (flag: string, name: string) => refused(`${flag} names ${name}, which is not a permitted repository`);
  const cases: [string[], string, GuardContext["env"]?][] = [
    [["pr", "view", "5", "-R", "demo-org/other"], other("-R", "demo-org/other")],
    [["pr", "view", "5", "-Rdemo-org/other"], other("-R", "demo-org/other")],
    [["pr", "view", "5", "--repo", "widget-owner/sample-app"], other("--repo", "widget-owner/sample-app")],
    [["issue", "list", "--repo=https://github.com/demo-org/other.git"], other("--repo", "demo-org/other")],
    [["issue", "list", "-R", "ghe.example.com/demo-org/sample-app"], refused("-R names ghe.example.com/demo-org/sample-app, which is not a permitted repository")],
    [["pr", "view", "https://github.com/demo-org/other/pull/5"], refused("the URL names demo-org/other, which is not a permitted repository")],
    [["pr", "list"], refused("GH_REPO names demo-org/other, which is not a permitted repository"), { GH_REPO: "demo-org/other" }],
    [["pr", "list"], refused("GH_HOST names the host ghe.example.com, not github.com"), { GH_HOST: "ghe.example.com" }],
    [["repo", "view", "demo-org/other"], refused("gh repo view names demo-org/other, which is not a permitted repository")],
    [["repo", "clone", "demo-org/other"], refused("gh repo clone names demo-org/other, which is not a permitted repository")],
    ...["create", "delete", "edit", "rename", "archive", "fork", "sync"].map((sub): [string[], string] =>
      [["repo", sub], refused(`gh repo ${sub} is not a command that YADA's agents use`)]),
    [["workflow", "run", "deploy.yml"], refused("gh workflow run is not a command that YADA's agents use")],
    [["workflow", "enable", "ci"], refused("gh workflow enable is not a command that YADA's agents use")],
    [["workflow", "disable", "ci"], refused("gh workflow disable is not a command that YADA's agents use")],
    [["run", "rerun", "7"], refused("gh run rerun is not a command that YADA's agents use")],
    [["run", "cancel", "7"], refused("gh run cancel is not a command that YADA's agents use")],
    [["release", "create", "v1"], refused("gh release create is not a command that YADA's agents use")],
    [["project", "item-edit", "--id", "x"], refused("gh project item-edit is not a command that YADA's agents use")],
    [["cache", "delete", "--all"], refused("gh cache delete is not a command that YADA's agents use")],
    [["api", "repos/demo-org/other/issues"], refused("gh api repos/demo-org/other/issues: demo-org/other is not a permitted repository")],
    [["api", "repos/widget-owner/private/contents/a"], refused("gh api repos/widget-owner/private/contents/a: widget-owner/private is not a permitted repository")],
    [["api", "orgs/demo-org/members"], refused("gh api orgs/demo-org/members: endpoints of organizations, apps, administration, and repositories by ID are not permitted")],
    [["api", "-X", "PUT", "orgs/demo-org/memberships/x"], refused("gh api orgs/demo-org/memberships/x: endpoints of organizations, apps, administration, and repositories by ID are not permitted")],
    [["api", "repositories/123/issues"], refused("gh api repositories/123/issues: endpoints of organizations, apps, administration, and repositories by ID are not permitted")],
    [["api", "user/repos", "-f", "name=x"], refused("gh api POST user/repos: a write outside the permitted repositories")],
    [["api", "--hostname", "ghe.example.com", "user"], refused("gh api --hostname ghe.example.com: only github.com is permitted")],
    [["api", "repos/demo-org/sample-app/hooks", "-f", "name=web"], refused("gh api POST repos/demo-org/sample-app/hooks: not a write that YADA's agents make")],
    [["api", "-X", "PUT", "repos/demo-org/sample-app/collaborators/x"], refused("gh api PUT repos/demo-org/sample-app/collaborators/x: not a write that YADA's agents make")],
    [["api", "repos/demo-org/sample-app/actions/workflows/ci.yml/dispatches", "-f", "ref=dev"],
      refused("gh api POST repos/demo-org/sample-app/actions/workflows/ci.yml/dispatches: not a write that YADA's agents make")],
    [["api"], refused("gh api without an endpoint")],
  ];
  for (const [args, expected, env] of cases) assert.equal(ghRefusal(args, as("Worker", env)), expected, args.join(" "));
  // GH_HOST github.com and GH_REPO of a permitted repository are fine.
  assert.equal(ghRefusal(["pr", "list"], as("Worker", { GH_HOST: "github.com", GH_REPO: "demo-org/sample-app" })), null);
});

test("gh api graphql permits a visible query and refuses a mutation, a subscription, and a query that the guard cannot see", () => {
  const graphql = (...rest: string[]) => ghRefusal(["api", "graphql", ...rest], as("Worker"));
  assert.equal(graphql("-f", 'query=query { search(query: "mutation", type: ISSUE, first: 1) { issueCount } } # mutation'), null);
  assert.equal(graphql("-f", 'query={ repository(owner:"demo-org", name:"sample-app") { description(text: """a mutation""") } }'), null);
  assert.equal(graphql("--raw-field=query={viewer{login}}"), null);
  const mutation = refused("gh api graphql with a mutation: only queries are permitted");
  assert.equal(graphql("-f", "query=mutation { addLabelsToLabelable(input: {}) { clientMutationId } }"), mutation);
  assert.equal(graphql("-f", "query=  mutation($id: ID!) { mergePullRequest(input: {pullRequestId: $id}) { clientMutationId } }", "-F", "id=PR_1"), mutation);
  assert.equal(graphql("-f", "query=query { viewer { login } }\nmutation M { closeIssue(input: {}) { clientMutationId } }"), mutation);
  assert.equal(graphql("-f", "query=subscription { x }"), refused("gh api graphql with a subscription: only queries are permitted"));
  assert.equal(graphql("-F", "query=@/tmp/q.graphql"), refused("gh api graphql with a query from a file: the guard cannot see it"));
  assert.equal(graphql("--input", "/tmp/q.json"), refused("gh api graphql with --input: the guard cannot see the query"));
  assert.equal(graphql("-f", "owner=x"), refused("gh api graphql without a query field"));
});

test("only the Worker, the Fixer, and the Documenter may push through gh, and the Auditor may not write", () => {
  for (const args of [["pr", "update-branch", "5"], ["issue", "develop", "12", "--name", "x"], ["api", "-X", "PUT", "repos/demo-org/sample-app/pulls/5/update-branch"]]) {
    for (const role of ["Worker", "Fixer", "Documenter"]) assert.equal(ghRefusal(args, as(role)), null, `${role}: ${args.join(" ")}`);
    for (const role of ["Product", "Architect", "Reviewer", ""]) assert.equal(ghRefusal(args, as(role)), `yada gh guard: refused: the ${role} does not push.`, `${role}: ${args.join(" ")}`);
    assert.equal(ghRefusal(args, as("Auditor")), "yada gh guard: refused: the Auditor only reads GitHub.");
  }
});

test("the guard's shell exits 0 for a permitted command and 1 with the one-line refusal on stderr", async () => {
  const cli = join(fileURLToPath(new URL("..", import.meta.url)), "src", "gh-guard-cli.ts");
  const run = (args: string[], env: Record<string, string>) => new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH ?? "", ...env }, timeout: 5000 }, (error, stdout, stderr) =>
      done({ status: error ? Number(error.code) : 0, stdout, stderr }));
  });
  const env = { YADA_GITHUB_REPOSITORIES: "demo-org/sample-app", YADA_ROLE: "Reviewer" };
  assert.deepEqual(await run(["pr", "view", "5"], env), { status: 0, stdout: "", stderr: "" });
  assert.deepEqual(await run(["pr", "merge", "5"], env), { status: 1, stdout: "", stderr: `${refused("gh pr merge: merging is YADA's write")}\n` });
  assert.deepEqual(await run(["pr", "list"], { ...env, GH_REPO: "x/y" }), { status: 1, stdout: "", stderr: `${refused("GH_REPO names x/y, which is not a permitted repository")}\n` });
  // Without permitted repositories, every repository is another one.
  assert.deepEqual(await run(["api", "repos/demo-org/sample-app/issues"], { YADA_ROLE: "Reviewer" }),
    { status: 1, stdout: "", stderr: `${refused("gh api repos/demo-org/sample-app/issues: demo-org/sample-app is not a permitted repository")}\n` });
});
