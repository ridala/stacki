// Goal: choosing "Keep my changes" on a replaced draft persists a separate, scoped durable backup before
// deleting the page's IndexedDB database, retains it through interruptions and failures, recovers it after
// restart, retires it only once normal persistence commits the updated content, and never overwrites newer
// edits or crosses file, workspace, or origin boundaries.
// Method: test the pure boundary parser, decision table, and state-vector coverage helper directly, then
// drive real DocumentHost, SharedDocument, Yjs, IndexeddbPersistence, and draftRecoveryStorage with fault
// injection in FakeIndexedDB and FakeSyncServer (draftRecoveryHarness.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import { sourceDigest } from '../src/features/collaboration/draftReplacement';
import {
  DRAFT_RECOVERY_DATABASE,
  DRAFT_RECOVERY_STORE,
  RESTORED_BACKUP_CUSTOM_KEY,
  decideBackupRecovery,
  parseDraftRecoveryBackup,
  persistedUpdatesCover,
  type DraftRecoveryBackup,
} from '../src/features/collaboration/draftRecoveryStorage';
import { DocumentHost } from '../src/features/collaboration/useDocument';
import { setEditorRole } from '../src/features/roles/roleStore';
import { documentStorageName } from '../src/shared/workspaceIdentity';
import { currentDocument, installBrowserEnvironment, subscribeHostAndServer, waitForState, type BrowserEnvironment } from './draftRecoveryHarness';

const INDEX_FILE = 'src/pages/index.astro';
const ABOUT_FILE = 'src/pages/about.astro';
const WORKSPACE = 'site-alpha';
const OTHER_WORKSPACE = 'site-beta';

function backupFixture(overrides: { readonly source?: string; readonly workspaceId?: string | undefined } = {}): DraftRecoveryBackup {
  return {
    version: 1,
    id: 'backup-1',
    storageName: documentStorageName('http://localhost:4321', INDEX_FILE, WORKSPACE),
    file: INDEX_FILE,
    workspaceId: 'workspaceId' in overrides ? overrides.workspaceId : WORKSPACE,
    source: overrides.source ?? '<main><h1>Kept draft</h1></main>',
    replacedEpoch: 'epoch-1',
    serverSourceDigest: sourceDigest('<main><h1>Server copy</h1></main>'),
  };
}

/** Sets up a real replaced-draft conflict on `file` and returns the live document waiting for a choice. */
async function triggerReplacedDraft(
  environment: BrowserEnvironment,
  host: DocumentHost,
  options: { readonly file: string; readonly workspaceId: string | undefined; readonly keptDraft: string; readonly serverDraft: string },
) {
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  environment.server.setRoom(options.file, options.workspaceId, 'epoch-1', '<main><h1>Original</h1></main>');
  host.open(options.file, options.workspaceId);
  await waitForState(() => host.current(options.file, options.workspaceId)?.status === 'Saved', subscribe, 'initial save');

  environment.server.dropUpdates = true;
  currentDocument(host, options.file, options.workspaceId).replaceSource(options.keptDraft);
  environment.server.setRoom(options.file, options.workspaceId, 'epoch-2', options.serverDraft);
  environment.server.dropUpdates = false;

  host.open(options.file, options.workspaceId);
  await waitForState(() => host.current(options.file, options.workspaceId)?.replacement !== undefined, subscribe, 'replacement prompt');
  return currentDocument(host, options.file, options.workspaceId);
}

test('parseDraftRecoveryBackup accepts valid backups of any user content size and rejects malformed shapes', () => {
  const largeSource = 'x'.repeat(2_000_000);
  const valid = backupFixture({ source: largeSource, workspaceId: undefined });
  assert.deepEqual(parseDraftRecoveryBackup(valid), valid);

  const scoped = backupFixture({ workspaceId: WORKSPACE });
  assert.deepEqual(parseDraftRecoveryBackup(scoped), scoped);

  for (const malformed of [
    undefined,
    null,
    'text',
    [],
    { ...valid, version: 2 },
    { ...valid, id: '' },
    { ...valid, id: 'a'.repeat(101) },
    { ...valid, storageName: '' },
    { ...valid, storageName: 'a'.repeat(1001) },
    { ...valid, file: '' },
    { ...valid, file: 'a'.repeat(501) },
    { ...valid, workspaceId: '../escape' },
    { ...valid, source: 123 },
    { ...valid, replacedEpoch: '' },
    { ...valid, replacedEpoch: 'e'.repeat(101) },
    { ...valid, serverSourceDigest: 'not-a-digest' },
  ]) {
    assert.equal(parseDraftRecoveryBackup(malformed), undefined);
  }
});

