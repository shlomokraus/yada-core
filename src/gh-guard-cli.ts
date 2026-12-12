import { ghRefusal } from "./gh-guard.ts";

// The shell of the gh guard (Book chapter 17, "The gh guard"): bin/gh runs `node src/gh-guard-cli.ts <gh arguments>` in login mode
// before the host's gh. It exits with status 0 when the guard permits the command. Otherwise it writes the one-line refusal to stderr
// and exits with status 1.

const { YADA_GITHUB_REPOSITORIES = "", YADA_ROLE = "", GH_REPO, GH_HOST } = process.env;
const refusal = ghRefusal(process.argv.slice(2), {
  repositories: YADA_GITHUB_REPOSITORIES.split(",").filter((name) => name !== ""), role: YADA_ROLE, env: { GH_REPO, GH_HOST },
});
if (refusal !== null) {
  process.stderr.write(`${refusal}\n`);
  process.exitCode = 1;
}
