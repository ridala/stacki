// Goal: a one-shot draft recovery ("Keep my changes") is consumed once per restart so editing again,
// navigating away to another file or workspace, and returning can never replay stale recovered text.
// Method: drive the real DocumentHost, SharedDocument, Yjs, and IndexeddbPersistence over an in-memory
// IndexedDB and sync server (draftRecoveryHarness.ts), reproducing replaced-draft recovery and file switches.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DocumentHost } from '../src/features/collaboration/useDocument';
import { currentDocument, installBrowserEnvironment, subscribeHostAndServer, waitForState } from './draftRecoveryHarness';

const INDEX_FILE = 'src/pages/index.astro';
const ABOUT_FILE = 'src/pages/about.astro';
const WORKSPACE = 'site-alpha';

test('choosing Keep my changes, editing again, switching files, and returning keeps the newer edit', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server);
  try {
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-1', '<main><h1>Original</h1></main>');
    environment.server.setRoom(ABOUT_FILE, WORKSPACE, 'about-1', '<main><h1>About</h1></main>');

    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'initial save');

    // Make an offline edit that only IndexedDB holds, then replace the server draft with a new epoch.
    environment.server.dropUpdates = true;
    const keptDraft = '<main><h1>Kept draft</h1></main>';
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource(keptDraft);
    assert.equal(currentDocument(host, INDEX_FILE, WORKSPACE).text.toString(), keptDraft);

    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-2', '<main><h1>Server replacement</h1></main>');
    environment.server.dropUpdates = false;

    // Reopen the page to hit the epoch mismatch and choose "Keep my changes".
    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined, subscribe, 'draft replaced prompt');
    const replaced = currentDocument(host, INDEX_FILE, WORKSPACE);
    assert.equal(replaced.replacement?.localSource, keptDraft);

    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== replaced && active.status === 'Saved' && active.text.toString() === keptDraft;
      },
      subscribe,
      'kept draft restored and saved',
    );
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);

    // Edit the restored page again and wait for the newer version to save.
    const newerDraft = '<main><h1>Newer edit after recovery</h1></main>';
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource(newerDraft);
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active.status === 'Saved' && environment.server.sourceOf(INDEX_FILE, WORKSPACE) === newerDraft;
      },
      subscribe,
      'newer edit saved',
    );

    // Switch to another file and verify the old recovery does not follow there either.
    host.open(ABOUT_FILE, WORKSPACE);
    await waitForState(() => host.current(ABOUT_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'about page saved');
    assert.equal(currentDocument(host, ABOUT_FILE, WORKSPACE).text.toString(), '<main><h1>About</h1></main>');

    // Switch back to the original file: it must load the newer edit, never replaying the stale kept draft.
    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'returned index saved');
    assert.equal(currentDocument(host, INDEX_FILE, WORKSPACE).text.toString(), newerDraft);
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), newerDraft);
  } finally {
    host.close();
    environment.restore();
  }
});

test('a second replaced-draft conflict still restores once and is not replayed across workspace switches', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server);
  try {
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-1', '<main><h1>V1</h1></main>');
    environment.server.setRoom(INDEX_FILE, 'site-beta', 'beta-1', '<main><h1>Beta</h1></main>');

    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'v1 saved');

    // First conflict -> Keep my changes.
    environment.server.dropUpdates = true;
    const firstKept = '<main><h1>First kept</h1></main>';
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource(firstKept);
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-2', '<main><h1>Server V2</h1></main>');
    environment.server.dropUpdates = false;
    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined, subscribe, 'first replacement');
    const firstReplaced = currentDocument(host, INDEX_FILE, WORKSPACE);
    firstReplaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== firstReplaced && active.status === 'Saved' && active.text.toString() === firstKept;
      },
      subscribe,
      'first kept saved',
    );

    // Second conflict on the same file -> Keep my changes again.
    environment.server.dropUpdates = true;
    const secondKept = '<main><h1>Second kept</h1></main>';
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource(secondKept);
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', '<main><h1>Server V3</h1></main>');
    environment.server.dropUpdates = false;
    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined, subscribe, 'second replacement');
    const secondReplaced = currentDocument(host, INDEX_FILE, WORKSPACE);
    secondReplaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== secondReplaced && active.status === 'Saved' && active.text.toString() === secondKept;
      },
      subscribe,
      'second kept saved',
    );

    // Edit further, switch workspaces, and return: neither kept draft may replay.
    const latestEdit = '<main><h1>Final edit</h1></main>';
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource(latestEdit);
    await waitForState(
      () => environment.server.sourceOf(INDEX_FILE, WORKSPACE) === latestEdit && host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved',
      subscribe,
      'latest edit saved',
    );

    host.open(INDEX_FILE, 'site-beta');
    await waitForState(() => host.current(INDEX_FILE, 'site-beta')?.status === 'Saved', subscribe, 'beta saved');
    assert.equal(currentDocument(host, INDEX_FILE, 'site-beta').text.toString(), '<main><h1>Beta</h1></main>');

    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'alpha returned saved');
    assert.equal(currentDocument(host, INDEX_FILE, WORKSPACE).text.toString(), latestEdit);
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), latestEdit);
  } finally {
    host.close();
    environment.restore();
  }
});

test('a closed document cannot trigger a stale restart callback after switching files', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server);
  try {
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-1', '<main><h1>Original</h1></main>');
    environment.server.setRoom(ABOUT_FILE, WORKSPACE, 'about-1', '<main><h1>About</h1></main>');

    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'index saved');

    environment.server.dropUpdates = true;
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource('<main><h1>Unsaved</h1></main>');
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-2', '<main><h1>Server</h1></main>');
    environment.server.dropUpdates = false;

    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined, subscribe, 'index replacement prompt');
    const replaced = currentDocument(host, INDEX_FILE, WORKSPACE);

    // Start recovery on index, then immediately navigate to about before startOver settles.
    replaced.resolveReplacedDraft('keep');
    host.open(ABOUT_FILE, WORKSPACE);
    await waitForState(() => host.current(ABOUT_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'about saved');
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(host.current(INDEX_FILE, WORKSPACE), undefined);
    assert.equal(currentDocument(host, ABOUT_FILE, WORKSPACE).text.toString(), '<main><h1>About</h1></main>');
    assert.equal(environment.server.sourceOf(ABOUT_FILE, WORKSPACE), '<main><h1>About</h1></main>');
  } finally {
    host.close();
    environment.restore();
  }
});
