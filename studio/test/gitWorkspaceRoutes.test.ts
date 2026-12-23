// Goal: verify the shipped HTTP workflows, not just the underlying Git helpers.
// Method: use real local commits, durable drafts and rooms, and replay stale requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { createGitWorkspaceFixture } from './gitWorkspaceFixture';
import { startGitWorkspaceHTTP } from './gitWorkspaceHTTP';
import { record } from '../src/shared/validation';
import { gitWorkspaceRun } from '../src/features/history/gitWorkspaceObjects';
import { gitWorkspaceBranch } from '../src/features/history/gitWorkspaceContract';
import { followGitHub, gitHubAhead } from '../src/features/history/gitWorkspaceActions';
import { readGitWorkspace } from '../src/features/history/gitWorkspaceStorage';
import { readWorkspaceId } from '../src/features/project/projectIdentity';

async function assertPullReviewChanged(response: Response) {
  assert.equal(response.status, 409);
  const body = record(await response.json());
  assert.equal(record(body['messageRef'])['key'], 'git.studio.pullReviewChanged');
}

async function command(origin: string, name: string, data: unknown, workspace = '') {
  return fetch(origin + '/studio/api/git/' + name, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-workspace': workspace },
    body: JSON.stringify(data),
  });
}
test('shared branch changes retire old rooms and reject stale browser mutations', async () => {
  const setup = await createGitWorkspaceFixture();
  const server = await startGitWorkspaceHTTP(setup.root, setup.connection);
  try {
    const original = await server.rooms.get('src/pages/index.astro');
    const epoch = original.document.getMap('metadata').get('epoch');
    const created = await command(server.origin, 'checkout', { branch: 'feature', create: true });
    assert.equal(created.status, 200, await created.text());
    const identity = created.headers.get('x-studio-workspace') ?? '';
    assert.match(identity, /^git-/);
    const fresh = await server.rooms.get('src/pages/index.astro');
    assert.notEqual(fresh.document.getMap('metadata').get('epoch'), epoch);
    const stale = await command(server.origin, 'commit', { message: 'Stale browser' });
    assert.equal(stale.status, 409);
    const committed = await command(server.origin, 'commit', { message: 'Shared heading' }, identity);
    assert.equal(committed.status, 200, await committed.text());
    const main = await command(server.origin, 'checkout', { branch: 'main' }, identity);
    assert.equal(main.status, 200, await main.text());
    assert.equal(await readFile(path.join(setup.root, 'src/pages/index.astro'), 'utf8'), '<h1>Original</h1>');
  } finally {
    await server.stop();
    await rm(setup.parent, { recursive: true, force: true });
  }
});
test('a pull conflict resolves the witnessed remote commit rather than the local branch', async () => {
  const setup = await createGitWorkspaceFixture();
  const server = await startGitWorkspaceHTTP(setup.root, setup.connection);
  try {
    assert.equal((await command(server.origin, 'commit', { message: 'Local changes' })).status, 200);
    await writeFile(path.join(setup.remote, 'src/pages/index.astro'), '<h1>Remote</h1>');
    await setup.git('add', '.');
    await setup.git('commit', '--quiet', '-m', 'Remote');
    const pull = await command(server.origin, 'pull', { branch: 'main' });
    assert.equal(pull.status, 200);
    const conflict = record(await pull.json());
    assert.equal(conflict['conflicted'], true);
    assert.equal(conflict['branch'], 'refs/remotes/origin/main');
    const resolved = await command(server.origin, 'resolveMerge', {
      branch: conflict['branch'],
      choices: { 'src/pages/index.astro': 'theirs' },
    });
    assert.equal(resolved.status, 200, await resolved.text());
    assert.equal(await readFile(path.join(setup.root, 'src/pages/index.astro'), 'utf8'), '<h1>Remote</h1>');
    const state = await setup.workspace.load();
    const parents = await gitWorkspaceRun(state.git)(['show', '--no-patch', '--format=%P', gitWorkspaceBranch(state.manifest).head]);
    assert.equal(parents.split(' ').length, 2);
  } finally {
    await server.stop();
    await rm(setup.parent, { recursive: true, force: true });
  }
});

