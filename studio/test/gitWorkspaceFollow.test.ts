// Goal: Studio takes GitHub's new commits in by itself whenever they leave the draft's own changes alone, and leaves
// everything untouched when they do not. Nothing a person wrote is ever discarded.
// Method: a real local origin stands in for GitHub (gitWorkspaceFixture.ts). Its draft changed two pages; each test
// pushes something to the origin, follows it, and reads the files on disk, the manifest and the GitHub baseline. The
// planner is pure and is also fed hand-made trees, including the boundary where both sides wrote the same content.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createGitWorkspaceFixture } from './gitWorkspaceFixture';
import { createRooms } from '../src/features/collaboration/rooms';
import {
  applyGitWorkspaceChange,
  followGitHub,
  gitHubAhead,
  lockedGitWorkspace,
  planFollow,
  pullGitWorkspace,
  type FollowEntry,
} from '../src/features/history/gitWorkspaceActions';
import { switchGitWorkspace } from '../src/features/history/gitWorkspaceSwitch';
import { readGitWorkspace } from '../src/features/history/gitWorkspaceStorage';
import { gitWorkspaceBranch } from '../src/features/history/gitWorkspaceContract';

async function fixture(context: TestContext) {
  const setup = await createGitWorkspaceFixture();
  const rooms = createRooms(setup.root);
  context.after(async () => {
    await rooms.resetWorkspace();
    rooms.sockets.close();
    await rm(setup.parent, { recursive: true, force: true });
  });
  const push = async (file: string, content: string) => {
    await writeFile(path.join(setup.remote, file), content);
    await setup.git('add', '.');
    await setup.git('commit', '--quiet', '-m', 'Remote ' + file);
    return setup.git('rev-parse', 'HEAD');
  };
  const page = (file: string) => readFile(path.join(setup.root, file), 'utf8');
  return { ...setup, rooms, push, page, follow: () => followGitHub(setup.root, setup.workspace, rooms) };
}

test('nothing new on GitHub leaves the workspace as it is', async (context) => {
  const setup = await fixture(context);
  const before = await readGitWorkspace(setup.root);
  assert.deepEqual(await setup.follow(), { kind: 'current' });
  assert.deepEqual(await readGitWorkspace(setup.root), before);
  assert.equal(await gitHubAhead(setup.workspace), undefined);
});

test('a new file on GitHub is taken in and every draft change stays', async (context) => {
  const setup = await fixture(context);
  const remote = await setup.push('src/pages/contact.astro', '<h1>Contact</h1>');
  assert.equal(await gitHubAhead(setup.workspace), remote);
  assert.deepEqual(await setup.follow(), { kind: 'pulled', sha: remote });
  assert.equal(await setup.page('src/pages/contact.astro'), '<h1>Contact</h1>');
  assert.equal(await setup.page('src/pages/index.astro'), '<h1>Changed</h1>');
  assert.equal(await setup.page('src/pages/about.astro'), '<h1>Draft</h1>');
  const manifest = await readGitWorkspace(setup.root);
  assert.ok(manifest);
  assert.equal(gitWorkspaceBranch(manifest).head, remote);
  assert.equal(manifest.remote.find((entry) => entry.name === 'main')?.head, remote);
  assert.deepEqual(JSON.parse(await readFile(path.join(setup.root, '.stacki/studio/state/github-base.json'), 'utf8')), { sha: remote });
  assert.equal(await gitHubAhead(setup.workspace), undefined, 'level with GitHub afterwards');
  assert.deepEqual(await setup.follow(), { kind: 'current' }, 'a second follow has nothing to do');
});

test('a GitHub change to a page the draft changed differently is refused and changes nothing', async (context) => {
  const setup = await fixture(context);
  await setup.push('src/pages/about.astro', '<h1>About us</h1>');
  const before = await readGitWorkspace(setup.root);
  assert.deepEqual(await setup.follow(), { kind: 'overlap', files: ['src/pages/about.astro'] });
  assert.deepEqual(await readGitWorkspace(setup.root), before);
  assert.equal(await setup.page('src/pages/about.astro'), '<h1>Draft</h1>');
  assert.equal(await setup.page('src/pages/index.astro'), '<h1>Changed</h1>');
});

test('GitHub writing exactly what the draft wrote, as when a reviewed change is merged, is no conflict', async (context) => {
  const setup = await fixture(context);
  const remote = await setup.push('src/pages/about.astro', '<h1>Draft</h1>');
  assert.deepEqual(await setup.follow(), { kind: 'pulled', sha: remote });
  assert.equal(await setup.page('src/pages/about.astro'), '<h1>Draft</h1>');
  assert.equal(await setup.page('src/pages/index.astro'), '<h1>Changed</h1>');
});

