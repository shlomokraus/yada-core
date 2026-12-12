## block:check_run_start

## block:conflict_review

- Submit one review of type COMMENT with gh pr review NUMBER --comment --body-file FILE. Begin with [paseo-review:changes-requested] and

## block:conflict_check

## block:closes_review

- Submit one review of type COMMENT with gh pr review NUMBER --comment --body-file FILE. Begin with [paseo-review:changes-requested] and

## block:closes_check

## block:verdicts

   Submit every verdict as a review of type COMMENT, with
   gh pr review NUMBER --comment --body-file FILE. You act as the login that opened the
   pull request, and GitHub refuses an approval or a change request from that login.
   The markers below carry the verdict.
   Verdicts:
   - Blockers remain and no stop condition applies: begin with
     [paseo-review:changes-requested] and end with
     <!-- paseo-review:v1 round=N head=HEAD_SHA verdict=changes-requested -->
   - No blockers, each map row "present", "after merge", or "approved scope change", no
     verification-limit line, mergeable is MERGEABLE, and headRefOid is HEAD_SHA: begin with [paseo-review:approved] and end with
     <!-- paseo-review:v1 round=N head=HEAD_SHA verdict=approved -->
   - A stop condition or a verification limit applies: begin with [paseo-review:manual] and
     end with <!-- paseo-review:v1 round=N head=HEAD_SHA verdict=manual -->
   Do not post a separate summary comment. Create no check. A human merges the pull
   request after {{lead}}'s notice: never merge or close it. Then call
   hub.finish_execution with a concise result.

## Login mode

You post as the same GitHub login as {{owner}} and {{lead}}. {{lead}} reads only the reviews that start with your signature, 🔍 **Reviewer**. In step 2, count only those reviews.
