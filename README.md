# YADA

Start with [the Book of YADA](book/README.md) for the implemented system, architecture, configuration, and tests.

A small Tracker that takes queued GitHub issues through their full workflow.

The engine reads GitHub and Paseo, decides one next action per issue, and rechecks the facts on a later pass. Project rules live under `projects/<name>/`. The included `example` is board-only and has no credentials.

Use Node.js 24 or later. Run `npm test` for offline checks. See [configuration](book/3-current-state.md#configuration) before using a real project. Keep downstream settings out of the shared history.

See [install and update a downstream pack](book/2-architecture.md#install-and-update-a-downstream-pack) for setup, verification, and rollback.

## The idea

```mermaid
flowchart LR
    G[GitHub: project, issues, dependencies, PRs] --> T[Tracker]
    P[Paseo: agent state and results] --> T
    T -->|State and rule questions| D[Decisions API]
    D -->|Answers and evidence| T
    T -->|Direct agent starts| P
    T -->|Issue, board, merge, and closure actions| G
    T -->|Questions and approval requests| H[Human]
    H -->|Authenticated answers| T
```

There is one workflow owner: the Tracker.
It does not need a lead agent, Paseo Hub, or a chat assistant to operate.
Paseo runs agents. The Decisions API answers rule questions. Neither component schedules the next stage.

Once an authorized issue enters Planned, the Tracker continues until completion or a condition that needs human input.
Human approval gates are part of the automatic workflow, not a separate manual coordinator.

## Read in this order

1. [The Book of YADA](book/README.md): the implemented system, its architecture, and its current state. Agents start here.
2. [FLOW.md](FLOW.md): project startup, issue flow, agent checkpoints, multiple tasks, and saved state.
3. [RULES.md](RULES.md): configurable questions and how their answers select the next action.
4. [prompts/README.md](prompts/README.md): role instructions adapted from the current agents.

The core roles are Product, Architect, Worker, Reviewer, and Fixer.
Documenter handles the Book after delivery. An optional Auditor checks the process after closure.

## Keep it small

- Start from a fresh repository and a fresh history.
- Keep workflow rules separate from execution.
- Keep generic prompts shared. Put overrides in the project pack.
- Use native GitHub issues, subissues, dependencies, Project items, and PRs.
- Start every agent directly through Paseo.
- Store enough state to resume an interrupted action without creating a duplicate.
- Do not add a framework, dashboard, deployment system, or legacy compatibility layer now.

Each coding slice starts with the desired transition and a failing test.
This repository starts agents and moves board cards only with `--dispatch`, and `--dispatch --dry-run` only shows those writes. The timer adds only its incident issues and its stall alerts. The operator installs its user units; nothing else changes services, and no automatic merges are enabled today.
