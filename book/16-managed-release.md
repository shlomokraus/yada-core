# 16. Managed release

YADA can run from a release checkout that the agent user cannot change. This mode is for projects that use agents with the same operating-system account as the timer.

Set `YADA_MANAGED_RELEASE=1` in the timer loop's environment. In this mode, each round checks that the checkout is on `main` and has no tracked changes. The timer does not fetch or merge code. A failed check skips all project passes and records a failed round. A clean checkout runs the installed commit.

The operator owns the release checkout and its Git files. The timer user needs read access to the code. The timer user also needs write access to `.yada` for locks and logs. Keep `.yada` in a separate writable state directory. Do not give an agent write access to the release checkout.

To install a new release, the operator reviews and merges the change on GitHub. The operator then fast-forwards the release checkout to that exact `main` commit. The operator verifies a clean checkout and restarts the timer loop. The restart loads changes to the loop itself. Record the commit and the loop's status in the pipeline log.

Do not add a new project to the timer's [project list](11-timer.md#the-host-file) until its full manual pass and rollback check pass. The timer's incident issue reports repeated pass failures. A separate check must report a stopped timer, because a stopped timer cannot create its own incident.

This host does not use this mode. Its timer runs in the canonical checkout and fast-forwards it to `origin/main` ([chapter 11](11-timer.md)).
