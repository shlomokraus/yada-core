// Opt-in live check against GitHub: which actions change an issue's role facts, and which of five key components each action
// changes (Book chapter 19, "The change keys"). It writes to the repository that YADA_GITHUB_LIVE_REPOSITORY names, with GH_TOKEN:
// a scratch issue, two scratch branches, and a pull request between them. In a finally, it closes both and deletes the branches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { readRoleFacts } from '../../src/github.ts';

const repository = process.env.YADA_GITHUB_LIVE_REPOSITORY;
const token = process.env.GH_TOKEN;
const api = 'https://api.github.com';
const connection = { url: `${api}/graphql`, token, fetch };
// The time that GitHub gets to show an action in its reads.
const settle = 5000;
const components = ['updatedAt', 'comments', 'references', 'pullUpdatedAt', 'pullReviews'];

// The smallest key for RoleFacts that this check allows: each action that changed the facts changed one of its components (Book
// chapter 19).
const allowedKey = ['updatedAt', 'pullUpdatedAt', 'pullReviews'];

async function rest(method, path, body) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: { Authorization: `bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    ...body === undefined ? {} : { body: JSON.stringify(body) },
  });
  if (!response.ok) throw new Error(`${method} ${path}: GitHub returned HTTP ${response.status}: ${await response.text()}`);
  return response.status === 204 ? null : response.json();
}

async function graphql(query, variables) {
  const response = await fetch(connection.url, {
    method: 'POST',
    headers: { Authorization: `bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
  const page = await response.json();
  if (page.errors?.length) throw new Error(page.errors[0].message);
  return page.data;
}

const keyQuery = `
  query ChangeKey($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        updatedAt
        comments { totalCount }
        references: timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], first: 100) {
          totalCount
          nodes { ... on CrossReferencedEvent { source { ... on PullRequest { number updatedAt reviews { totalCount } } } } }
        }
      }
    }
  }
`;

// The five key components of the issue: its updatedAt, its comment count, its cross-reference count, and the updatedAt and the
// review count of each pull request that cross-references it, and its role facts.
async function observe(number) {
  const [owner, name] = repository.split('/');
  const { issue } = (await graphql(keyQuery, { owner, name, number })).repository;
  const pulls = issue.references.nodes.flatMap(({ source }) => source?.number ? [source] : []);
  return {
    key: {
      updatedAt: issue.updatedAt, comments: issue.comments.totalCount, references: issue.references.totalCount,
      pullUpdatedAt: pulls.map((pull) => `#${pull.number} ${pull.updatedAt}`).join(', '),
      pullReviews: pulls.map((pull) => `#${pull.number} ${pull.reviews.totalCount}`).join(', '),
    },
    facts: JSON.stringify(await readRoleFacts(connection, repository, number)),
  };
}

// The smallest set of components that changed for each action that changed the facts, or null when no set does.
function smallestKey(rows) {
  const subsets = [];
  for (let mask = 1; mask < 1 << components.length; mask += 1) subsets.push(components.filter((_, index) => mask & (1 << index)));
  subsets.sort((a, b) => a.length - b.length);
  return subsets.find((subset) => rows.every((row) => !row.facts || subset.some((component) => row[component]))) ?? null;
}