test('decideBackupRecovery covers scope isolation, restoration, failure recovery, and newer-edit protection', () => {
  const backup = backupFixture();
  const base = {
    storageName: backup.storageName,
    file: backup.file,
    workspaceId: backup.workspaceId,
    backup,
    localEpoch: '',
    localSource: '',
    restoredBackupId: undefined,
  };

  assert.deepEqual(decideBackupRecovery({ ...base, backup: undefined }), { kind: 'none' });
  assert.deepEqual(decideBackupRecovery({ ...base, file: ABOUT_FILE }), { kind: 'none' });
  assert.deepEqual(decideBackupRecovery({ ...base, workspaceId: OTHER_WORKSPACE }), { kind: 'none' });
  assert.deepEqual(decideBackupRecovery({ ...base, storageName: documentStorageName('https://other.example', INDEX_FILE, WORKSPACE) }), { kind: 'none' });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: 'epoch-2', localSource: '<main><h1>Newer</h1></main>', restoredBackupId: backup.id }), {
    kind: 'retire',
    backupId: backup.id,
  });
  assert.deepEqual(decideBackupRecovery(base), { kind: 'restore', backup });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: backup.replacedEpoch, localSource: backup.source }), { kind: 'keep-waiting' });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: 'epoch-2', localSource: backup.source }), { kind: 'retire', backupId: backup.id });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: 'epoch-2', localSource: '<main><h1>Server copy</h1></main>' }), { kind: 'restore', backup });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: 'epoch-2', localSource: '<main><h1>Newer edit</h1></main>' }), {
    kind: 'retire',
    backupId: backup.id,
  });
});

test('persistedUpdatesCover verifies Yjs state vector coverage before and after newer edits', () => {
  const document = new Y.Doc();
  const updates: Uint8Array[] = [];
  document.on('update', (update: Uint8Array) => {
    updates.push(update);
  });
  try {
    document.getText('source').insert(0, 'server');
    const beforeRestore = [...updates];
    document.getText('source').insert(6, '-kept');
    const required = Y.decodeStateVector(Y.encodeStateVector(document));
    assert.equal(persistedUpdatesCover(beforeRestore, required), false);
    assert.equal(persistedUpdatesCover(updates, required), true);
    document.getText('source').insert(11, '-newer');
    assert.equal(persistedUpdatesCover(updates, required), true);
  } finally {
    document.destroy();
  }
});

test('backup write failure aborts destructive delete, and successful backup commits before IndexedDB deletion starts', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Protected edits</h1></main>';
  const serverDraft = '<main><h1>Server replacement</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });

    // Failing the durable backup write must prevent deleting the page's IndexedDB database.
    environment.indexedDB.failStoreWrite(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, new Error('QuotaExceededError'));
    replaced.resolveReplacedDraft('keep');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(environment.indexedDB.hasDatabase(storageName), true, 'Original IndexedDB must stay intact when backup write fails');
    assert.equal(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName), undefined);
    assert.equal(replaced.draftSource(), keptDraft);

    // Clear the write fault and pause deletion: backup must already be committed when deleteDatabase starts.
    environment.indexedDB.failStoreWrite(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, undefined);
    const deleteGate = environment.indexedDB.pauseDelete(storageName);
    replaced.resolveReplacedDraft('keep');
    await deleteGate.started;

    const storedBackup = parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName));
    assert.ok(storedBackup !== undefined, 'Durable backup must exist before IndexedDB deletion runs');
    assert.equal(storedBackup.source, keptDraft);
    assert.equal(storedBackup.file, INDEX_FILE);
    assert.equal(storedBackup.workspaceId, WORKSPACE);
    assert.equal(storedBackup.storageName, storageName);

    deleteGate.release();
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active !== replaced &&
          active.status === 'Saved' &&
          active.text.toString() === keptDraft &&
          environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
        );
      },
      subscribe,
      'restoration saved and backup retired',
    );
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);
  } finally {
    host.close();
    environment.restore();
  }
});

