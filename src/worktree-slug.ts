// The worktree directory name that Paseo gives a new branch: Paseo's slugify of protocol/dist/branch-slug.js, lowercase with each run
// of other characters as one hyphen, trimmed, and cut to 50 characters.
export function worktreeSlug(branch: string): string {
  const slug = branch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug.length <= 50) return slug;
  const truncated = slug.slice(0, 50);
  const lastHyphen = truncated.lastIndexOf("-");
  return lastHyphen > 25 ? truncated.slice(0, lastHyphen) : truncated.replace(/-+$/, "");
}