test('background Git reads queue with commit requests instead of rejecting them', async () => {
  const setup = await createGitWorkspaceFixture();
  const server = await startGitWorkspaceHTTP(setup.root, setup.connection);
  try {
    const responses = await Promise.all([
      command(server.origin, 'info', {}),
      command(server.origin, 'incoming', {}),
      command(server.origin, 'commit', { message: 'Concurrent commit' }),
    ]);
    for (const response of responses) {
      assert.equal(response.status, 200, await response.text());
    }
    assert.equal((await setup.workspace.info(await setup.workspace.load())).dirty, false);
  } finally {
    await server.stop();
    await rm(setup.parent, { recursive: true, force: true });
  }
});

test('resolving a pull conflict updates only the active branch remote head and keeps other branches current', async () => {
  const setup = await createGitWorkspaceFixture();
  await setup.git('checkout', '--quiet', '-b', 'feature');
  await writeFile(path.join(setup.remote, 'src/pages/feature.astro'), '<h1>Feature base</h1>');
  await setup.git('add', '.');
  await setup.git('commit', '--quiet', '-m', 'Feature base');
  const featureBase = await setup.git('rev-parse', 'HEAD');
  await setup.git('checkout', '--quiet', 'main');
  const server = await startGitWorkspaceHTTP(setup.root, setup.connection);
  try {
    const discovered = await command(server.origin, 'pull', { branch: 'main' });
    assert.equal(discovered.status, 200, await discovered.text());
    let workspace = discovered.headers.get('x-studio-workspace') ?? '';
    assert.match(workspace, /^git-/);

    const committed = await command(server.origin, 'commit', { message: 'Local changes' }, workspace);
    assert.equal(committed.status, 200, await committed.text());

    await writeFile(path.join(setup.remote, 'src/pages/index.astro'), '<h1>Remote main</h1>');
    await setup.git('add', '.');
    await setup.git('commit', '--quiet', '-m', 'Remote main conflict');
    const mainConflict = await setup.git('rev-parse', 'HEAD');

    const pull = await command(server.origin, 'pull', { branch: 'main' }, workspace);
    assert.equal(pull.status, 200);
    const conflict = record(await pull.json());
    assert.equal(conflict['conflicted'], true);
    assert.equal(conflict['branch'], 'refs/remotes/origin/main');

    const toFeature = await command(server.origin, 'checkout', { branch: 'feature' }, workspace);
    assert.equal(toFeature.status, 200, await toFeature.text());
    workspace = toFeature.headers.get('x-studio-workspace') ?? '';

    await assertPullReviewChanged(
      await command(server.origin, 'resolveMerge', { branch: conflict['branch'], choices: { 'src/pages/index.astro': 'theirs' } }, workspace),
    );

    await setup.git('checkout', '--quiet', 'feature');
    await writeFile(path.join(setup.remote, 'src/pages/promo.astro'), '<h1>Promo</h1>');
    await setup.git('add', '.');
    await setup.git('commit', '--quiet', '-m', 'Remote feature promo');
    const featureNext = await setup.git('rev-parse', 'HEAD');
    await setup.git('checkout', '--quiet', 'main');

    assert.deepEqual(await followGitHub(setup.root, server.workspace, server.rooms), { kind: 'pulled', sha: featureNext });
    workspace = (await readWorkspaceId(setup.root)) ?? '';
    assert.equal(await gitHubAhead(server.workspace), undefined);

    const backToMain = await command(server.origin, 'checkout', { branch: 'main' }, workspace);
    assert.equal(backToMain.status, 200, await backToMain.text());
    workspace = backToMain.headers.get('x-studio-workspace') ?? '';

    const resolved = await command(server.origin, 'resolveMerge', { branch: conflict['branch'], choices: { 'src/pages/index.astro': 'theirs' } }, workspace);
    assert.equal(resolved.status, 200, await resolved.text());
    workspace = resolved.headers.get('x-studio-workspace') ?? '';
    assert.equal(await readFile(path.join(setup.root, 'src/pages/index.astro'), 'utf8'), '<h1>Remote main</h1>');

    const manifest = await readGitWorkspace(setup.root);
    assert.ok(manifest);
    assert.equal(manifest.remote.find((entry) => entry.name === 'main')?.head, mainConflict);
    assert.equal(manifest.remote.find((entry) => entry.name === 'feature')?.head, featureNext);
    assert.equal(manifest.branches.find((entry) => entry.name === 'feature')?.head, featureNext);
    assert.notEqual(manifest.remote.find((entry) => entry.name === 'feature')?.head, featureBase);
    assert.deepEqual(JSON.parse(await readFile(path.join(setup.root, '.stacki/studio/state/github-base.json'), 'utf8')), { sha: mainConflict });

    await assertPullReviewChanged(
      await command(server.origin, 'resolveMerge', { branch: conflict['branch'], choices: { 'src/pages/index.astro': 'theirs' } }, workspace),
    );

    const backToFeature = await command(server.origin, 'checkout', { branch: 'feature' }, workspace);
    assert.equal(backToFeature.status, 200, await backToFeature.text());
    assert.equal(await readFile(path.join(setup.root, 'src/pages/promo.astro'), 'utf8'), '<h1>Promo</h1>');
    assert.deepEqual(JSON.parse(await readFile(path.join(setup.root, '.stacki/studio/state/github-base.json'), 'utf8')), { sha: featureNext });
    assert.equal(await gitHubAhead(server.workspace), undefined);
    assert.deepEqual(await followGitHub(setup.root, server.workspace, server.rooms), { kind: 'current' });
  } finally {
    await server.stop();
    await rm(setup.parent, { recursive: true, force: true });
  }
});