test('IndexedDB deletion failure retains the durable backup and recovers cleanly on retry after restart', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Survives delete error</h1></main>';
  const serverDraft = '<main><h1>Server replacement</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });
    environment.indexedDB.failDelete(storageName, new Error('Delete blocked'));
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) !== undefined,
      subscribeHostAndServer(host, environment.server, environment.indexedDB),
      'backup persisted despite delete failure',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(environment.indexedDB.hasDatabase(storageName), true);
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

    // Restart after clearing the delete fault: the old draft is still intact and Keep my changes finishes cleanly.
    environment.indexedDB.failDelete(storageName, undefined);
    host.close();

    const restartedHost = new DocumentHost();
    const subscribe = subscribeHostAndServer(restartedHost, environment.server, environment.indexedDB);
    try {
      restartedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(() => restartedHost.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined, subscribe, 'prompt returns after restart');
      const reopened = currentDocument(restartedHost, INDEX_FILE, WORKSPACE);
      assert.equal(reopened.replacement?.localSource, keptDraft);

      reopened.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = restartedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== reopened &&
            active.status === 'Saved' &&
            active.text.toString() === keptDraft &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        subscribe,
        'retry completes and retires backup',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);
    } finally {
      restartedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

test('navigating away mid-delete recovers kept edits when returning without leaking to the other file', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Interrupted by navigation</h1></main>';
  const serverDraft = '<main><h1>Server replacement</h1></main>';
  const aboutDraft = '<main><h1>About stays intact</h1></main>';
  try {
    environment.server.setRoom(ABOUT_FILE, WORKSPACE, 'about-1', aboutDraft);
    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });

    const deleteGate = environment.indexedDB.pauseDelete(storageName);
    replaced.resolveReplacedDraft('keep');
    await deleteGate.started;

    // Navigate away while IndexedDB deletion is still pending, then let deletion finish.
    host.open(ABOUT_FILE, WORKSPACE);
    deleteGate.release();
    await waitForState(() => host.current(ABOUT_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'about saved');
    assert.equal(currentDocument(host, ABOUT_FILE, WORKSPACE).text.toString(), aboutDraft);
    assert.equal(environment.server.sourceOf(ABOUT_FILE, WORKSPACE), aboutDraft);
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

    // Return to the original file: it recovers from the durable backup and retires it once persisted.
    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active.status === 'Saved' &&
          active.text.toString() === keptDraft &&
          environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
        );
      },
      subscribe,
      'returned file recovered and backup retired',
    );
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);
  } finally {
    host.close();
    environment.restore();
  }
});

test('tab close and offline disconnect after IndexedDB deletion recover kept edits on restart', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Survives tab close and offline</h1></main>';
  const serverDraft = '<main><h1>Server replacement</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });

    // Disconnect before the replacement document can sync, then simulate tab close after IndexedDB deletion.
    environment.server.offline = true;
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== replaced && active.draftSource() === keptDraft;
      },
      subscribeHostAndServer(host, environment.server, environment.indexedDB),
      'fresh document waiting offline with durable backup',
    );
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverDraft);
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

    // Simulate closing the tab completely and reopening once back online.
    host.close();
    environment.server.offline = false;

    const reopenedHost = new DocumentHost();
    const subscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active.status === 'Saved' &&
            active.text.toString() === keptDraft &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        subscribe,
        'reopened tab recovered kept draft and retired backup',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);
    } finally {
      reopenedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

test('role refusal during restoration retains the backup until an admin reload recovers it', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Blocked by client role</h1></main>';
  const serverDraft = '<main><h1>Server copy without layout</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });

    // Switch to client role so restoreKeptDraft throws (page has no <Layout> component).
    setEditorRole('client');
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== replaced && active.status === 'Needs attention' && active.replacement?.localSource === keptDraft;
      },
      subscribeHostAndServer(host, environment.server, environment.indexedDB),
      'restoration refused under client role',
    );
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverDraft);

    // Reload as admin: the retained backup recovers cleanly and is retired.
    host.close();
    setEditorRole('admin');
    const adminHost = new DocumentHost();
    const subscribe = subscribeHostAndServer(adminHost, environment.server, environment.indexedDB);
    try {
      adminHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = adminHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active.status === 'Saved' &&
            active.text.toString() === keptDraft &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        subscribe,
        'admin reload recovered retained backup',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);
    } finally {
      adminHost.close();
    }
  } finally {
    setEditorRole('admin');
    host.close();
    environment.restore();
  }
});