test('a branch with its own commits takes GitHub in through the ordinary merge', async (context) => {
  const setup = await fixture(context);
  await setup.workspace.commit(await setup.workspace.load(), 'Local heading', ['src/pages/index.astro']);
  const remote = await setup.push('src/pages/contact.astro', '<h1>Contact</h1>');
  assert.deepEqual(await setup.follow(), { kind: 'pulled', sha: remote });
  assert.equal(await setup.page('src/pages/contact.astro'), '<h1>Contact</h1>');
  assert.equal(await setup.page('src/pages/index.astro'), '<h1>Changed</h1>');
  assert.equal(await setup.page('src/pages/about.astro'), '<h1>Draft</h1>');
  const manifest = await readGitWorkspace(setup.root);
  assert.ok(manifest);
  assert.notEqual(gitWorkspaceBranch(manifest).head, remote, 'the local commit is kept, merged with GitHub');
});

async function twoBranchFixture(context: TestContext) {
  const setup = await fixture(context);
  const pushOn = async (branch: string, file: string, content: string) => {
    await setup.git('checkout', '--quiet', branch);
    await writeFile(path.join(setup.remote, file), content);
    await setup.git('add', '.');
    await setup.git('commit', '--quiet', '-m', `Remote ${branch} ${file}`);
    return setup.git('rev-parse', 'HEAD');
  };
  await setup.git('checkout', '--quiet', '-b', 'feature');
  await writeFile(path.join(setup.remote, 'src/pages/feature.astro'), '<h1>Feature base</h1>');
  await setup.git('add', '.');
  await setup.git('commit', '--quiet', '-m', 'Feature base');
  const featureBase = await setup.git('rev-parse', 'HEAD');
  await setup.git('checkout', '--quiet', 'main');
  await lockedGitWorkspace(setup.root, setup.workspace, setup.rooms, async (state) =>
    applyGitWorkspaceChange(state, setup.rooms, await pullGitWorkspace(state)),
  );
  const switchTo = (branch: string) =>
    lockedGitWorkspace(setup.root, setup.workspace, setup.rooms, async (state) =>
      applyGitWorkspaceChange(state, setup.rooms, await switchGitWorkspace(state, { branch })),
    );
  return { ...setup, featureBase, pushOn, switchTo };
}

test('following the active branch keeps an inactive branch last integrated head until switched and followed', async (context) => {
  const setup = await twoBranchFixture(context);
  const mainNext = await setup.pushOn('main', 'src/pages/contact.astro', '<h1>Contact</h1>');
  const featureNext = await setup.pushOn('feature', 'src/pages/promo.astro', '<h1>Promo</h1>');

  assert.deepEqual(await setup.follow(), { kind: 'pulled', sha: mainNext });
  const afterMainFollow = await readGitWorkspace(setup.root);
  assert.ok(afterMainFollow);
  assert.equal(afterMainFollow.remote.find((branch) => branch.name === 'main')?.head, mainNext);
  assert.equal(afterMainFollow.remote.find((branch) => branch.name === 'feature')?.head, setup.featureBase);
  assert.equal(afterMainFollow.branches.find((branch) => branch.name === 'feature')?.head, setup.featureBase);
  assert.equal(await gitHubAhead(setup.workspace), undefined);

  await setup.switchTo('feature');
  assert.deepEqual(JSON.parse(await readFile(path.join(setup.root, '.stacki/studio/state/github-base.json'), 'utf8')), { sha: setup.featureBase });
  assert.equal(await gitHubAhead(setup.workspace), featureNext, 'inactive branch still reports its pending GitHub commit after switching');
  assert.deepEqual(await setup.follow(), { kind: 'pulled', sha: featureNext });
  assert.equal(await setup.page('src/pages/feature.astro'), '<h1>Feature base</h1>');
  assert.equal(await setup.page('src/pages/promo.astro'), '<h1>Promo</h1>');
  const afterFeatureFollow = await readGitWorkspace(setup.root);
  assert.ok(afterFeatureFollow);
  assert.equal(afterFeatureFollow.remote.find((branch) => branch.name === 'main')?.head, mainNext);
  assert.equal(afterFeatureFollow.remote.find((branch) => branch.name === 'feature')?.head, featureNext);
  assert.equal(await gitHubAhead(setup.workspace), undefined);
  assert.deepEqual(await setup.follow(), { kind: 'current' });
});

