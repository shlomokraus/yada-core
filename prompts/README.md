# Role prompts

This directory holds YADA's generic role prompts with their base prompt and templates.

## Generic role prompts

A project's names, paths, and logins are `{{name}}` placeholders. A rendered prompt holds no data of a run: YADA sends it as the agent's system prompt, and the task in the first message. A passage that only some projects need is a named slot, `{{block:name}}`, alone on its line.
[Book chapter 17](../book/17-role-prompts.md) describes the base prompt, the placeholders, the blocks, the rendering, and the role settings. [Hub mode](../book/21-hub-mode.md) sends them, in the creation that [starts a role agent](../book/18-event-input.md#starting-a-role-agent).

The [base prompt](base.md) holds the rules for every role, from the shared contract. YADA puts the role's summary, the first paragraph of its role prompt under `# Your role`, first, then the base prompt, and the role prompt last. It starts with the order of rules: the project's rules win over the role prompt, and the role prompt wins over the generic rules.
The [code rules](code.md) hold the rules on branches, commits, pushes, pull requests, and the definition of done. YADA puts them after the base prompt only for the Worker, the Fixer, and the Documenter.

- [Product](product.md): the product spec comment, `[paseo-pm:spec]`.
- [Architect](architect.md): the plan comment, `[paseo-architect:plan]`, with its subtasks.
- [Worker](worker.md): the brief of its command, a subtask of the plan, a spec, or the issue text, and its pull request.
- [Reviewer](reviewer.md): one formal review of a pull request, its verdict, and the `Paseo review` check.
- [Fixer](fixer.md): the corrections of the latest review's findings on the same pull request.
- [Documenter](documenter.md): the Book after an issue's pull requests merged, in a docs pull request.
- [Auditor](auditor.md): YADA's own role outside the flow. It audits the process of an issue that YADA closed as completed, from the files of its audit folder, and writes only `report.json`. It gets the base prompt without the code rules, and without the base prompt's sections for agents that work in the repository.

A project keeps `values.json`, rule overrides and optional `templates/` in `projects/<name>/prompts/` at the repository root. [Auditor limits](defaults/auditor.md) apply when the project supplies no override.

Some slots have a default block: generic text that a project can replace. [defaults/base.md](defaults/base.md) holds the `Paseo review` rule, the test procedure with its Linux limit prefix, and the `asd-ste100` writing rule of the base prompt, [defaults/code.md](defaults/code.md) the Conventional Commits format of the code rules, and [defaults/reviewer.md](defaults/reviewer.md) the Reviewer's check run, its review types, and its verdicts. A project's block of the same name replaces a default block, and its empty block removes it. A project in login mode, whose agents post as one ordinary login, copies the sections of [variants/single-login/base.md](variants/single-login/base.md) and [variants/single-login/reviewer.md](variants/single-login/reviewer.md) into its own `base.md` and `reviewer.md`.

Roles get the templates they need as rendered text. A project can supply its own templates in `projects/<name>/prompts/templates/`.

Default templates: [bug](templates/bug.md), [plan](templates/plan.md), [pull_request](templates/pull_request.md), [spec-example](templates/spec-example.md), [spec](templates/spec.md).

## Role results

The agents post no result receipts. YADA reads each role's result from GitHub alone, in the form that the role prompt defines ([Book chapter 20](../book/20-role-results.md)). The run rules of [Book chapter 7](../book/7-run-end.md) decide only whether an agent's run goes on.
