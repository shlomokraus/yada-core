<!--
An example spec, not a template: the product side of YADA's dry run (`--dispatch --dry-run`),
rewritten after the fact to show the length, the level of detail and the form a spec should have.
Write specs with spec.md. The example uses a synthetic revision in its end marker.
-->

📋 **Product Manager**
[paseo-pm:spec]

## Problem

{{owner}} changes YADA's chain, answer or judgment rules while issues are in progress. Today only a real `--dispatch` pass shows what a change does to them, and that pass starts agents, posts comments and moves cards.

**Signal:** none exists today. The question for release: does {{owner}} run a dry run before a rule change reaches the timer?

## Size and scope

**Size:** M. A new mode of an existing command, with a rule that no write happens and no outside dependency. Rules out a dry run in the timer.

**In scope:** `start <project> --dispatch --dry-run`, run by hand.

**Out of scope:** dry runs in the timer. A dry run without `--dispatch`. Guessing the answers of Paseo or the Decisions API.

## Approach

The dry run makes the reads of a real pass and prints each write that the pass would make, instead of making it. It gives up what follows an answer that only a real write gets, such as the question after a judgment. The assumption most likely to overturn it is that {{owner}} cannot tell a planned write from a real one in the output. A dry run that differs from the real pass after it would change the recommendation.

## Flows

### P1: See a pass without its writes

1. {{owner}} runs `npm start -- yada --dispatch --dry-run` in a worktree.
2. YADA reads the board, GitHub and Paseo as a real pass does.
3. YADA prints each issue's position and each write that the real pass would make, in the order of a real pass.
4. Nothing changes on GitHub, in Paseo or in the Decisions API.

Check: a real pass right after the dry run, over the same facts, makes the writes that the dry run named.

## States and rules

- R-1: A dry run makes no write: no GitHub mutation, no Paseo creation or message, and no Decisions API request.
- R-2: A dry run never guesses an answer. An issue that awaits a planned write shows what it awaits.
- R-3: `--dry-run` is valid only after `--dispatch`, once.
- R-4: YADA blocks a write that a dry run would make by mistake, and the run fails with its reason.

## Acceptance criteria

- AC-1: Given an issue whose next step starts an agent. When {{owner}} runs a dry run. Then the output names the creation as a planned effect, and Paseo has no new agent.
- AC-2: Given a result that awaits its judgment. When {{owner}} runs a dry run. Then the issue shows that it awaits the judgment, and no Decisions API request is sent.
- AC-3: Given `--dry-run` without `--dispatch`. When {{owner}} runs the command. Then it fails as a usage error.
- AC-4: Given a write path that ignores the dry run. When the dry run reaches it. Then the request is not sent, and the run fails with "The dry run blocked a write".
- AC-5: Given the same facts. When a real pass runs right after a dry run. Then its writes equal the dry run's planned effects.

## Book pages this changes

- book/6-dispatch.md: a new section, The dry run.
- book/README.md: the Run row names `--dispatch --dry-run`.

## Assumptions

- The output is JSON, like the output of a real pass.

## Decisions for {{owner}}

None.

<!-- paseo-pm:v1 revision=1 blocked=false commit=1234abc -->
