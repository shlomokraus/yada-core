# Default blocks of the code rules

These blocks hold the generic text of the [code rules](../code.md) at their `{{block:name}}` slots that a project can replace. A project that defines a block of the same name in `projects/<project>/code.md` replaces it. A project whose repository names its commits and pull-request titles in another form than Conventional Commits replaces the commit format.

## block:commit_format

- Use Conventional Commits for every commit and pull-request title:
  `<type>(<optional-scope>): <imperative description>`. Typical types are `feat`, `fix`, `refactor`,
  `test`, `docs`, `build`, `ci`, and `chore`.
- Include a descriptive commit body for non-trivial changes: explain the intent, important design
  choices, and verification. Split unrelated work into separate conventional commits.
