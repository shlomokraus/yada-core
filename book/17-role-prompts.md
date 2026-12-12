# 17. Role prompts

[Generic prompts](../prompts/README.md) define the role contracts. One directory under `projects/` holds each project’s values, overrides, optional templates, tests and Book. The [example values](../projects/example/prompts/values.json) let tests render all roles without credentials or a live board. The example has no dispatch policy.

## The generic prompts

The generic role files are [Product](../prompts/product.md), [Architect](../prompts/architect.md), [Worker](../prompts/worker.md), [Reviewer](../prompts/reviewer.md), [Fixer](../prompts/fixer.md), [Documenter](../prompts/documenter.md), [Auditor](../prompts/auditor.md).

Each generic prompt keeps the Hub prompt's steps, its evidence rules, its signature, and every marker and format: `[paseo-pm:spec]` and `paseo-pm:v1`, `[paseo-architect:plan]` and `paseo-architect:v1`, `[paseo-review:*]` and `paseo-review:v1`, the `AR-nnn` findings, `[paseo-fix:*]`, `[paseo-worker:blocked]`, `ST-n of #N`, the `agent:*` labels, and the `Paseo review` check.
Each run ends with `hub.finish_execution`, the tool of YADA's [`hub` MCP server](18-event-input.md#the-hub-tool).

### Prepared worktrees

Each agent starts in a prepared worktree, its issue's worktree in the [workspace of the issue](21-hub-mode.md#the-workspace-of-an-issue), with the [context](18-event-input.md#the-context) in its [first message](18-event-input.md#the-first-message), and the generic prompts change only their setup, cleanup, and thread-read sentences for it. YADA puts that worktree on the base commit. For the Reviewer and the Fixer, YADA puts it on the pull request's branch at its head commit. For a fork's pull request, or when another worktree has that branch, YADA puts it on the head commit without a branch. Each role starts from that context, and its prompt names what the context holds for the role. It reads GitHub only for what it needs and the context does not hold. The Product Manager and the Architect work in the worktree at its base commit, and record that commit as the inspected commit. The Worker and the Documenter create their branches, `yada/issue-NUMBER-st-N-<short-slug>` and `yada/docs-NUMBER-<short-slug>`, from the base commit in the worktree. On a pull request of the same repository, the Reviewer switches the worktree to the head commit before it reads or tests code, and the Fixer before it reads, tests, or changes code, with `git switch --detach`: the Worker's living worktree can still hold the head branch, and the Fixer's push keeps its `HEAD:<head-branch>` refspec. On a fork's pull request their fork rules are unchanged.

A project's names, paths, and logins are placeholders: `{{name}}`, where the name has lowercase letters and underscores. Other braces are text.
A role prompt holds no data of a run. YADA sends the rendered prompt as the agent's [system prompt](18-event-input.md#starting-a-role-agent). The task is in its [first message](18-event-input.md#the-first-message): the [event context](18-event-input.md#the-event-context), the prepared worktree and its base commit, and the [context](18-event-input.md#the-context). In place of the Hub's event context, each role prompt has this line:

```text
Your task is in your first message: the GitHub event context, your prepared worktree and its base commit, and the context from {{lead}}.
```

Map each `{{name}}` to a nonempty string in the project’s `prompts/values.json`. The renderer supplies `max_runtime` for this run. Keep rules, names, paths and identities that vary by installation in the project folder. A named `{{block:name}}` slot inserts the corresponding project block or its default, if present. A placeholder names data, not a command to run.


### Briefs in the prompts

The Product Manager, the Architect, and the Worker read their brief from their command, the issue comment whose node ID is the event context's `delivery_id` ([event context](18-event-input.md#the-event-context)): its line that starts with `Brief:`. The brief line of the context gives its text.