test('the change keys of an issue and its pull requests', { skip: !repository || !token ? 'set YADA_GITHUB_LIVE_REPOSITORY and GH_TOKEN' : false, timeout: 420_000 }, async () => {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15);
  const base = `contract/change-keys-${stamp}-base`;
  const head = `contract/change-keys-${stamp}`;
  const path = `contract/change-keys-${stamp}.txt`;
  const main = await rest('GET', `/repos/${repository}`);
  const mainHead = (await rest('GET', `/repos/${repository}/git/ref/heads/${main.default_branch}`)).object.sha;
  const state = { branches: [] };
  const rows = [];
  try {
    const issue = await rest('POST', `/repos/${repository}/issues`, { title: `Scratch issue of the change-key check ${stamp}`, body: 'Scratch issue. The change-key check closes it.' });
    state.issue = issue.number;
    for (const branch of [base, head]) {
      await rest('POST', `/repos/${repository}/git/refs`, { ref: `refs/heads/${branch}`, sha: mainHead });
      state.branches.push(branch);
    }
    const file = await rest('PUT', `/repos/${repository}/contents/${path}`, { message: 'chore: add the scratch file', content: Buffer.from('1\n').toString('base64'), branch: head });

    const actions = [
      ['A comment on the issue', async () => { state.comment = (await rest('POST', `/repos/${repository}/issues/${state.issue}/comments`, { body: 'First comment.' })).id; }],
      ['An edit of that comment', () => rest('PATCH', `/repos/${repository}/issues/comments/${state.comment}`, { body: 'First comment, edited.' })],
      ['A second comment on the issue', async () => { state.second = (await rest('POST', `/repos/${repository}/issues/${state.issue}/comments`, { body: 'Second comment.' })).id; }],
      ['A delete of the second comment', () => rest('DELETE', `/repos/${repository}/issues/comments/${state.second}`)],
      ['An edit of the issue title', () => rest('PATCH', `/repos/${repository}/issues/${state.issue}`, { title: `Scratch issue of the change-key check ${stamp}, renamed` })],
      ['An edit of the issue body', () => rest('PATCH', `/repos/${repository}/issues/${state.issue}`, { body: 'Scratch issue, edited. The change-key check closes it.' })],
      ['A label on the issue', () => rest('POST', `/repos/${repository}/issues/${state.issue}/labels`, { labels: ['question'] })],
      ['A draft pull request that names the issue', async () => {
        const pull = await rest('POST', `/repos/${repository}/pulls`, { title: `Scratch pull request ${stamp}`, head, base, draft: true, body: `Part of #${state.issue}` });
        state.pull = pull.number;
        state.pullId = pull.node_id;
      }],
      ['An edit of the pull request body', () => rest('PATCH', `/repos/${repository}/pulls/${state.pull}`, { body: `Part of #${state.issue}\n\nEdited.` })],
      ['An edit of the pull request title', () => rest('PATCH', `/repos/${repository}/pulls/${state.pull}`, { title: `Scratch pull request ${stamp}, renamed` })],
      ['A label on the pull request', () => rest('POST', `/repos/${repository}/issues/${state.pull}/labels`, { labels: ['documentation'] })],
      ['A comment on the pull request', async () => { state.pullComment = (await rest('POST', `/repos/${repository}/issues/${state.pull}/comments`, { body: 'Pull request comment.' })).id; }],
      ['An edit of that pull request comment', () => rest('PATCH', `/repos/${repository}/issues/comments/${state.pullComment}`, { body: 'Pull request comment, edited.' })],
      ['A review of the pull request', async () => { state.review = (await rest('POST', `/repos/${repository}/pulls/${state.pull}/reviews`, { event: 'COMMENT', body: 'Review comment.' })).id; }],
      ['An edit of that review body', () => rest('PUT', `/repos/${repository}/pulls/${state.pull}/reviews/${state.review}`, { body: 'Review comment, edited.' })],
      ['A new commit on the head branch', () => rest('PUT', `/repos/${repository}/contents/${path}`, {
        message: 'chore: change the scratch file', content: Buffer.from('2\n').toString('base64'), sha: file.content.sha, branch: head,
      })],
      ['The pull request marked ready', () => graphql('mutation Ready($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }', { id: state.pullId })],
      ['The merge of the pull request', () => rest('PUT', `/repos/${repository}/pulls/${state.pull}/merge`, { merge_method: 'merge' })],
      ['The close of the issue', () => rest('PATCH', `/repos/${repository}/issues/${state.issue}`, { state: 'closed', state_reason: 'not_planned' })],
    ];

    await sleep(settle);
    let before = await observe(state.issue);
    for (const [action, apply] of actions) {
      await apply();
      await sleep(settle);
      const after = await observe(state.issue);
      rows.push({
        action, facts: before.facts !== after.facts,
        ...Object.fromEntries(components.map((component) => [component, before.key[component] !== after.key[component]])),
      });
      before = after;
    }
  } finally {
    if (state.pull) await rest('PATCH', `/repos/${repository}/pulls/${state.pull}`, { state: 'closed' }).catch(() => {});
    if (state.issue) await rest('PATCH', `/repos/${repository}/issues/${state.issue}`, { state: 'closed', state_reason: 'not_planned' }).catch(() => {});
    for (const branch of state.branches) await rest('DELETE', `/repos/${repository}/git/refs/heads/${branch}`).catch(() => {});
  }

  const mark = (value) => value ? 'yes' : 'no';
  const table = [
    '| Action | Role facts | `Issue.updatedAt` | Comment count | Cross-reference count | `PullRequest.updatedAt` | Review count |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => `| ${row.action} | ${mark(row.facts)} | ${components.map((component) => mark(row[component])).join(' | ')} |`),
  ];
  console.log(`Observed on ${new Date().toISOString().slice(0, 10)} in ${repository}, issue #${state.issue}, pull request #${state.pull}:\n${table.join('\n')}`);
  console.log(`Smallest allowed key: ${smallestKey(rows)?.join(', ') ?? 'none'}`);
  assert.deepEqual(smallestKey(rows), allowedKey);
});