test('merge-following a branch with local commits keeps inactive branch remote heads while adding new remote branches', async (context) => {
  const setup = await twoBranchFixture(context);
  await setup.workspace.commit(await setup.workspace.load(), 'Local heading', ['src/pages/index.astro']);
  const mainNext = await setup.pushOn('main', 'src/pages/contact.astro', '<h1>Contact</h1>');
  const featureNext = await setup.pushOn('feature', 'src/pages/promo.astro', '<h1>Promo</h1>');
  await setup.git('checkout', '--quiet', '-b', 'release', 'main');
  await writeFile(path.join(setup.remote, 'src/pages/release.astro'), '<h1>Release</h1>');
  await setup.git('add', '.');
  await setup.git('commit', '--quiet', '-m', 'Release branch');
  const releaseBase = await setup.git('rev-parse', 'HEAD');

  assert.deepEqual(await setup.follow(), { kind: 'pulled', sha: mainNext });
  const afterMainMerge = await readGitWorkspace(setup.root);
  assert.ok(afterMainMerge);
  assert.equal(afterMainMerge.remote.find((branch) => branch.name === 'main')?.head, mainNext);
  assert.equal(afterMainMerge.remote.find((branch) => branch.name === 'feature')?.head, setup.featureBase);
  assert.equal(afterMainMerge.remote.find((branch) => branch.name === 'release')?.head, releaseBase);
  assert.equal(afterMainMerge.branches.find((branch) => branch.name === 'release')?.head, releaseBase);

  await setup.switchTo('feature');
  assert.equal(await gitHubAhead(setup.workspace), featureNext);
  assert.deepEqual(await setup.follow(), { kind: 'pulled', sha: featureNext });
  assert.equal(await setup.page('src/pages/promo.astro'), '<h1>Promo</h1>');
  assert.equal(await gitHubAhead(setup.workspace), undefined);
});

test('a conflicted pull review preserves inactive branches last integrated remote heads', async (context) => {
  const setup = await twoBranchFixture(context);
  await setup.workspace.commit(await setup.workspace.load(), 'Local index', ['src/pages/index.astro']);
  const mainConflict = await setup.pushOn('main', 'src/pages/index.astro', '<h1>Remote index</h1>');
  const featureNext = await setup.pushOn('feature', 'src/pages/promo.astro', '<h1>Promo</h1>');

  const pulled = await pullGitWorkspace(await setup.workspace.load());
  assert.equal(pulled.result.ok, false);
  if (!('review' in pulled)) {
    assert.fail('Expected pull conflict review');
  }
  assert.equal(pulled.review.target, mainConflict);
  assert.equal(pulled.review.remote.find((branch) => branch.name === 'main')?.head, mainConflict);
  assert.equal(pulled.review.remote.find((branch) => branch.name === 'feature')?.head, setup.featureBase);
  assert.notEqual(pulled.review.remote.find((branch) => branch.name === 'feature')?.head, featureNext);
});

const entry = (sha: string): FollowEntry => ({ mode: '100644', sha: sha.repeat(40) });

test('the plan lays only the draft own files over GitHub, deletions included', () => {
  const plan = planFollow({
    draftChanged: ['src/a.astro', 'src/gone.astro'],
    incoming: new Set(['src/other.astro']),
    draft: new Map([['src/a.astro', entry('a')]]),
    target: new Map([['src/other.astro', entry('b')]]),
  });
  assert.deepEqual(plan, {
    kind: 'overlay',
    index: `100644 ${'a'.repeat(40)}\tsrc/a.astro\0` + `0 ${'0'.repeat(40)}\tsrc/gone.astro\0`,
  });
});

test('the plan refuses each file both sides changed differently, sorted, and ignores identical results', () => {
  const plan = planFollow({
    draftChanged: ['src/z.astro', 'src/same.astro', 'src/a.astro', 'src/both-deleted.astro', 'src/one-deleted.astro'],
    incoming: new Set(['src/z.astro', 'src/same.astro', 'src/a.astro', 'src/both-deleted.astro', 'src/one-deleted.astro']),
    draft: new Map([
      ['src/z.astro', entry('1')],
      ['src/same.astro', entry('2')],
      ['src/a.astro', entry('3')],
    ]),
    target: new Map([
      ['src/z.astro', entry('4')],
      ['src/same.astro', entry('2')],
      ['src/a.astro', { mode: '100755', sha: '3'.repeat(40) }],
      ['src/one-deleted.astro', entry('5')],
    ]),
  });
  assert.deepEqual(plan, { kind: 'overlap', files: ['src/a.astro', 'src/one-deleted.astro', 'src/z.astro'] });
});

test('a draft without changes follows GitHub with an empty overlay', () => {
  assert.deepEqual(planFollow({ draftChanged: [], incoming: new Set(['src/x.astro']), draft: new Map(), target: new Map() }), { kind: 'overlay', index: '' });
});

test('a changed file listed twice is a programmer error', () => {
  assert.throws(
    () => planFollow({ draftChanged: ['src/a.astro', 'src/a.astro'], incoming: new Set(), draft: new Map(), target: new Map() }),
    /Each changed file is listed once/,
  );
});