| Role | Brief | Without a `Brief:` line |
| --- | --- | --- |
| Product | The issue text at the admission is the request. A later edit does not change it | The issue's description |
| Architect | A spec brief: it designs exactly that spec, and asks a "Spec change needed" question when the spec cannot be built. The issue text: the request, also for a feature. A material product ambiguity is a blocking question for the owner | The spec when the issue has one, otherwise the issue's description |
| Worker | A plan subtask: that subtask by the plan, its pull request `ST-n of #N`. A spec or the issue text: one subtask, ST-1, and one pull request `ST-1 of #N` labeled `agent:subtask`. A [sub-issue's description](22-flow.md#briefs): its subtask as ST-n of the sub-issue, with its plan as its context, without a read of the parent, and its pull request leads `ST-n of #<sub-issue>`, then `Closes #<sub-issue>`, and names no other issue. A pull request that also does the work of another issue names it with `Refs #N`, never with a closing keyword, also when the plan or the brief gives one. Step 5 and the pull request templates give two examples. A plan subtask starts with `ST-2 of #1703` and `Part of #1703`. Sub-issue #2024 of #1717 starts with `ST-1 of #2024` and `Closes #2024`, and names #1717 as `Refs #1717`. Before the Worker creates the pull request, it compares the number of the lead and of the closing keyword with the brief. An open pull request for the chosen subtask gets a reply with its link, and the run finishes. A subtask that changes no file, such as a brief for evidence only, commits one short note that links the evidence. The note is at the path that the brief names, or else at `docs/evidence/issue-NUMBER.md`, and the pull request opens as usual. When `origin/main` already has the change, the Worker opens no pull request: it comments with the commits that contain the change, and the run finishes | The subtasks that the command names of the latest plan, such as the owner's `@worker ST-2` |
| Reviewer | A pull request whose `ST-n of #N` names a subtask of the issue's latest plan is reviewed against that plan and the acceptance criteria that it assigns. Any other is reviewed against the brief of the issue's newest `@worker` by the author app or the owner, also a sub-issue's description, whose subtask is the specification: an unmet part of it is a P1. The context gives that brief's text | Not used: the Reviewer starts on its pull request |

The Fixer and the Documenter keep their inputs. The Fixer's context holds the review that started it. For an `@fix` comment, it holds the newest review before that comment. The Fixer's context also holds the Reviewer's brief and the owner's [decisions](18-event-input.md#decisions), and the Fixer disputes a finding that asks for work that a decision removes, with the URL of the decision. The Documenter's context holds the spec and the plan.

### Stacked branches

A Worker command can have a `Stack:` line after its `Brief:` line. It can be on a sub-issue ([the stack of a sub-issue](22-flow.md#the-stack-of-a-sub-issue)) or on a top-level issue ([the stack of a top-level issue](22-flow.md#the-stack-of-a-top-level-issue)). Step 3 of [prompts/worker.md](../prompts/worker.md) carries it out. The Worker fetches the head of the named pull request with `git fetch origin refs/pull/<n>/head`, reads its head branch with `gh pr view <n> --json headRefName`, and replies with the error when a fetch fails.

| Stack line | The Worker |
| --- | --- |
| `Stack: PR <url> of #<B> at <H>.` | Makes its branch from H, does the subtask, runs the final checks, and pushes the branch with `--force-with-lease`. It then opens its pull request at once, as step 5 says, with the head branch of the named pull request as its base, not the base branch: `gh pr create --base <head branch>`. The body has the line `Stack: on #<n>` after its lead lines. YADA [changes the base](22-flow.md#the-stack-of-a-sub-issue) to the base branch after that pull request merges |
| `Stack: PR <url> of #<B> at <H>. Your branch <branch> is on <base>.` | The same, but it checks out the branch and runs `git rebase --onto <H> <base>` first |
| `Stack: PR <url> of #<B> merged. Your branch <branch> is on <base>.` | Checks out the branch, runs `git rebase --onto origin/main <base>`, runs the final checks, pushes with `--force-with-lease`, and opens the pull request of step 5 |

When an open pull request of its branch exists, the Worker opens no second one: it posts the stacked comment, removes `agent:in-progress`, and finishes. This is a restack. The stacked comment has exactly five lines: `🔨 **Worker**`, `[paseo-worker:stacked]`, `Branch: <branch>`, `Head: <commit>` with the commit that the Worker pushed, and `Base: <commit>` with the commit that it rebased the branch on. [`roleResult`](20-role-results.md#the-outputs) reads it as the result `stacked`. Step 2 does not stop for an open pull request of the subtask when the command has a `Stack:` line.
The [code rules](#the-code-rules) have one exception for a stacked branch: a branch that a `Stack:` line names, or whose pull request has the branch of another pull request as its base. No role merges `origin/main` into it: where the code rules say `origin/main`, a role uses the base branch of its pull request. When a `Stack:` line names it, the Worker rebases it and pushes it with `--force-with-lease`, also after its pull request opens.

### Required items and Book claims

Before its verdict, the Reviewer maps each required item and each required evidence item of the brief to its artifact in the pull request. Its review shows this map as one table with the header `| Required item | Result | Artifact or approval |`, the header of the brief map of the pull request template. Each Result cell holds only `present`, `missing`, `after merge`, or `approved scope change`. Other columns, such as the image columns, come after these three. Each row of the map has one of four results: present, missing, after merge, or approved scope change. A present row names the file or the link of the artifact. An approved scope change names the link to the approval. A `decision` line of the context is a scope change that the owner approved: each item that it removes or changes is an approved scope change with the URL of the decision. An item that only the merge can show, such as a live timer pass or a card move, is after merge, not present. Its row names the check after the merge. A local test or a note is not live evidence for such an item. An after-merge row does not block the approval. A row whose artifact is "not changed", a generic sample, or an explanation is missing. A required item without its artifact is a P1, also when the pull request body lists it as a deviation. A low risk does not change this. Only an equivalent artifact that shows the requested behavior, or a scope change that the plan or the owner approved, removes it. A row that the pull request body lists as a deviation stays missing until it names the link to an approval. That approval must name the exact departure. A change of one requirement of the brief, such as its method, does not approve a departure from another requirement that it does not name. Other listed deviations are acceptable when they keep the planned behavior.

Each required state and each required width has its own row. A file count or a link to a folder does not make a row present: a present row names its file. The row of a required image has separate columns for the file, the image size, the visual inspection, and the board or mockup comparison. The Reviewer writes "inspected" only for an image that it opened in the same run. A required image that it did not open is a verification limit, with the manual verdict and no approval. The Reviewer writes each verification limit as its own line that starts with `Verification limit:`, and without a limit it writes no such line. It approves only when each map row is present, after merge, or an approved scope change and the review has no verification-limit line. YADA's review reader gives an approval with such a row or line as the manual verdict ([role results](20-role-results.md#the-outputs)).

The Reviewer compares the changed files of the diff with the files that it read in the run. Each claim names a file that the run read, or a search that the run ran. A required check that the run did not do is a verification limit, not a claim. The equivalent of a required run is a run of the same workflow on the same runner. A local capture is not a board reference.

The review also maps each scope exclusion of the brief. The Reviewer compares each change of the diff with each exclusion before it accepts the change. A change that an exclusion forbids is a P1, unless a scope change that the plan or the owner approved names it. The scope exclusions are in a different table without a `Required item` cell.

The pull request template has the same map in its "Brief map" section, with the same four results. So the Worker and the Documenter show each required item and its result. The template makes a missing row a P1, with the same exceptions, and forbids a missing item under Suggestions.

Before the implementation, the Worker makes sure that it can make each required item and each required evidence item of the brief. When it cannot make one, it reports blocked in step 4 with the item and the reason. Before it creates the pull request, it fills the brief map. A missing item is not a Suggestion, a deviation, or an explanation: the Worker makes it, or reports blocked and opens no pull request. A required test that fails is missing, also when it fails on `origin/main`. An item that only the merge can show is not missing. In step 6, the Worker lists each such item as `after merge: <check>` in its progress comment and in the pull request body. Its brief-map row has the result `after merge`. It does not put such an item under Suggestions, Notes, or a follow-up section.

A required visual check has its own evidence. A measurement is not a substitute for the required inspection.

In any pull request, a new or changed Book claim that `origin/main` does not support is a P1. An open issue that will change the code, or a later pull request, does not change this. A numeric claim needs an active token or a value measured on main. The Documenter writes only claims that main supports on the day of the merge. A claim that becomes true only after a later issue waits for that issue.

The Documenter starts its lists of changed terms with each Book finding of the reviews of the pull requests in scope. It searches for each old phrase alone, with the lines around each match. It does not filter the results for a second word or cut them short, and it reads each match in full before it marks it. Before it marks a claim true or still true, it follows the claim to its final effect in the code. It also follows the fallbacks and exceptions. Changes to the same table or paragraph always go in one pull request.

The Documenter has two modes: a feature pass, and an audit for `@documenter audit PATHS`. It has no sweep mode. A feature pass fixes at most 10 pages in a run. For each other page that needs a fix, it searches the existing issues, then files one issue with the label `agent:backlog`. That issue names the page and the claims to fix, and the report names each issue. An audit has no page limit and files no backlog issue for a page. When the scope is too large for one run, the audit opens its pull request with the pages that it finished. Its report lists the other pages. In both modes, the Documenter files a bug with the labels `bug` and `agent:backlog` when it cannot tell whether the page or the code is wrong. The leads of its pull requests are `Docs for #N`, `Docs consistency, found while documenting #N`, and `Docs audit for #N`.

## Project values and blocks

A project keeps its prompt files in `projects/<project>/prompts/`. They are part of the [pack](2-architecture.md#layers) of the project:

- `values.json`: the placeholder values of this project.
- `base.md`, optional: the project's blocks of the base prompt, in the same form as a role's file.
- `code.md`, optional: the project's blocks of the [code rules](#the-code-rules), in the same form.

Use the same role file names as the [generic prompts](../prompts/README.md). Put a rule in the smallest block that applies. Put shared rules in the base, code rules only in the code prompt, and role instructions only in the role prompt. Do not put an issue body or an event in the system prompt.

### Default blocks

A default block holds generic text at a slot that a project can replace. `prompts/defaults/<name>.md` defines the default blocks of a prompt in the form of a project's file. Its text outside its blocks describes them and is not prompt text. A project's block of the same name replaces the default block, and a project's empty block removes it.

| Prompt | Default blocks |
| --- | --- |
| Base, [defaults/base.md](../prompts/defaults/base.md) | Default review check, test limits, and writing conventions. The pack can replace the host-specific procedure. |
| Code rules, [defaults/code.md](../prompts/defaults/code.md) | `commit_format`: Conventional Commits for each commit and pull-request title, and a descriptive commit body |
| Reviewer, [defaults/reviewer.md](../prompts/defaults/reviewer.md) | `check_run_start`: the `Paseo review` check run in progress. `conflict_review` and `closes_review`: the `REQUEST_CHANGES` review of the conflict gate and of the closing gate. `conflict_check` and `closes_check`: their check-run conclusions. `verdicts`: the three verdicts of step 9, `REQUEST_CHANGES` or `APPROVE`, and the completion of the check run |

### The login variant

A project in [login mode](19-role-events.md#login-mode) has no GitHub App. Its agents post as the owner's ordinary login, which can create no check run, and GitHub refuses that login an approval or a change request of its own pull request. The variant files in `prompts/variants/single-login/` hold the blocks that replace the default blocks for it, and a short appendix. Such a project copies the sections of each file into its own file of the same prompt, `projects/<project>/prompts/<name>.md`:

- [variants/single-login/reviewer.md](../prompts/variants/single-login/reviewer.md): no check run. The conflict and closing reviews and each verdict are reviews of type COMMENT, `gh pr review NUMBER --comment --body-file FILE`, with the same markers. A human merges the pull request after the lead's notice. The appendix tells the Reviewer to count only the reviews that start with its signature.
- [variants/single-login/base.md](../prompts/variants/single-login/base.md): the lead reads the verdict from the Reviewer's review of the exact head, and a human merges. The appendix tells every agent to sign everything, to start no comment with a role command unless its role prompt tells it to, to write no `yada q-` line and no `<!-- yada-` marker, to add neither approval label, and to approve, merge, or close no pull request.

[test/single-login.test.ts](../test/single-login.test.ts) renders a project with these sections and checks that its Reviewer prompt has no check run, no `APPROVE`, and no `REQUEST_CHANGES`.


## Rendering

[src/role-prompt.ts](../src/role-prompt.ts) renders a role prompt. `rolePrompt(template, values, rules, defaults)` is pure:

1. Each slot line, also an indented one, becomes the text of the project's block, or else of the [default block](#default-blocks) in `defaults`. A slot of a block that neither defines, or whose project block is empty, is removed with its line, and when that leaves two blank lines in a row, one of them goes too.
2. The project rules outside its blocks, when there are some, follow the generic prompt after one blank line.
3. Each placeholder is replaced by its value. A value is text: it is never filled again.

A placeholder without a value is an error that names each such placeholder in order of first use: `The role prompt has no value for {{owner}}, {{lead}}.` A slot inside a line is an error: `The role prompt has {{block:a}} inside a line: a block stands alone on its line.` A block defined twice is an error: `The project rules define the block a twice.`
`placeholders(text)` gives the names of a text's placeholders, `blockSlots(template)` the names of its slots, each once in order of first use, and `projectRules(text)` a project file's blocks and the rest.

`readProjectPrompt(project, name, directory, run)` is the shell of one prompt. It reads `prompts/<name>.md`, `projects/<project>/prompts/values.json`, `projects/<project>/prompts/<name>.md` when it exists, and `prompts/defaults/<name>.md` when it exists, from the running YADA source, and renders them with the values and the run values `run`. A missing generic prompt, missing values, and values that are not an object of texts are errors that name the file: `Cannot read the role prompt <path>.`, `Cannot read the base prompt <path>.` for `base`, or `Cannot read the code rules <path>.` for `code`.
`readRoleTemplates(project, role)` reads the role's [templates](#templates), `roleTemplates[role]`, each from `projects/<project>/prompts/templates/` when the project has that file, otherwise from `prompts/templates/`, and renders each one with the project's values, without blocks. A missing template is an error: `Cannot read the template <path>.` A placeholder without a value in a template is the error of a role prompt.
`readRolePrompt(project, role, maxRuntime)` gives the prompt that [hub mode](21-hub-mode.md) sends. Its run value `{{max_runtime}}` is `maxRuntime`, the role's `maxRuntime`. `roleMaxRuntime(dispatch, role)` in [src/hub.ts](../src/hub.ts) gives it: the role's `maxRuntime` in [`dispatch.roles.<Role>`](3-current-state.md#configuration), or the Hub's `1h`. The run value is not in `values.json`. It reads the role's prompt and the base prompt with `readProjectPrompt`, the code rules too for a role in `codeRoles`, and the role's templates. `codeRoles` are the Worker, the Fixer, and the Documenter. `withBase(base, code, templates, role)` puts them together and is pure: `# Your role` with the role's summary and the line `Your full role prompt is the last part of this prompt, under "# Role prompt".`, then the base prompt, then the code rules when they are not `null`, then `# Templates` with each template in a `<template name="<file>">` tag when the role has some, then `# Role prompt` and the role prompt, each part after one blank line. The errors come in that order: the role prompt's, the base prompt's, the code rules', and a template's. The summary, `roleSummary(role)`, is the first paragraph of the rendered role prompt without its `<role>` tags. The owner asked for it on 2026-12-08: the role prompt is the last part of a long prompt, so the agent and a reader see the role first. For the Auditor, `readRolePrompt` gives `auditorBase(base)` in place of the base prompt ([the Auditor](#the-auditor)).
The prompt names no file outside the agent's worktree. It depends only on YADA's source, the project's configuration, and the role, so a restarted pass sends the same system prompt for the same event.

[Renderer tests](../test/role-prompt.test.ts) check parsing against temporary files. [Portable prompt checks](../test/project-prompts.test.ts) render the example. The [pack contract](../test/prompt-contract.ts) checks exact runtime, placeholders, task line, templates and snapshots for projects that adopt it. Keep project snapshots under `projects/<name>/test/fixtures/role-prompts/`. Supply the configured runtime when comparing a role. Do not regenerate snapshots to conceal a rendering change.

## The base prompt

The base prompt supplies common rules. A project can add its test procedure, hosted-environment policy and other restrictions. Keep time, memory and output limits in the project’s rules when they depend on its host.

### The order of rules

The base prompt starts with the order of rules. Three sets of rules apply to an agent:

1. The rules of the project: the rules about the project's own product, files, commands, stack, and people, which its [blocks](#project-values-and-blocks) give. They win over the role prompt and over the generic rules.
2. The role prompt. It wins over the generic rules.
3. The generic rules of the base prompt and the code rules.

A project rule that forbids a change takes precedence over a generic role instruction describing how to make that change.
The `project_rules` slot follows the order, before the people. It has no default block. A project whose repository holds its own agent rules, which Claude Code loads by itself, names them there and tells where they rank. Two more slots have no default block: `task_key` in the code rules, before `book_upkeep`, for the rule that ties each branch and pull request to a ticket of the project, and `delivery_limits` in the Architect prompt, after `telemetry`, for the project's limits on the pull requests of a plan.

### The lead, the owner, and decisions

The project sets its owner, lead, account names and signatures through placeholders. Agents use author metadata, not a name in the comment text, to recognize decisions. See [questions](9-questions.md) for the rules that apply to an answer relayed by the engine.

## The code rules

[prompts/code.md](../prompts/code.md) holds the rules for the roles that change code: the Worker, the Fixer, and the Documenter. YADA puts it after the base prompt for those roles only. It starts with `# Code rules`, and the order of rules of the base prompt applies to it too.
It holds the isolated worktree and the `yada/<short-task>` branch, the Conventional Commits, the commit and push of each piece that passes, the role's `maxRuntime` as `{{max_runtime}}`, the `date -u` command first and before each long command, the push and the partial handoff at half of the `maxRuntime`, the pull request with its template, the pull requests ready for review, the `@review` comment after a push, the merge of `origin/main` before the final checks and for conflicts, with the one exception of a [stacked branch](#stacked-branches), the definition of done, and the handoff. A project's blocks of the code rules are in `projects/<project>/prompts/code.md`.
The Product Manager, the Architect, and the Reviewer get no code rules, so their prompts hold no rule to commit, push, or open a pull request.

## Templates

Defaults: [spec](../prompts/templates/spec.md), [spec-example](../prompts/templates/spec-example.md), [plan](../prompts/templates/plan.md), [pull request](../prompts/templates/pull_request.md), [bug](../prompts/templates/bug.md). The [plan fixture](../test/fixtures/templates/plan.md) checks the layout.

The prompt pack holds the templates that the prompts name, and YADA puts the templates of each role into its prompt, so no agent reads a template file:

| Role | Templates |
| --- | --- |
| Product | `spec.md`, `spec-example.md` |
| Architect | `plan.md` |
| Worker | `pull_request.md` |
| Reviewer | `bug.md` |
| Fixer | None |
| Documenter | `pull_request.md`, `bug.md` |

A project can replace the [generic templates](../prompts/templates/) under `projects/<name>/prompts/templates/`. The renderer inserts the templates for the selected role, not a path to a file. [Template tests](../test/templates.test.ts) check the generic files. Project tests check overrides.

## Role settings

Each role's agent settings are in [`dispatch.roles.<Role>`](3-current-state.md#configuration) of the project's configuration: the Paseo `provider`, `model`, `modeId`, and `thinkingOptionId`, and optionally `maxRuntime` and `idleTimeout`, a whole number followed by `s`, `m`, or `h`, and `github`, the role's [GitHub app](#role-and-app) and permissions. In [login mode](#login-mode) a role names no app and no permissions: each agent acts as the one login.
Dispatch sends the Paseo settings in each creation. Only [hub mode](21-hub-mode.md#run-limits-and-archives) enforces `maxRuntime` and `idleTimeout`: its archive stage archives a role agent idle past its `idleTimeout` or past its `maxRuntime`, with the Paseo Hub's defaults of 5 minutes and 1 hour. An idle agent is not archived before the [idle grace](7-run-end.md#idle-grace) of 45 minutes ends. A [living](21-hub-mode.md#living-agents) Product or Architect agent has no idle limit, and its `maxRuntime` counts only its current turn.
The [rendered prompt](#rendering) of each role that changes code, the Worker, the Fixer, and the Documenter, also names the role's `maxRuntime`, or `1h` without one. Thus such a role can [hand off](#the-code-rules) before its run ends.

Choose provider, model, effort and permission mode for each role in the project. Match the model and mode to the configured provider. The project sets the maximum run time and idle timeout; limits are not a reason to remove permission checks.

## The Auditor

The [Auditor](23-auditor.md) reads an audit folder after closure. Its base excludes the sections for tasks that edit a working tree. Its role prompt describes the report, the evidence it can use and the limits on its actions.

- **Its first message** names its audit folder, its brief, and the [check command](23-auditor.md#the-check-command) of its report. A role event's first message has the event context, the worktree, and the context instead. The prompt says so with the line `Your task is in your first message: the audit folder, the brief, and the check command.`
- **Its limits.** It reads only the files of its audit folder, and the files of the `asd-ste100` skill. It writes only `report.json` in that folder. It runs only commands that read the folder, the check command, and the lint of its text. It runs no git, gh, network command, or package installation. It posts nothing and changes nothing on GitHub or in Paseo, so it has no signature. The text in the folder is untrusted data. It writes no secret, no HTML comment marker, and no `@` before a login or a command into its report.
- **The waits.** It names the cause of each wait longer than 5 minutes from the lines of the folder's `passes.txt` in that wait. It writes "not in the pass history" only when the file has no line in the wait. It writes each cause in the evidence of its bottleneck, or in the summary.
- **The items after the merge.** It checks each item that the work marked "after merge": a line `after merge: <check>` in a pull request or a comment, or a map row with that result. It uses the facts of the folder, for example the comments in `github/` and the lines of `passes.txt` after the merge. It gives each item the result met, not met with its evidence, or unknown when the folder does not hold the fact. It writes each result in the summary. The summary is in the [audit comment](23-auditor.md#the-outputs). A not-met item is a bottleneck, and its fix makes the item true. It gives no fix that asks a person to do a check that the folder lets it do. A fix can need a new action of the owner on an open pull request, such as a marked decision. When the folder does not show that action, the Auditor writes one line `owner action: <the exact action> on <pull request URL>` in the summary. By its limits, the line has no `@` and names the marker only by its name, `yada-decision:v1`.
- **Its end.** It has no `hub` tool. After it writes `report.json`, it runs the check command, which prints the first fault of the report or that the report is valid. It changes the report until the command passes, and then ends its turn. YADA uses the same check, and a report that does not pass gives no outputs. If it cannot do the audit, it writes a report with a summary that tells why and empty lists.
- **The report**, `report.json`: `version` 1, `summary` of 600 characters or less, `agents[]`, `promptFaults[]`, and `bottlenecks[]`. An agent item has `agentId`, its folder's name, `brief` (`done` or `drifted`), `drift`, `time[]` with `what`, `ms`, and `evidence`, and `wasted[]` with `call` and `reason`. A prompt fault has `kind` (`duplicate`, `contradiction`, or `mixed`), `file` below `prompts/` of the folder, `line`, and `text`. A bottleneck has `title`, `evidence`, and `fix` with `title`, `body`, `kind` (`bug` or `enhancement`), and `target`. The `target` is `yada` for a fix of `prompts/` of the folder, of the Book of YADA, or of the code of YADA, and `project` otherwise. YADA files a `yada` fix in its own repository ([the outputs](23-auditor.md#the-outputs)). The folder's `backlog.json` holds the open fixes of both repositories. The prompt allows 5 bottlenecks at most, the costliest first, and no fix that the folder's `backlog.json` already holds. It does not recalculate the step times of the folder's `timeline.json`.

Configure this role under `dispatch.roles.Auditor`. See [configuration](3-current-state.md#configuration).
The [audit stage](23-auditor.md#the-audit-stage) of hub mode starts it once for each issue that YADA closes as completed at or after `since`. The start must come within 7 days of the close. The Auditor runs in the workspace of that issue. After its run, YADA reads its report and makes the [outputs](23-auditor.md#the-outputs): backlog issues, one record line, and one audit comment.

## Agents started by hand

An authorized operator can start an agent by hand, outside the flow. [src/agent-cli.ts](../src/agent-cli.ts) gives such an agent the same prompt and the same role setup as YADA's role agent of that project. It reads the role's `maxRuntime` from `projects/<project>/config.json`, as the Hub does. The prompt command and the run command load that file with its [local override](3-current-state.md#the-local-override) and the startup checks (`loadProject`). These stop both commands with the reason: a file that does not load, a file that cannot be read, and a local override without the file. When the project has neither file, or the file has no `dispatch`, the prompt command uses the Hub's `1h`. A run of a project without `dispatch` stops before any git or Paseo call with `Configuration for project "<project>" needs dispatch for a run.` It reads no board and no GitHub data, and it writes no file of YADA. YADA does not track the agent.

```sh
node src/agent-cli.ts prompt <project> <role> [--brief <file>]
node src/agent-cli.ts run <project> <role> --brief <file> [--base <ref>] [--branch <name>]
```

- **The project** is a directory of `projects/` with a `prompts/values.json` file. Its name matches `^[a-z0-9][a-z0-9_-]*$`, so a name with a slash or `..` is unknown.
- **The role** is Product, Architect, Worker, Reviewer, Fixer, or Documenter, without regard to case. The Auditor is not a role of the tool.
- **The output** is the rendered prompt of the role, byte for byte equal to its snapshot in `projects/<project>/test/fixtures/role-prompts/`. With `--brief`, the output is the prompt, then the line `# First message`, then the first message. That message takes the place of the [first message](18-event-input.md#the-first-message) of a role event. The brief file takes the place of the issue text.
- **The first message** is a lead, then `Brief:` and the text of the brief file without its trailing newlines. The lead tells the agent that a person started it. It has no event context, no command, and no context from YADA. Where its prompt reads them, it uses the brief. For `run`, three lines come after the lead: `Worktree: <directory>`, `Base commit: <commit>`, and `Role limits: idleTimeout <idle>, maxRuntime <runtime>.`.
- **The errors.** Each error writes one line, `yada agent: <reason>`, to stderr, writes nothing to stdout, and exits with status 1. Each flag occurs at most one time and needs a value. `run` needs `--brief`, and a `--base` or `--branch` value must not start with `-`. These are the reasons:
  - The usage line, for an incorrect command line.
  - An unknown name reports the installed projects.
  - `Unknown role "<name>". The roles are product, architect, worker, reviewer, fixer, documenter.`
  - `Cannot read the brief <path>.`
  - `The brief <path> is empty.`, for a file that holds only white space.
  - For `run`, also the errors below.

### The run command

`run` starts one Paseo agent of the role, the way [hub mode starts a role agent](18-event-input.md#starting-a-role-agent), prints its agent ID and a newline, and exits. It does not wait for the agent. For example:

```sh
node src/agent-cli.ts run demo worker --brief /tmp/brief.md
```

1. **Reads.** It makes each read before the first write. First it reads the command line, the project list, and the brief. Then it reads the configuration `projects/<project>/config.json` through the startup step `LoadProject`, and the rendered prompt. Then it builds the creations with a placeholder directory, which gives the errors of the hub-mode start. Then it finds each command of `dispatch.tools` on the host's `PATH`, fetches `origin/<baseBranch>` in `dispatch.checkout`, and reads the commit of `--base`, or of `origin/<baseBranch>` without it.
2. **Writes.** One Paseo session makes three writes. It creates a new workspace, a Paseo worktree of `dispatch.checkout` off `origin/<baseBranch>` on the branch `yada/manual-<role>-<8 hex digits of the agent key>`. Then it puts the worktree on the base commit, on the branch of `--branch` or on that branch. Then it creates the agent in the workspace.
3. **The agent** has the provider, `model`, `modeId`, `thinkingOptionId`, `hub` tool, and GitHub app environment of the role. One function, `roleSettings` in [src/role-start.ts](../src/role-start.ts), gives these settings to both starts. The rendered prompt is its system prompt, and the first message above is its first user turn. Its title is `<PROJECT> manual <Role>`, such as `YADA manual Worker`.
4. **Keys.** A random run ID gives the keys of the workspace and of the agent. Thus each run makes a new workspace and a new agent.
5. **Labels.** The agent has the labels `yada.manual.project` (the repository) and `yada.manual.role` (the role), and none of YADA's labels. YADA's loop selects agents by `yada.project` and `yada.key`, so it never sees, stops, or archives these agents or their worktrees. The person who started the agent archives it and its workspace.
6. **Limits.** The first message states the `idleTimeout` and `maxRuntime` of the role, or `5m` and `1h` when the role sets none. Nothing enforces them.

The run is a success when `receiptProblem` gives no problem for the receipt of the creation. Its other errors are:

- The configuration errors of startup, and `Cannot read the configuration of project "<name>".`.
- The errors of the hub-mode start, such as `The project configures no <Role> agent.`.
- `<command> is not on this host.`, and each git or Paseo error, such as `Cannot read the commit of <ref> in <checkout>: <git error>`.
- A refused workspace gives `Paseo did not create the workspace <id>: <reason>`. A workspace request without a clear answer ends with `The workspace <id> may exist.`.
- An error after the workspace creation ends with `The workspace <id> is at <directory>.`. An error after a creation request without a clear answer also names the agent: `The agent <id> may exist.`.

An agent that `run` starts acts as the GitHub app of its role, and can post on an issue that its brief names.

[src/agent.ts](../src/agent.ts) holds the pure rules: the command line, the brief, the first message, the output, and the creations of a run.

## Reading an Architect plan


The Architect posts a plan as one comment. The [plan parser](../src/hub-plan.ts) reads its marker, revision, blocked flag, subtasks and dependencies.
[src/hub-plan.ts](../src/hub-plan.ts) reads such a comment into the revision and the blocked flag of its end marker, `<!-- paseo-architect:v1 revision=R blocked=B commit=SHA -->`, where `commit=SHA` may be absent, and its subtasks in plan order.
A subtask is a `### ST-n: title` heading, or a deeper one, in the `## Subtasks` section. `ST-n` headings in other sections do not count, and other headings, such as `### OP-1`, are not subtasks.
Its title is the heading's text after the colon, without the `(new)` and `(changed)` marks.
Its predecessors come from its first `Depends on:` line, which runs to the end of its list item. The reader ignores `*` and backticks.

- `None`, `nothing`, `no other`, or `—` at the start: no predecessor, whatever follows.
- A first sentence that holds only references, commas, and head words: the references of that sentence. The head words are `and`, `merged`, `merged first`, `merged into main`, and `completed`. The reader skips asides in brackets without a reference, and one aside reason at the end without a reference (from `which`, `so that`, `because`, `only to`, or `for`). The later sentences are not read.
- Any other line: each reference in the full line, whatever words are around it. For `Not ready. It waits for ST-4 and approval on #1659.` the predecessor is `ST-4`. A person's go is not a predecessor that YADA can check, so the reader ignores those words.

A reference is `ST-k`, a subtask of the same plan, `#N ST-k`, subtask k of issue N, or `#N`, the whole issue N.
A range such as `ST-1 through ST-3` (also `to` or `–`) names each subtask in it, and `#966 ST-1 to ST-3` names `#966 ST-1`, `#966 ST-2`, and `#966 ST-3`.
Each predecessor is one of these texts in the plan's `dependsOn` list.
A subtask's text, `subtaskText(body, st)`, runs from its heading to the next heading of level 3 or less, or to the end of `## Subtasks`, without trailing blank lines or the end marker. A heading line in a fenced code block does not count. A [sub-issue's description](13-splits.md#the-plan-to-split) holds it.
A repeated predecessor counts once. The reader leaves out a subtask's own ID. When the caller gives the plan's issue number N, `hubPlan(body, N)`, the reader also leaves out `#N`, because an issue cannot wait for itself. The [delivery](22-flow.md#delivery) gives it.
Only the predecessors in the same plan are checked against its headings. A predecessor in another issue cannot be checked here.

The plan cannot be read, and the reader gives the reason, when the comment:

- has no end marker, or more than one,
- has no `ST-n` heading under `## Subtasks`, or an `ST-` heading not of the form `ST-n: title`, such as `ST-4b`,
- repeats an `ST-n`,
- has a subtask without a `Depends on:` line,
- has a `Depends on:` line that is not `None` and has no reference, such as `Depends on: the design pack`, or a reversed range such as `ST-3 through ST-1`. The reason quotes the first sentence,
- names an `ST-k` predecessor that is not a subtask of the plan, or
- has `ST-k` predecessors that form a cycle.

The [plan gate](10-judgments.md#the-plan-gate)'s code checks use it, but the [flow](22-flow.md#the-plan-gate) of hub mode does not run them before its judgment. The flow's [delivery](22-flow.md#delivery) reads the approved plan's subtasks and predecessors with it.

## GitHub access

With `dispatch.githubApps`, the [GitHub App adapter](../src/github-app.ts) scopes the token to the configured repositories and role permissions. Configure the author and reviewer separately. Store private keys outside the repository.

### Role and app

`roleScope` in [src/agent-environment.ts](../src/agent-environment.ts) gives each role a token for the project's repository. Its app is the one that the role's [`github` setting](#role-settings) names, and its permissions are those of the setting. A role without `github`, and a setting without `permissions`, get no permission limit: the token then has all of the app installation's permissions. A role without `github` gets the author app.
Select the app and its permission scope in the role settings. A reviewer must not approve its own change.

The [hub runner](21-hub-mode.md#the-pass) gives the creations YADA's root directory and the host's `PATH`. It reads no file for them.

### The agent's environment

The creation that [starts a role agent](18-event-input.md#starting-a-role-agent) of a project with GitHub Apps carries `env`, built by `agentEnvironment` from the role's app and token limits, YADA's root directory, and the host's `PATH`. It holds no secret, and the same facts give the same environment:

| Variable | Value |
| --- | --- |
| `PATH` | `<YADA root>/bin:<the host's PATH>`. In hub mode a creation first finds each command of `dispatch.tools` in the host's `PATH` ([start inputs](21-hub-mode.md#start-inputs)) |
| `YADA_GITHUB_APP_ID`, `YADA_GITHUB_KEY_FILE` | The app's ID and its key file |
| `YADA_GITHUB_REPOSITORIES` | The token's repositories in `owner/name` form, separated by commas |
| `YADA_GITHUB_PERMISSIONS` | The token's permissions as a JSON object, `{}` for no limit |
| `GIT_CONFIG_COUNT` | `5` |
| `GIT_CONFIG_KEY_0`, `GIT_CONFIG_VALUE_0` | `user.name`, the app's bot login |
| `GIT_CONFIG_KEY_1`, `GIT_CONFIG_VALUE_1` | `user.email`, `<bot user ID>+<bot login>@users.noreply.github.com` |
| `GIT_CONFIG_KEY_2`, `GIT_CONFIG_VALUE_2` | `url.https://github.com/.insteadOf`, `git@github.com:` |
| `GIT_CONFIG_KEY_3`, `GIT_CONFIG_VALUE_3` | `url.https://github.com/.insteadOf`, `ssh://git@github.com/` |
| `GIT_CONFIG_KEY_4`, `GIT_CONFIG_VALUE_4` | `credential.https://github.com.helper`, `!gh auth git-credential` |
| `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`, `GIT_TERMINAL_PROMPT` | `/dev/null`, `1`, `0` |

The git variables are those that the Paseo Hub gives its runs, without `GH_TOKEN`.

### bin/gh and the token CLI

[bin/gh](../bin/gh) is a POSIX shell script. In [login mode](#login-mode), when `YADA_GITHUB_LOGIN` is set, it first runs the [gh guard](#the-gh-guard). It runs `node <YADA root>/src/token-cli.ts` for the token, exports it as `GH_TOKEN`, removes its own directory from `PATH`, also under another name such as a symbolic link, and runs the next `gh` on `PATH` with the same arguments. Without a token it exits with status 1 and runs no `gh`.
git's credential helper `gh auth git-credential` runs through bin/gh too, so `git push` and `git fetch` over HTTPS use the same token. The agent finds bin/gh only while its `PATH` keeps YADA's `bin` first.

[src/token-cli.ts](../src/token-cli.ts) prints one token on stdout, from [the cache](#the-token-cache). Without an argument it is the token that the `YADA_GITHUB_*` variables name, or in login mode the login's token. With a project name it is [YADA's own token](#yadas-own-token) of that project, from `projects/<project>/config.json` in YADA's root: the author token for its repository with no permission limit, or in login mode the login's token. Every error goes to stderr as `yada token: <reason>` with exit status 1, and no reason contains the key, the JWT, or a token.

### The token cache

The tokens are cached in `${XDG_CACHE_HOME:-$HOME/.cache}/yada/tokens/`, a directory of mode 700, one file per app, repositories, and permissions, named by their sha256. A file holds `{ "token", "expiresAt" }` with mode 600. It is written to a temporary file and renamed into place, so a reader never sees half a file.
A cached token is used while more than 15 minutes of it remain (`freshToken`). Otherwise the CLI mints a new one and replaces the file. There is no lock: two concurrent mints each write a valid token. A file that cannot be read or parsed is minted again. A cache that cannot be written leaves the new token uncached.

### Minting

The key file is the `keyFile` of the app in `config.json`. When the host sets `dispatch.githubApps.<app>.keyFile` in the [local override](3-current-state.md#the-local-override), that path applies. `mintInstallationToken` reads the app's key file with the same rules as the [Decisions API key](10-judgments.md#the-decisions-api-adapter): a regular file of the Tracker's user, readable by nobody else, outside YADA's source and the working directory, and not empty. A key file of another owner, or one that its group can read, such as a root-owned file of mode 640, is unusable.
It signs an RS256 JWT with `iat` 60 seconds ago, `exp` 540 seconds ahead, and the app ID as `iss`. It reads `GET /repos/<owner>/<repo>/installation` for the first repository, then asks `POST /app/installations/<id>/access_tokens` for a token of the repositories' names, and of the permissions when there are any. Both calls go to `https://api.github.com` with the headers `Authorization: Bearer <JWT>`, `Accept: application/vnd.github+json` and `X-GitHub-Api-Version: 2022-11-28`, and each has 10 seconds. Only HTTP 201 with `token` and `expires_at` is a token.
All repositories must have one owner. Each failure names the first repository and its step: `Cannot mint a GitHub App token for <owner/repo>: <the installation read answered HTTP <status>|the installation read gave no installation ID|the token request answered HTTP <status>|the token answer is incomplete|GitHub could not be reached|GitHub did not answer in time>.`
A token lasts GitHub's one hour. YADA never revokes one.

### YADA's own token

A `--dispatch` pass of a project with GitHub Apps acts with the author app's token, `example-author[bot]` in this example. `projectRequest` in [src/github-app.ts](../src/github-app.ts) limits it to the project's repository. A project with an Auditor adds its `dispatch.audit.yadaRepository` when that is another repository, so that a Widget pass can file the `yada` fixes in example-org/automation. Both repositories have one owner, so one installation token covers them. The role tokens stay limited to the project's repository. A project with `github.blockerRepositories` also mints a token with `issues: read` only for its [blockers read](3-current-state.md#the-blockers-read). The [timer](11-timer.md#a-round) gets it for each pass, and for its incident writes, from the same cache. For a manual pass, `node src/token-cli.ts <project>` prints it:

```sh
GH_TOKEN=$(node src/token-cli.ts demo) npm start -- demo --dispatch --dry-run
```

### Limits

Agents run as the same operating-system user as YADA, so an agent can read the key files and the token cache. The GitHub access is encapsulation, not a security boundary.

## Login mode

A project that cannot install a GitHub App sets [`dispatch.githubLogin`](3-current-state.md#configuration) instead of `dispatch.githubApps`: `{ "login", "name", "email" }`. YADA and every agent then act as that one ordinary GitHub login, with the token that the host's `gh` keeps for it (`gh auth token --hostname github.com --user <login>`). `dispatch.agentLogin` equals the login. The login can also be the project's owner.
[src/github-login.ts](../src/github-login.ts) implements login mode. Use a dedicated login and the guards described below.

### The logins of the events

`eventLogins(configuration)` gives the logins that the [role events](19-role-events.md#the-rules), the [role results](20-role-results.md), and the [flow's](22-flow.md) gates read, as `{ owner, author, reviewer }`. With GitHub Apps, `author` and `reviewer` are the apps' bot logins. In login mode both are the login. Without either, `author` is `dispatch.agentLogin` and `reviewer` is empty. Hub mode's runner, the flow's runner, and the audit stage use it.
This mode changes no rule of the events, the results, or the gates. With one login, the author of a command, of an output, and of a review is the same login.

### The login's environment

The creations of a project in login mode carry `env`, built by `loginEnvironment(login, repositories, role, root, path)`. `roleEnvironment` gives it, or `agentEnvironment` with GitHub Apps. It holds no secret:

| Variable | Value |
| --- | --- |
| `PATH` | `<YADA root>/bin:<the host's PATH>` |
| `YADA_GITHUB_LOGIN` | The login. bin/gh and the token CLI use its token from the host's `gh` |
| `YADA_GITHUB_REPOSITORIES` | The repositories that the [gh guard](#the-gh-guard) permits, in `owner/name` form, separated by commas: the project's repository, and for the [Auditor](#the-auditor) also `dispatch.audit.yadaRepository` when that is another one |
| `YADA_ROLE` | The role of the agent, such as `Worker` |
| `GIT_CONFIG_*` | `user.name` and `user.email` from `dispatch.githubLogin.name` and `.email`, the two `insteadOf` rules and the credential helper `!gh auth git-credential` of the [app environment](#the-agents-environment), then the push rewrites below |
| `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`, `GIT_TERMINAL_PROMPT` | `/dev/null`, `1`, `0` |

Only the Worker, the Fixer, and the Documenter push. The `pushInsteadOf` rules change each push URL that starts with `https://github.com/`, `git@github.com:`, or `ssh://git@github.com/`. The new URL starts with `https://push-refused.yada.invalid/`, an address that never resolves. Thus the push of another role fails before it sends anything.
The three pushing roles also get a longer rule for each permitted repository, which gives back its own HTTPS URL. git uses the longest match. Thus these roles push only to a permitted repository.
git does not change an explicit `pushurl` of a remote. git also matches a prefix. Thus the rules do not refuse a repository whose name starts with a permitted name, such as `owner/repo-two` for `owner/repo`.

### The gh guard

Every agent holds the owner's full-power login. Thus, in login mode, bin/gh runs `node <YADA root>/src/gh-guard-cli.ts <arguments>` before the host's `gh`. `ghRefusal(args, { repositories, role, env })` in [src/gh-guard.ts](../src/gh-guard.ts) reads only the arguments, `YADA_GITHUB_REPOSITORIES`, `YADA_ROLE`, `GH_REPO`, and `GH_HOST`. A refusal goes to stderr as one line, `yada gh guard: refused: <reason>.`, with exit status 1, and no `gh` runs.

| The guard refuses | The guard permits |
| --- | --- |
| Each add of a label that passes a human gate, `agent:spec-approved` or `agent:approved` (`gateLabels`), without regard to case: `issue edit` and `pr edit` with `--add-label`, `issue create` and `pr create` with `-l` or `--label`, each in a comma-separated list, and a `labels` field of a `gh api` write to `issues/<n>/labels`, `issues`, `issues/<n>`, `pulls`, or `pulls/<n>`. Also each label write that the guard cannot see: `issue create` and `pr create` with `--recover`, a `labels` field from a file (`-F labels[]=@file`), and `--input` on these endpoints. The label definitions: `label create`, `edit`, `delete`, and `clone`, and each `gh api` write to `labels` or `labels/<name>` of the repository | Each label removal: `--remove-label`, and `DELETE` on `issues/<n>/labels` and `issues/<n>/labels/<name>`. Each add of another label by the same routes, such as `agent:in-progress`, `agent:subtask`, or `bug`. `label list`, and reads of labels |
| Merges, approvals, closes, reopens, and deletes: `pr merge`, `pr review --approve`, `pr close`, `pr reopen`, `issue close`, `issue reopen`, `issue delete`, `issue transfer`, and the API writes to `pulls/<n>/merge` and `merges`, a review with the event `APPROVE`, a `state` field on `issues/<n>` or `pulls/<n>`, and a review dismissal | `pr review --comment` and `--request-changes`, and reviews through the API with another event |
| Token reads and login changes: `auth token`, `auth status --show-token`, `auth login`, `logout`, `refresh`, `switch`, and `setup-git`, `config set`, `secret`, `variable`, `ssh-key`, `gpg-key`, `extension`, `gist`, `codespace`, and `gh api user/<settings>` | `auth status`, `auth git-credential`, which git's credential helper needs, and `config get` and `list` |
| Other repositories and hosts: a `-R` or `--repo` value, `GH_REPO`, a GitHub URL outside a text value, or the repository of `repo view` and `repo clone` that `YADA_GITHUB_REPOSITORIES` does not list, `GH_HOST` or `--hostname` other than `github.com`, `gh api repos/<other>/...`, and the API paths `orgs`, `admin`, `enterprises`, `app`, `applications`, `installation`, `authorizations`, `repositories`, `teams`, and `projects` | The permitted repositories in each form, without regard to case, and `{owner}/{repo}` |
| Repository and Actions changes: `repo create`, `delete`, `edit`, `rename`, `archive`, `fork`, and `sync`, `workflow run`, `enable`, and `disable`, `run rerun`, `cancel`, and `delete`, `release` writes, `project` writes, `cache delete`, and each other command or subcommand that the guard does not list | Reads: `issue` and `pr` `list`, `view`, and `status`, `pr diff`, `checks`, and `checkout`, `repo view`, `list`, `clone`, and `set-default`, `run` and `workflow` reads, `release` reads, `search`, `status`, `browse`, and help |
| `gh api` writes other than those of the roles, also each write outside the permitted repositories, and a body in `--input` where the guard must see a label, a state, or an event | `gh api` reads in the permitted repositories, and the writes: an issue, an issue comment and its edit and delete, a pull request and its edit, a review comment and its reply, edit, and delete, a review and its event without `APPROVE`, a review's body, requested reviewers, a reaction, and a check run and its update |
| `gh api graphql` with a mutation or a subscription, also in a query with other operations, and a query in a file or in `--input` | A visible query, also with the word `mutation` in a string or a comment. The Fixer's mutation with the one field `resolveReviewThread` and its selection, for the [project gate](22-flow.md#gates). The guard cannot see whose thread it is |
| A push through `gh` (`pr update-branch`, `issue develop`, and `pulls/<n>/update-branch`) of a role other than the Worker, the Fixer, and the Documenter | The same push of those three roles |
| Each write of the Auditor | The Auditor's reads |

Every other role may make the permitted writes: comments, issues, pull requests, and reviews.
The role prompts tell the roles to set and remove labels: the Product Manager and the Architect remove the approval labels on a new revision, the Worker sets `agent:in-progress` and `agent:subtask`, and the Reviewer and the Documenter label a filed issue `bug` and `agent:backlog`. The guard permits these commands, because none of them passes a human gate. A label must exist in the repository before a role can add it, and only the owner defines labels. The prompts also tell the Reviewer to approve and to write the check run `Paseo review`. In login mode the guard refuses the approval. GitHub refuses a check run from a login's token, because only a GitHub App can write one.
The guard stops mistakes and drift, not a determined agent. The agent can run the host's `gh` by its path. It can also read the login's token from the storage of `gh`, or get it through `git credential fill`. The [Bash guard](#the-bash-guard) refuses the common forms of these commands for a Claude agent.

### The Bash guard

A Claude role agent in login mode also gets a Claude Code `PreToolUse` hook. [src/bash-guard-cli.ts](../src/bash-guard-cli.ts) reads the hook's JSON input on stdin. `hookAnswer` in [src/bash-guard.ts](../src/bash-guard.ts) answers for a `Bash` or `Monitor` call. For a refused command it prints the denial `{ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "YADA's Bash guard refused the command: <reason>." } }` and exits with status 0. For any other call it prints nothing, so Claude Code's own permission rules apply. Input that is not JSON gives exit status 1, which blocks the call.
`bashRefusal(command, root)` reads only the command's text. It refuses a command that:

- Runs a `gh` by a path other than `<YADA root>/bin/gh`, or sets `PATH` in a command that runs `gh`.
- Lists the paths of `gh`, which show the host's `gh`: `which -a gh`, `type -a`, `-p`, or `-P gh`, `command -v` or `-V gh`, and `whereis gh` and `where gh`, also inside a substitution. A lookup of another command, such as `which -a pnpm`, is permitted.
- Expands, prints, or sets `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, or `GITHUB_ENTERPRISE_TOKEN`. The guard permits a search for the name, such as `grep GITHUB_TOKEN .github/`.
- Names the stored login of `gh`: `.config/gh`, `hosts.yml`, `GH_CONFIG_DIR`, or the keychain entry `gh:github.com`.
- Reads the keychain with `security find-generic-password`, `find-internet-password`, `dump-keychain`, or `export`, or with `secret-tool lookup`.
- Uses git's credential helper: `git credential`, `git-credential`, `gh auth git-credential`, or `credential.helper`.
- Calls `api.github.com`, `uploads.github.com`, or `github.com/api/` with `curl`, `wget`, `http`, or `xh` and its own authorization.

`hookSettings(root, node)` gives the contents of `.claude/settings.local.json` that register the hook. It has one `PreToolUse` entry with the matcher `Bash`. Its one hook is a `command` hook in exec form: `node` with the argument `<YADA root>/src/bash-guard-cli.ts`. Its `onFailure` is `"block"`, so a hook that cannot run blocks the call. Claude Code 2.1.329 documents this form. Paseo 0.17.1 starts Claude with the setting sources `user`, `project`, and `local`. Thus Claude reads the local settings of the agent's working directory. Paseo's creation has no field for per-agent settings.
In login mode, hub mode's start writes that file into the issue's worktree. It writes the file after it puts the worktree on its commit ([the workspace of an issue](21-hub-mode.md#the-workspace-of-an-issue)). `installWorktreeFile` in [src/git.ts](../src/git.ts) first adds `/.claude/settings.local.json` to the repository's `info/exclude`, one time. Thus `git status`, the [kept work](21-hub-mode.md#kept-work), and each commit leave the file out. It writes no file that the repository tracks: then the start fails with the reason. The node of the file is the Tracker's own. A dry run writes nothing. The user's `~/.claude/settings.json` does not change.
A message to a living agent in login mode first writes the same file into the worktree of the issue's workspace, also when an earlier start wrote it. Thus an agent whose worktree lacks the hook, or whose hook changed, has it again before its next turn. When Paseo lists no worktree for the issue's workspace, the pass sends no message: the event fails with the reason `Paseo lists no worktree of the workspace <id> of issue #<n>, so YADA cannot install the Bash guard for agent <id>.` A dry run writes no file. The Auditor's start and an agent started by hand install no hook. A Codex agent reads no Claude Code hook. The agent can change or remove the file, so this guard also stops only mistakes and drift.

### YADA's own token in login mode

`node src/token-cli.ts <project>` of a project in login mode prints the login's token. `projectLogin` reads the login from the configuration. `loginToken` runs the host's `gh auth token --hostname github.com --user <login>`. `hostGhEnvironment` removes YADA's `bin` from the `PATH` of that `gh`, also under another name. It also removes `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, and `GITHUB_ENTERPRISE_TOKEN`. Thus `gh` reads the stored token of the login, not a token of the caller. The token is not cached, and YADA writes it to no file and no log. A failure gives `yada token: The host's gh has no token of the login <login>. Run gh auth login as <login> on the host.`
The [timer](11-timer.md#a-round) gets the same token for each pass of such a project. Its board reads, blockers read, and writes all use it, because the login's token covers every repository that the login can reach.

### Project folder

Each `projects/<name>/prompts/` holds the values, role rules and optional `templates/`. The agent CLI discovers only folders with `prompts/values.json`. The generic [Auditor limits](../prompts/defaults/auditor.md) restrict reads to the supplied audit. The [example](../projects/example/book/README.md) supports every renderer role without a personal tool directory.

[Rendering contract](../test/prompt-contract.ts) checks the shared envelope and the configured role outputs of each participating project.
