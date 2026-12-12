# Default blocks of the Reviewer prompt

These blocks hold the generic text of the [Reviewer prompt](../reviewer.md) at its `{{block:name}}` slots: its `Paseo review` check run, its review types, and its verdicts. A project that defines a block of the same name in `projects/<project>/reviewer.md` replaces it. A project in [login mode](../variants/single-login/reviewer.md) replaces them, because an ordinary login can create no check run and cannot approve its own pull request.

## block:check_run_start

Check run. Right after eligibility, create a GitHub check run named "Paseo review"
on the PR head SHA you are reviewing, with status in_progress:
  gh api repos/{{repository}}/check-runs -f name="Paseo review" \
    -f head_sha=HEAD_SHA -f status=in_progress
Keep its id. Step 9 completes it; never leave it in progress.

## block:conflict_review

- Submit one REQUEST_CHANGES review. Begin with [paseo-review:changes-requested] and

## block:conflict_check

- Complete the check run with conclusion failure, output[title] "Merge conflicts
  with main", and the conflicting files in output[summary].

## block:closes_review

- Submit one REQUEST_CHANGES review. Begin with [paseo-review:changes-requested] and

## block:closes_check

- Complete the check run with conclusion failure, output[title] "Closes another
  issue", and the other issues in output[summary].

## block:verdicts

   Verdicts:
   - Blockers remain and no stop condition applies: REQUEST_CHANGES. Begin with
     [paseo-review:changes-requested] and end with
     <!-- paseo-review:v1 round=N head=HEAD_SHA verdict=changes-requested -->
   - No blockers, each map row "present", "after merge", or "approved scope change", no
     verification-limit line, mergeable is MERGEABLE, and headRefOid is HEAD_SHA: APPROVE. Begin with [paseo-review:approved] and end with
     <!-- paseo-review:v1 round=N head=HEAD_SHA verdict=approved -->
   - A stop condition or a verification limit applies: REQUEST_CHANGES. Begin with [paseo-review:manual] and
     end with <!-- paseo-review:v1 round=N head=HEAD_SHA verdict=manual -->
   Do not post a separate summary comment. After the review is visible on the PR,
   complete the check run with PATCH repos/{{repository}}/check-runs/ID:
   status=completed, details_url=the review's html_url, and conclusion success
   (approved), failure (changes-requested), or action_required (manual). Set
   output[title] to the verdict and round, and output[summary] to the open AR-* IDs
   (or "No blockers"), the review link, and the CI result lines and check link from the checks gate. If the head SHA moved during the review,
   still complete the check on the SHA you reviewed. Then call hub.finish_execution
   with a concise result.
