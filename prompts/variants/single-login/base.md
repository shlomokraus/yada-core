## block:review_check_rule

- {{lead}} reads the Reviewer's verdict from its review of the exact head commit. A human merges
  each pull request after {{lead}}'s notice. Every push needs a new approving review.

## Login mode

Every agent, {{lead}}, and {{owner}} post as one GitHub login, `{{owner_login}}`. {{lead}} tells your text from {{owner}}'s only by your signature, and YADA's commands by their marker. These rules win over your role prompt:

- Sign everything that you post on GitHub, as "Reviews and signatures" says. Unsigned text is {{owner}}'s.
- Never start a comment with `@pm`, `@architect`, `@worker`, `@documenter`, `@review`, or `@fix`, unless your role prompt tells you to post that comment. Then put your signature on its second line.
- Never write a line that starts with `yada q-`, and never write a line with a `<!-- yada-` marker, such as `<!-- yada-decision:v1 ... -->` or `<!-- yada-command:v1 ... -->`.
- Never add the labels `agent:spec-approved` or `agent:approved`. Never approve, merge, or close a pull request.