test('stale or mismatched pull reviews are rejected across branch switches and local advances', async () => {
  const setup = await createGitWorkspaceFixture();
  const server = await startGitWorkspaceHTTP(setup.root, setup.connection);
  try {
    assert.equal((await command(server.origin, 'commit', { message: 'Local changes' })).status, 200);
    await assertPullReviewChanged(
      await command(server.origin, 'resolveMerge', { branch: 'refs/remotes/origin/main', choices: { 'src/pages/index.astro': 'theirs' } }),
    );

    await writeFile(path.join(setup.remote, 'src/pages/index.astro'), '<h1>Remote main</h1>');
    await setup.git('add', '.');
    await setup.git('commit', '--quiet', '-m', 'Remote main conflict');

    const pull = await command(server.origin, 'pull', { branch: 'main' });
    assert.equal(pull.status, 200);
    const conflict = record(await pull.json());
    assert.equal(conflict['conflicted'], true);
    assert.equal(conflict['branch'], 'refs/remotes/origin/main');

    // A branch created from the conflicted commit shares its head SHA but must still reject the review for main.
    const created = await command(server.origin, 'checkout', { branch: 'same-head', create: true });
    assert.equal(created.status, 200, await created.text());
    let workspace = created.headers.get('x-studio-workspace') ?? '';
    await assertPullReviewChanged(
      await command(server.origin, 'resolveMerge', { branch: conflict['branch'], choices: { 'src/pages/index.astro': 'theirs' } }, workspace),
    );

    const backToMain = await command(server.origin, 'checkout', { branch: 'main' }, workspace);
    assert.equal(backToMain.status, 200, await backToMain.text());
    workspace = backToMain.headers.get('x-studio-workspace') ?? '';

    await writeFile(path.join(setup.root, 'src/pages/note.astro'), '<h1>Note</h1>');
    const advanced = await command(server.origin, 'commit', { message: 'Local advance' }, workspace);
    assert.equal(advanced.status, 200, await advanced.text());
    await assertPullReviewChanged(
      await command(server.origin, 'resolveMerge', { branch: conflict['branch'], choices: { 'src/pages/index.astro': 'theirs' } }, workspace),
    );
  } finally {
    await server.stop();
    await rm(setup.parent, { recursive: true, force: true });
  }
});