test('choosing Load the latest after a retained backup clears the backup and never resurrects discarded edits', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const discardedDraft = '<main><h1>Discard this draft</h1></main>';
  const latestServer = '<main><h1>Latest server copy</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft: discardedDraft,
      serverDraft: latestServer,
    });
    setEditorRole('client');
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== replaced && active.replacement?.localSource === discardedDraft;
      },
      subscribe,
      'restoration refused under client role',
    );
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

    const refused = currentDocument(host, INDEX_FILE, WORKSPACE);
    refused.resolveReplacedDraft('latest');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active !== refused &&
          active.status === 'Saved' &&
          active.text.toString() === latestServer &&
          environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
        );
      },
      subscribe,
      'load latest cleared backup',
    );
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), latestServer);
  } finally {
    setEditorRole('admin');
    host.close();
    environment.restore();
  }
});

test('backup is retained when normal persistence does not commit the restored updates or marker', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Must persist before retirement</h1></main>';
  const serverDraft = '<main><h1>Server replacement</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });

    // Hold the server offline while the fresh document initializes IndexeddbPersistence, then drop 'updates' writes.
    environment.server.offline = true;
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== replaced && active.status === 'Reconnecting…';
      },
      subscribe,
      'fresh document synced empty IndexedDB while offline',
    );

    const fresh = currentDocument(host, INDEX_FILE, WORKSPACE);
    environment.indexedDB.dropStoreWrites(storageName, 'updates', true);
    environment.server.offline = false;
    fresh.retrySave();
    await waitForState(() => fresh.status === 'Saved' && fresh.text.toString() === keptDraft, subscribe, 'restored in memory while updates drop');
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Normal persistence never stored the restored updates, so the durable backup must stay intact.
    assert.ok(
      parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined,
      'Backup must remain when normal persistence does not hold the restored updates',
    );
    assert.equal(environment.indexedDB.readStoreValue(storageName, 'custom', RESTORED_BACKUP_CUSTOM_KEY), undefined);
  } finally {
    host.close();
    environment.restore();
  }
});

