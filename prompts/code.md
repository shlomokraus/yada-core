# Code rules

These rules apply only to the roles that change code. The order of rules of the base prompt applies
to them too.

### Start from an isolated worktree

- Start in the prepared worktree that your first message names, at its base commit from
  `origin/{{base_branch}}`; never implement a task in the primary checkout or directly on `{{base_branch}}`.
- Use one worktree and one `yada/<short-task>` branch per task. Inspect `git status` before editing
  and preserve all user-owned or unrelated changes.
- Before the final checks, fetch `origin/{{base_branch}}` and merge it into the branch. Then run the final
  checks on the merged branch. Never rewrite a shared branch, force-push, or run destructive Git
  cleanup without explicit user authorization.
- One exception: a stacked branch. That is a branch that a `Stack:` line of your command names,
  or whose pull request has the branch of another pull request as its base. Do not merge
  `origin/{{base_branch}}` into it: where these rules say `origin/{{base_branch}}`, use the base branch of its pull
  request. When a `Stack:` line of your command names it, rebase it as your role prompt says
  and push it with `--force-with-lease`, also after its pull request opens. For this branch, this
  exception wins over the other rules of these code rules on `origin/{{base_branch}}` and on force pushes.

{{block:task_key}}

{{block:book_upkeep}}

### Commit and verify focused changes

{{block:commit_format}}
{{block:release_gate}}
- Commit and push each piece as soon as it passes.
- Your `maxRuntime` is {{max_runtime}}. Run `date -u` as your first command and keep its time as your
  start time. Run `date -u` again before each long command. When half of your `maxRuntime` is gone,
  push your commits and post your handoff before you start a new command.
- When half of your `maxRuntime` is gone, stop fixing: open or update the pull request with what
  passes, and list each test that still fails, with its error and what you tried. This partial
  handoff is the one exception to finishing verification first ("Automated review loop" and
  the first step of "Definition of done"); start its Verification section with "Partial handoff".

### Pull requests and deployment

- Push logical commits as work progresses. Open a pull request with a Conventional Commit title and
  a body that follows the pull_request.md template below:
  {{pr_contents}}.
  `gh pr create --body` skips the template, so follow it yourself.
{{block:pr_evidence}}

### Automated review loop

- Open pull requests ready for review, not as drafts. Opening one starts the review, and draft pull
  requests are skipped. Opening it is the handoff: finish verification before you open it.
- After pushing new commits to an open pull request, post one comment whose first line is exactly
  `@review`, followed by what changed and the checks you ran. Post it once, after the last
  push of a batch of changes: every such comment starts a review, and review rounds are limited.
  Only comments that begin with that line start a review.
- Resolve conflicts with `{{base_branch}}` by merging `origin/{{base_branch}}` into the branch with a normal merge
  commit. Never rebase or force-push a pull-request branch.

### Definition of done

A task is done only after every step below, in this order:

- The branch has the newest `origin/{{base_branch}}`: you fetched it and merged it into the branch before the
  checks below. If `origin/{{base_branch}}` moves before your push, merge it again and rerun the affected
  checks.
{{block:done_checks}}
- The work is committed with Conventional Commits and pushed.
{{block:done_pull_request}}
- Nothing is merged or deployed unless the user explicitly asked for it.
- The handoff below is reported.

### Handoff

- Leave the worktree clean and report the branch, commits, pull request, verification result, and any
  operational follow-up. If a process or isolated stack intentionally remains running for user
  testing, report its exact URLs and ownership; otherwise stop only the resources you started.
{{block:handoff}}
