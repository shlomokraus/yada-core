📋 **Product Manager**
[paseo-pm:spec]

<!--
The product manager's spec comment. Keep the sections in this order. Write "None." in a mandatory
section that has nothing to say; delete a section marked optional when it doesn't apply. The rules
for writing each section are in the Product Manager's role prompt, and spec-example.md shows the length and form
wanted; this file fixes only the shape. Delete these comments.

On a revision: the line after [paseo-pm:spec] is "Changes since revision N: ..." (one sentence; when
feedback reverses an earlier decision, name the comment it came from). Mark changed items "(changed)"
and new items "(new)" after their ID; list each retired ID once more as "(retired)" with the reason in
a few words. Never renumber.
-->

## Problem

<!-- Who, in what situation, what goes wrong today, and what they want instead. One or two lines.
Then one line, **Signal:**, with the existing signal that will show P1 worked (an event, metric or
support pattern that already exists) or the question new instrumentation must answer. No targets. -->

**Signal:**

## Size and scope

**Size:** <!-- S, M or L by product scope, with the reason, and what that rules out. -->

**In scope:**

**Out of scope:**

## Facts that shape the product

<!-- Optional: only when the feature depends on an outside service or an unverified limit. Each fact
with its evidence (a link, or what was requested and what came back) and date, then → the product
decision it leads to. End with the recommendation: go or no-go, and the way in. -->

## Approach

<!-- Optional: only when a material tradeoff was decided. At most five sentences: the chosen approach,
the decisive tradeoff, what it gives up, the assumption most likely to overturn it, and the evidence
that would change the recommendation. -->

## Flows

### P1: <name>

1.

Check: <!-- one line: how to see that this flow works on its own -->

## States and rules

<!-- One sentence per rule, one rule per sentence. Name the actor. Use the core terms. -->

- R-1:

## Acceptance criteria

<!-- One line each: three short sentences that start with Given, When and Then. Include failure cases
and at least one criterion for existing behavior that must not change. Every rule has a criterion. -->

- AC-1: Given .... When .... Then ....

## Wording

<!-- Optional: only where the exact text is the decision, such as errors, limits and confirmations. -->

## Book pages this changes

<!-- Chapters under {{book_path}}/ whose rules or guides this changes, with the change in one line each. -->

## Notes for the Architect

<!-- Optional: product constraints with technical consequences, and spikes needed. Never solutions. -->

## Later

<!-- Optional, at most three: tempting extras kept out of scope. -->

## Assumptions

<!-- Defaults taken where the request is silent. Approving the spec accepts them. -->

## Decisions for {{owner}}

<!-- At most three, blocking ones first. Each: the question, why it matters, then the options lettered
A, B, C with one marked **Recommended:**, so {{owner}} can answer with the letters alone. -->

## Suggestions

<!-- Optional, and not part of what {{owner}} approves. Book gaps first: each question the Book didn't
answer (or answered wrongly), what the code showed (file:line), and the Book page it belongs on.
Then other work noticed. Then one draft decision-log entry per material product decision in this
spec: situation, rejected approach, chosen approach, decisive tradeoff, boundary. -->

<details><summary>Evidence</summary>

<!-- Optional, and not part of what {{owner}} approves. One line per material claim the spec relies on:
E-1, E-2 ..., its type (fact, inference, assumption, open decision), the claim, the source, and the
commit or date. Claims already under Facts that shape the product or Assumptions are not repeated. -->

</details>

<!-- paseo-pm:v1 revision=R blocked=B commit=SHA -->