test('a leftover backup after normal persistence committed never overwrites newer edits on restart', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Kept draft</h1></main>';
  const newerEdit = '<main><h1>Newer edit after recovery</h1></main>';
  const serverDraft = '<main><h1>Server replacement</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });

    // Simulate a failure right before deleting the backup after normal persistence and marker already committed.
    environment.indexedDB.failStoreDelete(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, new Error('Interrupted before cleanup'));
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== replaced && active.status === 'Saved' && active.text.toString() === keptDraft;
      },
      subscribe,
      'restored draft saved while cleanup failed',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);
    assert.ok(typeof environment.indexedDB.readStoreValue(storageName, 'custom', RESTORED_BACKUP_CUSTOM_KEY) === 'string');

    // Edit further after recovery and save the newer version.
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource(newerEdit);
    await waitForState(
      () => environment.server.sourceOf(INDEX_FILE, WORKSPACE) === newerEdit && host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved',
      subscribe,
      'newer edit saved',
    );

    // Reopen in a fresh host once cleanup can succeed: newer edit stays intact and leftover backup is retired.
    host.close();
    environment.indexedDB.failStoreDelete(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, undefined);

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active.status === 'Saved' &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'reopened host kept newer edit and retired leftover backup',
      );
      assert.equal(currentDocument(reopenedHost, INDEX_FILE, WORKSPACE).text.toString(), newerEdit);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), newerEdit);
    } finally {
      reopenedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

test('a crash before recording the restored marker still protects newer edits committed to normal persistence', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Kept draft</h1></main>';
  const newerEdit = '<main><h1>Newer edit without marker</h1></main>';
  const serverDraft = '<main><h1>Server replacement</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });

    // Fail writes to the 'custom' store so updates persist, but neither the marker nor backup deletion runs.
    environment.indexedDB.failStoreWrite(storageName, 'custom', new Error('Custom store unavailable'));
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== replaced && active.status === 'Saved' && active.text.toString() === keptDraft;
      },
      subscribe,
      'restored draft saved while marker write failed',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);
    assert.equal(environment.indexedDB.readStoreValue(storageName, 'custom', RESTORED_BACKUP_CUSTOM_KEY), undefined);

    // Edit further after recovery and save the newer version.
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource(newerEdit);
    await waitForState(
      () => environment.server.sourceOf(INDEX_FILE, WORKSPACE) === newerEdit && host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved',
      subscribe,
      'newer edit saved without marker',
    );

    // Reopen once storage recovers: newer edit must not be overwritten, and the backup is retired.
    host.close();
    environment.indexedDB.failStoreWrite(storageName, 'custom', undefined);

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active.status === 'Saved' &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'reopened host kept newer edit without marker and retired backup',
      );
      assert.equal(currentDocument(reopenedHost, INDEX_FILE, WORKSPACE).text.toString(), newerEdit);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), newerEdit);
    } finally {
      reopenedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

test('durable backups are strictly scoped by origin, workspace identity, and file path', async () => {
  const environment = installBrowserEnvironment('http://site-one.local:4321');
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const keptDraft = '<main><h1>Site one alpha index</h1></main>';
  const serverDraft = '<main><h1>Server replacement</h1></main>';
  const aboutDraft = '<main><h1>About page</h1></main>';
  const betaDraft = '<main><h1>Beta workspace index</h1></main>';
  const storageName = documentStorageName('http://site-one.local:4321', INDEX_FILE, WORKSPACE);
  try {
    environment.server.setRoom(ABOUT_FILE, WORKSPACE, 'about-1', aboutDraft);
    environment.server.setRoom(INDEX_FILE, OTHER_WORKSPACE, 'beta-1', betaDraft);

    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });
    const deleteGate = environment.indexedDB.pauseDelete(storageName);
    replaced.resolveReplacedDraft('keep');
    await deleteGate.started;

    // Close the document while delete finishes so the durable backup waits for recovery.
    host.close();
    deleteGate.release();
    await waitForState(() => !environment.indexedDB.hasDatabase(storageName), subscribe, 'index storage deleted');

    // Opening a different file in the same workspace must not consume or delete the backup.
    host.open(ABOUT_FILE, WORKSPACE);
    await waitForState(() => host.current(ABOUT_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'about saved');
    assert.equal(currentDocument(host, ABOUT_FILE, WORKSPACE).text.toString(), aboutDraft);
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

    // Opening the same file in a different workspace must not consume or delete the backup.
    host.open(INDEX_FILE, OTHER_WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, OTHER_WORKSPACE)?.status === 'Saved', subscribe, 'beta saved');
    assert.equal(currentDocument(host, INDEX_FILE, OTHER_WORKSPACE).text.toString(), betaDraft);
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

    // Opening the same file and workspace under a different origin must not consume or delete the backup.
    environment.setOrigin('http://site-two.local:4321');
    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'other origin saved');
    assert.equal(currentDocument(host, INDEX_FILE, WORKSPACE).text.toString(), serverDraft);
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

    // Returning to the original origin, workspace, and file recovers the backup and retires it.
    environment.setOrigin('http://site-one.local:4321');
    host.open(INDEX_FILE, WORKSPACE);
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active.status === 'Saved' &&
          active.text.toString() === keptDraft &&
          environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
        );
      },
      subscribe,
      'matching scope recovered backup',
    );
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);
  } finally {
    host.close();
    environment.restore();
  }
});
