// Goal: choosing "Keep my changes" on a replaced draft persists a separate, scoped durable backup before
// deleting the page's IndexedDB database, retains it through interruptions and failures, recovers it after
// restart, retires it only once normal persistence commits the full restored snapshot (including deletions),
// never overwrites newer collaborator or local edits without asking, and never crosses file, workspace, or
// origin boundaries.
// Method: test the pure boundary parser, decision table, and snapshot-coverage helper directly, then
// drive real DocumentHost, SharedDocument, Yjs, IndexeddbPersistence, and draftRecoveryStorage with fault
// injection in FakeIndexedDB and FakeSyncServer (draftRecoveryHarness.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import { attentionEntries, causeActions } from '../src/features/collaboration/attention';
import { sourceDigest } from '../src/features/collaboration/draftReplacement';
import {
  DRAFT_RECOVERY_DATABASE,
  DRAFT_RECOVERY_STORE,
  RESTORED_BACKUP_CUSTOM_KEY,
  asConfirmationBackupEntry,
  buildDraftRecoveryBackup,
  decideBackupRecovery,
  decideReplacedDraftWithBackup,
  decideSameEpochRecovery,
  parseDraftRecoveryBackup,
  persistedUpdatesCover,
  stateVectorCovers,
  writeDraftRecoveryBackup,
  type DraftRecoveryBackup,
  type DraftRecoveryBackupEntry,
} from '../src/features/collaboration/draftRecoveryStorage';
import { DocumentHost } from '../src/features/collaboration/useDocument';
import { setEditorRole } from '../src/features/roles/roleStore';
import { studioTranslate } from '../src/shared/studioTranslate';
import { documentStorageName } from '../src/shared/workspaceIdentity';
import { currentDocument, installBrowserEnvironment, subscribeHostAndServer, waitForState, type BrowserEnvironment } from './draftRecoveryHarness';

const INDEX_FILE = 'src/pages/index.astro';
const ABOUT_FILE = 'src/pages/about.astro';
const WORKSPACE = 'site-alpha';
const OTHER_WORKSPACE = 'site-beta';

function backupFixture(
  overrides: {
    readonly id?: string;
    readonly source?: string;
    readonly workspaceId?: string | undefined;
    readonly replacedEpoch?: string;
    readonly serverSource?: string;
    readonly requireConfirmation?: true;
    readonly additionalBackups?: readonly DraftRecoveryBackupEntry[];
  } = {},
): DraftRecoveryBackup {
  const base: DraftRecoveryBackupEntry = {
    version: 1,
    id: overrides.id ?? 'backup-1',
    storageName: documentStorageName('http://localhost:4321', INDEX_FILE, WORKSPACE),
    file: INDEX_FILE,
    workspaceId: 'workspaceId' in overrides ? overrides.workspaceId : WORKSPACE,
    source: overrides.source ?? '<main><h1>Kept draft</h1></main>',
    replacedEpoch: overrides.replacedEpoch ?? 'epoch-1',
    serverSourceDigest: sourceDigest(overrides.serverSource ?? '<main><h1>Server copy</h1></main>'),
    ...(overrides.requireConfirmation === true ? { requireConfirmation: true } : {}),
  };
  if (overrides.additionalBackups !== undefined && overrides.additionalBackups.length > 0) {
    return { ...base, additionalBackups: overrides.additionalBackups };
  }
  return base;
}

/** Reconstructs the persisted source text from a page's normal IndexedDB updates store. */
function reconstructPersistedSource(environment: BrowserEnvironment, storageName: string): string {
  const probe = new Y.Doc();
  try {
    for (const entry of environment.indexedDB.readStoreValues(storageName, 'updates')) {
      if (entry instanceof Uint8Array) {
        Y.applyUpdate(probe, entry);
      }
    }
    return probe.getText('source').toString();
  } finally {
    probe.destroy();
  }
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

  const confirmationBackup = backupFixture({ requireConfirmation: true });
  assert.deepEqual(parseDraftRecoveryBackup(confirmationBackup), confirmationBackup);

  const secondaryEntry = asConfirmationBackupEntry(backupFixture({ id: 'backup-2', source: '<main><h1>Second preserved draft</h1></main>' }));
  const bundled = buildDraftRecoveryBackup(scoped, [secondaryEntry]);
  assert.deepEqual(parseDraftRecoveryBackup(bundled), bundled);

  const refused = { ...bundled, resolution: { kind: 'refused', epoch: 'epoch-2' } } as const;
  const dismissed = { ...confirmationBackup, resolution: { kind: 'dismissed' } } as const;
  assert.deepEqual(parseDraftRecoveryBackup(refused), refused);
  assert.deepEqual(parseDraftRecoveryBackup(dismissed), dismissed);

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
    { ...valid, serverSourceDigest: 'invalid!digest' },
    { ...scoped, resolution: null },
    { ...scoped, resolution: 'dismissed' },
    { ...scoped, resolution: { kind: 'unknown' } },
    { ...scoped, resolution: { kind: 'refused' } },
    { ...scoped, resolution: { kind: 'refused', epoch: '' } },
    { ...scoped, resolution: { kind: 'refused', epoch: 'e'.repeat(101) } },
    { ...bundled, resolution: dismissed.resolution },
    { ...scoped, additionalBackups: [dismissed] },
    { ...valid, requireConfirmation: false },
    { ...valid, requireConfirmation: 'true' },
    { ...scoped, additionalBackups: 'not-an-array' },
    { ...scoped, additionalBackups: [{ ...secondaryEntry, file: ABOUT_FILE }] },
    { ...scoped, additionalBackups: [{ ...secondaryEntry, workspaceId: OTHER_WORKSPACE }] },
    { ...scoped, additionalBackups: [{ ...secondaryEntry, storageName: documentStorageName('https://other.example', INDEX_FILE, WORKSPACE) }] },
    { ...scoped, additionalBackups: [{ ...secondaryEntry, additionalBackups: [secondaryEntry] }] },
  ]) {
    assert.equal(parseDraftRecoveryBackup(malformed), undefined);
  }
});

test('a late refusal cannot recreate a deleted backup or overwrite a newer decision', async () => {
  const environment = installBrowserEnvironment();
  const backup = backupFixture();
  const refused = { ...backup, resolution: { kind: 'refused', epoch: 'epoch-2' } } as const;
  const read = () => environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, backup.storageName);
  try {
    await writeDraftRecoveryBackup(refused);
    assert.equal(read(), undefined);
    const newer = backupFixture({ id: 'newer', source: 'Newer choice' });
    await writeDraftRecoveryBackup(newer);
    await writeDraftRecoveryBackup(refused);
    assert.deepEqual(read(), newer);
    const dismissed = { ...backup, requireConfirmation: true, resolution: { kind: 'dismissed' } } as const;
    await writeDraftRecoveryBackup(dismissed);
    await writeDraftRecoveryBackup(refused);
    assert.deepEqual(read(), dismissed);
  } finally {
    environment.restore();
  }
});

test('decideBackupRecovery covers scope isolation, restoration, empty edits, and conservative asking on ambiguous storage', () => {
  const backup = backupFixture();
  const base = {
    storageName: backup.storageName,
    file: backup.file,
    workspaceId: backup.workspaceId,
    backup,
    localEpoch: '',
    localSource: '',
    restoredBackupId: undefined,
    localPersistenceSynced: true,
  };

  assert.deepEqual(decideBackupRecovery({ ...base, backup: undefined }), { kind: 'none' });
  assert.deepEqual(decideBackupRecovery({ ...base, file: ABOUT_FILE }), { kind: 'none' });
  assert.deepEqual(decideBackupRecovery({ ...base, workspaceId: OTHER_WORKSPACE }), { kind: 'none' });
  assert.deepEqual(decideBackupRecovery({ ...base, storageName: documentStorageName('https://other.example', INDEX_FILE, WORKSPACE) }), { kind: 'none' });
  assert.deepEqual(decideBackupRecovery({ ...base, localPersistenceSynced: false }), { kind: 'ask', backup });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: 'epoch-2', localSource: '<main><h1>Newer</h1></main>', restoredBackupId: backup.id }), {
    kind: 'retire',
    backupId: backup.id,
  });
  assert.deepEqual(decideBackupRecovery(base), { kind: 'restore', backup });
  const dismissed = { ...backup, requireConfirmation: true, resolution: { kind: 'dismissed' } } as const;
  assert.deepEqual(decideBackupRecovery({ ...base, backup: dismissed }), { kind: 'retire', backupId: backup.id });
  assert.deepEqual(decideBackupRecovery({ ...base, backup: dismissed, localPersistenceSynced: false }), { kind: 'ask', backup: dismissed });
  for (const localSource of [backup.source, 'New edit', '']) {
    assert.deepEqual(decideBackupRecovery({ ...base, backup: dismissed, localEpoch: 'epoch-2', localSource }), { kind: 'ask', backup: dismissed });
  }
  const confirmationBackup = backupFixture({ requireConfirmation: true });
  assert.deepEqual(decideBackupRecovery({ ...base, backup: confirmationBackup }), { kind: 'ask', backup: confirmationBackup });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: '', localSource: backup.source }), { kind: 'keep-waiting' });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: backup.replacedEpoch, localSource: backup.source }), { kind: 'keep-waiting' });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: 'epoch-2', localSource: backup.source }), { kind: 'retire', backupId: backup.id });
  // Matching the recorded server baseline on a synced epoch does not prove restoration never happened (e.g., undo/revert after failed marker write).
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: 'epoch-2', localSource: '<main><h1>Server copy</h1></main>' }), {
    kind: 'ask',
    backup,
  });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: backup.replacedEpoch, localSource: '<main><h1>Server copy</h1></main>' }), {
    kind: 'ask',
    backup,
  });
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: 'epoch-2', localSource: '<main><h1>Newer edit</h1></main>' }), {
    kind: 'ask',
    backup,
  });
  // Empty edits on a synced epoch are distinct content, never empty storage.
  assert.deepEqual(decideBackupRecovery({ ...base, localEpoch: 'epoch-2', localSource: '' }), { kind: 'ask', backup });
  const emptyBaselineBackup = backupFixture({ serverSource: '' });
  assert.deepEqual(decideBackupRecovery({ ...base, backup: emptyBaselineBackup, localEpoch: 'epoch-2', localSource: '' }), {
    kind: 'ask',
    backup: emptyBaselineBackup,
  });
  const emptyDraftBackup = backupFixture({ source: '' });
  assert.deepEqual(decideBackupRecovery({ ...base, backup: emptyDraftBackup, localEpoch: '', localSource: '' }), {
    kind: 'restore',
    backup: emptyDraftBackup,
  });
  assert.deepEqual(decideBackupRecovery({ ...base, backup: emptyDraftBackup, localEpoch: emptyDraftBackup.replacedEpoch, localSource: '' }), {
    kind: 'keep-waiting',
  });
  assert.deepEqual(decideBackupRecovery({ ...base, backup: emptyDraftBackup, localEpoch: 'epoch-2', localSource: '' }), {
    kind: 'retire',
    backupId: emptyDraftBackup.id,
  });
});

test('decideReplacedDraftWithBackup preserves distinct current local edits, empty edits, unchanged-baseline backups, and three-way drafts', () => {
  // Without a pending backup, behavior delegates to decideReplacedDraft.
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>A</h1>',
      localEpoch: 'epoch-2',
      backup: undefined,
      serverSource: '<h1>A</h1>',
      confirmedDigest: undefined,
    }),
    { kind: 'adopt' },
  );
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Old</h1>',
      localEpoch: 'epoch-2',
      backup: undefined,
      serverSource: '<h1>New</h1>',
      confirmedDigest: sourceDigest('<h1>Old</h1>'),
    }),
    { kind: 'adopt' },
  );
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Mine</h1>',
      localEpoch: 'epoch-2',
      backup: undefined,
      serverSource: '<h1>New</h1>',
      confirmedDigest: undefined,
    }),
    { kind: 'ask', localSource: '<h1>Mine</h1>', additionalBackups: [] },
  );

  const backupA = backupFixture({ source: '<h1>Backup A</h1>', serverSource: '<h1>Server B</h1>', replacedEpoch: 'epoch-1' });
  const emptyBackup = backupFixture({ source: '', serverSource: '<h1>Server B</h1>', replacedEpoch: 'epoch-1' });

  // Distinct current local edit survives even when the new server epoch matches the stale backup or a confirmed digest.
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Offline B2</h1>',
      localEpoch: 'epoch-2',
      backup: backupA,
      serverSource: '<h1>Backup A</h1>',
      confirmedDigest: sourceDigest('<h1>Backup A</h1>'),
    }),
    { kind: 'ask', localSource: '<h1>Offline B2</h1>', additionalBackups: [] },
  );
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Offline B2</h1>',
      localEpoch: 'epoch-2',
      backup: backupA,
      serverSource: '<h1>Backup A</h1>',
      confirmedDigest: sourceDigest('<h1>Offline B2</h1>'),
    }),
    { kind: 'ask', localSource: '<h1>Offline B2</h1>', additionalBackups: [] },
  );
  // Empty current local edit survives against a new epoch matching the stale backup.
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '',
      localEpoch: 'epoch-2',
      backup: backupA,
      serverSource: '<h1>Backup A</h1>',
      confirmedDigest: sourceDigest('<h1>Backup A</h1>'),
    }),
    { kind: 'ask', localSource: '', additionalBackups: [] },
  );
  // Distinct non-empty local edit survives against a new epoch matching an empty backup.
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Offline B2</h1>',
      localEpoch: 'epoch-2',
      backup: emptyBackup,
      serverSource: '',
      confirmedDigest: undefined,
    }),
    { kind: 'ask', localSource: '<h1>Offline B2</h1>', additionalBackups: [] },
  );
  // When local already matches the new server copy, a distinct pending backup (including empty) is surfaced rather than discarded.
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Server B</h1>',
      localEpoch: 'epoch-2',
      backup: backupA,
      serverSource: '<h1>Server B</h1>',
      confirmedDigest: sourceDigest('<h1>Server B</h1>'),
    }),
    { kind: 'ask', localSource: '<h1>Backup A</h1>', additionalBackups: [] },
  );
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Server B</h1>',
      localEpoch: 'epoch-2',
      backup: emptyBackup,
      serverSource: '<h1>Server B</h1>',
      confirmedDigest: undefined,
    }),
    { kind: 'ask', localSource: '', additionalBackups: [] },
  );
  // Role refusal / unchanged server baseline B on epoch-2 against distinct epoch-3 C favors unrecovered backup A directly.
  const refusal = { kind: 'refused', epoch: 'epoch-2' } as const;
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Server B</h1>',
      localEpoch: 'epoch-2',
      backup: { ...backupA, resolution: refusal },
      serverSource: '<h1>Server C</h1>',
      confirmedDigest: sourceDigest('<h1>Original</h1>'),
    }),
    { kind: 'ask', localSource: '<h1>Backup A</h1>', additionalBackups: [] },
  );
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '',
      localEpoch: 'epoch-2',
      backup: { ...backupFixture({ source: '<h1>Backup A</h1>', serverSource: '', replacedEpoch: 'epoch-1' }), resolution: refusal },
      serverSource: '<h1>Server C</h1>',
      confirmedDigest: undefined,
    }),
    { kind: 'ask', localSource: '<h1>Backup A</h1>', additionalBackups: [] },
  );
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Server B</h1>',
      localEpoch: 'epoch-2',
      backup: { ...backupA, resolution: refusal },
      serverSource: '<h1>Backup A</h1>',
      confirmedDigest: sourceDigest('<h1>Original</h1>'),
    }),
    { kind: 'adopt' },
  );
  // A refusal on another epoch or a missing refusal record cannot rule out a local undo, even when A is now on the server.
  for (const backup of [backupA, { ...backupA, resolution: { kind: 'refused', epoch: 'epoch-other' } }] as const) {
    assert.deepEqual(
      decideReplacedDraftWithBackup({
        localSource: '<h1>Server B</h1>',
        localEpoch: 'epoch-2',
        backup,
        serverSource: backupA.source,
        confirmedDigest: undefined,
      }),
      { kind: 'ask', localSource: '<h1>Server B</h1>', additionalBackups: [] },
    );
  }
  // If A was already confirmed before an offline undo back to baseline B, B is preserved rather than treated as unchanged baseline.
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Server B</h1>',
      localEpoch: 'epoch-2',
      backup: backupA,
      serverSource: '<h1>Backup A</h1>',
      confirmedDigest: sourceDigest('<h1>Backup A</h1>'),
    }),
    { kind: 'ask', localSource: '<h1>Server B</h1>', additionalBackups: [] },
  );
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Server B</h1>',
      localEpoch: 'epoch-2',
      backup: backupA,
      serverSource: '<h1>Server C</h1>',
      confirmedDigest: sourceDigest('<h1>Backup A</h1>'),
    }),
    { kind: 'ask', localSource: '<h1>Server B</h1>', additionalBackups: [asConfirmationBackupEntry(backupA)] },
  );
  // Auto-adopt only when local, backup, and server all agree byte-for-byte.
  const sameBackup = backupFixture({ source: '<h1>Same</h1>', serverSource: '<h1>Other</h1>', replacedEpoch: 'epoch-1' });
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Same</h1>',
      localEpoch: 'epoch-2',
      backup: sameBackup,
      serverSource: '<h1>Same</h1>',
      confirmedDigest: undefined,
    }),
    { kind: 'adopt' },
  );
  // Genuinely three-way difference preserves the pending backup independently alongside the current local draft.
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Local B2</h1>',
      localEpoch: 'epoch-2',
      backup: backupA,
      serverSource: '<h1>Server C</h1>',
      confirmedDigest: undefined,
    }),
    { kind: 'ask', localSource: '<h1>Local B2</h1>', additionalBackups: [asConfirmationBackupEntry(backupA)] },
  );
  // Existing additional backups on the pending record are carried forward and deduplicated against local and server.
  const extraEntry = asConfirmationBackupEntry(backupFixture({ id: 'backup-extra', source: '<h1>Extra D</h1>', serverSource: '<h1>Server B</h1>' }));
  const bundledBackup = buildDraftRecoveryBackup(backupA, [extraEntry]);
  assert.deepEqual(
    decideReplacedDraftWithBackup({
      localSource: '<h1>Local B2</h1>',
      localEpoch: 'epoch-2',
      backup: bundledBackup,
      serverSource: '<h1>Server C</h1>',
      confirmedDigest: undefined,
    }),
    {
      kind: 'ask',
      localSource: '<h1>Local B2</h1>',
      additionalBackups: [asConfirmationBackupEntry(backupA), extraEntry],
    },
  );
});

test('decideSameEpochRecovery distinguishes server-only state, local unsent edits, and pending backups', () => {
  const backupA = backupFixture({ source: '<h1>Draft A</h1>', serverSource: '<h1>Baseline B</h1>', replacedEpoch: 'epoch-1' });
  const confirmationA = backupFixture({
    source: '<h1>Draft A</h1>',
    serverSource: '<h1>Baseline B</h1>',
    replacedEpoch: 'epoch-1',
    requireConfirmation: true,
  });

  // Empty normal storage: auto-restore only when server still matches baseline and confirmation is not required.
  assert.deepEqual(
    decideSameEpochRecovery({
      pendingKind: 'restore',
      backup: backupA,
      hadLocalEpoch: false,
      localSource: '',
      serverSource: '<h1>Baseline B</h1>',
      serverCoversLocal: true,
    }),
    { kind: 'restore', backup: backupA },
  );
  assert.deepEqual(
    decideSameEpochRecovery({
      pendingKind: 'ask',
      backup: confirmationA,
      hadLocalEpoch: false,
      localSource: '',
      serverSource: '<h1>Baseline B</h1>',
      serverCoversLocal: true,
    }),
    {
      kind: 'ask',
      localSource: '<h1>Draft A</h1>',
      serverSource: '<h1>Baseline B</h1>',
      backup: confirmationA,
      additionalBackups: [],
      resetStorageOnLatest: false,
    },
  );
  assert.deepEqual(
    decideSameEpochRecovery({
      pendingKind: 'restore',
      backup: backupA,
      hadLocalEpoch: false,
      localSource: '',
      serverSource: '<h1>Collaborator C</h1>',
      serverCoversLocal: true,
    }),
    {
      kind: 'ask',
      localSource: '<h1>Draft A</h1>',
      serverSource: '<h1>Collaborator C</h1>',
      backup: backupA,
      additionalBackups: [],
      resetStorageOnLatest: false,
    },
  );
  assert.deepEqual(
    decideSameEpochRecovery({
      pendingKind: 'ask',
      backup: backupA,
      hadLocalEpoch: false,
      localSource: '',
      serverSource: '<h1>Draft A</h1>',
      serverCoversLocal: true,
    }),
    { kind: 'retire', backup: backupA },
  );

  // Synced local epoch with no unsent local updates: keep same-epoch storage intact on Load latest.
  assert.deepEqual(
    decideSameEpochRecovery({
      pendingKind: 'ask',
      backup: backupA,
      hadLocalEpoch: true,
      localSource: '<h1>Baseline B</h1>',
      serverSource: '<h1>Baseline B</h1>',
      serverCoversLocal: true,
    }),
    {
      kind: 'ask',
      localSource: '<h1>Draft A</h1>',
      serverSource: '<h1>Baseline B</h1>',
      backup: backupA,
      additionalBackups: [],
      resetStorageOnLatest: false,
    },
  );

  // Offline undo B while server still holds A: offer local B against server-only A and reset storage on Load latest.
  assert.deepEqual(
    decideSameEpochRecovery({
      pendingKind: 'ask',
      backup: backupA,
      hadLocalEpoch: true,
      localSource: '<h1>Baseline B</h1>',
      serverSource: '<h1>Draft A</h1>',
      serverCoversLocal: false,
    }),
    {
      kind: 'ask',
      localSource: '<h1>Baseline B</h1>',
      serverSource: '<h1>Draft A</h1>',
      backup: backupA,
      additionalBackups: [],
      resetStorageOnLatest: true,
    },
  );
  // Offline undo/edit B while collaborator also changed server to C: offer B vs C and independently preserve A.
  assert.deepEqual(
    decideSameEpochRecovery({
      pendingKind: 'ask',
      backup: backupA,
      hadLocalEpoch: true,
      localSource: '<h1>Baseline B</h1>',
      serverSource: '<h1>Collaborator C</h1>',
      serverCoversLocal: false,
    }),
    {
      kind: 'ask',
      localSource: '<h1>Baseline B</h1>',
      serverSource: '<h1>Collaborator C</h1>',
      backup: backupA,
      additionalBackups: [asConfirmationBackupEntry(backupA)],
      resetStorageOnLatest: true,
    },
  );
  // Empty offline edit while server still holds A: offer '' against A and reset storage on Load latest.
  assert.deepEqual(
    decideSameEpochRecovery({
      pendingKind: 'ask',
      backup: backupA,
      hadLocalEpoch: true,
      localSource: '',
      serverSource: '<h1>Draft A</h1>',
      serverCoversLocal: false,
    }),
    {
      kind: 'ask',
      localSource: '',
      serverSource: '<h1>Draft A</h1>',
      backup: backupA,
      additionalBackups: [],
      resetStorageOnLatest: true,
    },
  );
  // Divergent Yjs state whose local text matches server text B still resets storage on Load latest to avoid CRDT replay.
  assert.deepEqual(
    decideSameEpochRecovery({
      pendingKind: 'ask',
      backup: backupA,
      hadLocalEpoch: true,
      localSource: '<h1>Baseline B</h1>',
      serverSource: '<h1>Baseline B</h1>',
      serverCoversLocal: false,
    }),
    {
      kind: 'ask',
      localSource: '<h1>Draft A</h1>',
      serverSource: '<h1>Baseline B</h1>',
      backup: backupA,
      additionalBackups: [],
      resetStorageOnLatest: true,
    },
  );
});

test('persistedUpdatesCover verifies Yjs insertions, deletion-only edits, and monotonicity after newer edits', () => {
  const document = new Y.Doc();
  const updates: Uint8Array[] = [];
  document.on('update', (update: Uint8Array) => {
    updates.push(update);
  });
  try {
    document.getText('source').insert(0, 'Hello world');
    const serverOnlyUpdates = [...updates];
    const serverOnlySnapshot = Y.snapshot(document);

    // Pure deletion: state vector clocks stay identical, but the delete set grows.
    document.getText('source').delete(5, 6);
    assert.equal(document.getText('source').toString(), 'Hello');
    const requiredAfterDeletion = Y.snapshot(document);

    assert.equal(stateVectorCovers(serverOnlySnapshot.sv, requiredAfterDeletion.sv), true, 'Clocks alone match despite missing deletion');
    assert.equal(persistedUpdatesCover(serverOnlyUpdates, requiredAfterDeletion), false, 'Missing deletion must fail persistence verification');
    assert.equal(persistedUpdatesCover(updates, requiredAfterDeletion), true, 'Committed deletion passes verification');

    // Further insertions and deletions after restoration remain covered monotonically.
    document.getText('source').insert(5, ' there');
    document.getText('source').delete(0, 1);
    assert.equal(persistedUpdatesCover(updates, requiredAfterDeletion), true);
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

test('changing Keep to Load the latest after deletion fails dismisses the already written backup', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const serverDraft = '<h1>Latest</h1>';
  try {
    const conflict = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft: '<h1>First choice</h1>',
      serverDraft,
    });
    const blocked = new Error('Delete blocked');
    environment.indexedDB.failDelete(storageName, blocked);
    conflict.resolveReplacedDraft('keep');
    await waitForState(
      () => environment.indexedDB.lastStorageFailure === blocked,
      (listener) => host.subscribe(listener),
      'deletion failed after Keep',
    );
    assert.ok(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName));
    environment.indexedDB.failDelete(storageName, undefined);
    const sentBeforeRetry = environment.server.sentMessages.length;
    conflict.resolveReplacedDraft('latest');
    await waitForState(
      () => host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved',
      subscribeHostAndServer(host, environment.server, environment.indexedDB),
      'retry loaded the latest',
    );
    assert.equal(currentDocument(host, INDEX_FILE, WORKSPACE).text.toString(), serverDraft);
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverDraft);
    assert.deepEqual(
      environment.server.sentMessages.slice(sentBeforeRetry).filter((entry) => entry.message['type'] === 'update'),
      [],
    );
    assert.equal(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName), undefined);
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

    // Reload as admin: normal storage already holds epoch-2 baseline text without a restored marker, so
    // history is ambiguous with an intentional revert; confirm Keep my changes to recover and retire the backup.
    host.close();
    setEditorRole('admin');
    const adminHost = new DocumentHost();
    const subscribe = subscribeHostAndServer(adminHost, environment.server, environment.indexedDB);
    try {
      adminHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = adminHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
        },
        subscribe,
        'admin reload prompted before overwriting persisted baseline',
      );
      const prompted = currentDocument(adminHost, INDEX_FILE, WORKSPACE);
      assert.deepEqual(prompted.replacement, { localSource: keptDraft, serverSource: serverDraft });
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverDraft);

      prompted.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = adminHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== prompted &&
            active.status === 'Saved' &&
            active.text.toString() === keptDraft &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        subscribe,
        'admin reload recovered retained backup after confirmation',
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

test('deletion-only restoration retains backup when server update persists but deletion update fails to persist', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = 'Hello';
  const serverDraft = 'Hello world';
  try {
    const replaced = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft, serverDraft });

    // Persist the server update ('Hello world') to IndexedDB, drop only the deletion update (' world'), and interrupt server save.
    environment.server.dropUpdates = true;
    environment.indexedDB.dropStoreWritesWhen(storageName, 'updates', (value) => value instanceof Uint8Array && Y.decodeUpdate(value).ds.clients.size > 0);
    replaced.resolveReplacedDraft('keep');

    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active !== replaced &&
          active.text.toString() === keptDraft &&
          reconstructPersistedSource(environment, storageName) === serverDraft
        );
      },
      subscribe,
      'server update persisted while deletion update dropped',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    // State vector clocks match 'Hello world', but the deletion never reached IndexedDB or the server: keep backup intact.
    assert.equal(reconstructPersistedSource(environment, storageName), serverDraft);
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverDraft);
    assert.equal(environment.indexedDB.readStoreValue(storageName, 'custom', RESTORED_BACKUP_CUSTOM_KEY), undefined);
    const retained = parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName));
    assert.ok(retained !== undefined, 'Backup must stay intact when a deletion-only restoration update did not persist');
    assert.equal(retained.source, keptDraft);

    // Reopen after storage and network recover: normal storage holds epoch-2 baseline text without a marker,
    // so reopen asks conservatively; confirming Keep my changes recovers the deletion-only draft and retires the backup.
    host.close();
    environment.indexedDB.dropStoreWritesWhen(storageName, 'updates', undefined);
    environment.server.dropUpdates = false;

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
        },
        reopenedSubscribe,
        'reopen asked before overwriting persisted baseline',
      );
      const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.deepEqual(prompted.replacement, { localSource: keptDraft, serverSource: serverDraft });
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverDraft);

      prompted.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== prompted &&
            active.status === 'Saved' &&
            active.text.toString() === keptDraft &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'deletion-only kept draft recovered on reopen and retired backup',
      );
      assert.equal(reconstructPersistedSource(environment, storageName), keptDraft);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);
    } finally {
      reopenedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

test('pending recovery after reset and tab close asks instead of overwriting newer collaborator server edits on reopen', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>My original kept draft</h1></main>';
  const serverInitial = '<main><h1>Server v1</h1></main>';
  const collaboratorEdit = '<main><h1>Server v2 by collaborator</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft,
      serverDraft: serverInitial,
    });

    // Reset local IndexedDB while offline, then close the tab so IndexedDB is empty when reopening.
    environment.server.offline = true;
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== replaced && active.draftSource() === keptDraft;
      },
      subscribeHostAndServer(host, environment.server, environment.indexedDB),
      'fresh document waiting offline over empty IndexedDB',
    );
    host.close();

    // A collaborator updates the server copy before this person reopens the tab.
    environment.server.offline = false;
    environment.server.collaboratorEdit(INDEX_FILE, WORKSPACE, collaboratorEdit);

    // First reopen: even with empty IndexedDB, fresh server text differs from the recorded baseline, so keep both and ask.
    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
        },
        reopenedSubscribe,
        'prompted instead of overwriting collaborator edit',
      );
      const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), collaboratorEdit);
      assert.equal(prompted.text.toString(), collaboratorEdit);
      assert.deepEqual(prompted.replacement, { localSource: keptDraft, serverSource: collaboratorEdit });
      assert.equal(prompted.draftSource(), keptDraft);
      const storedBackup = parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName));
      assert.ok(storedBackup !== undefined);
      assert.equal(storedBackup.source, keptDraft);
      assert.equal(storedBackup.serverSourceDigest, sourceDigest(serverInitial));

      // Closing without deciding and reopening again must still preserve both and ask (never auto-apply).
      reopenedHost.close();
      const secondReopen = new DocumentHost();
      const secondSubscribe = subscribeHostAndServer(secondReopen, environment.server, environment.indexedDB);
      try {
        secondReopen.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => secondReopen.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined,
          secondSubscribe,
          'second reopen still asks before overwriting',
        );
        const secondPrompt = currentDocument(secondReopen, INDEX_FILE, WORKSPACE);
        assert.deepEqual(secondPrompt.replacement, { localSource: keptDraft, serverSource: collaboratorEdit });
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), collaboratorEdit);

        // Explicitly choosing Keep my changes against the collaborator copy applies the original backup source and retires it.
        secondPrompt.resolveReplacedDraft('keep');
        await waitForState(
          () => {
            const active = secondReopen.current(INDEX_FILE, WORKSPACE);
            return (
              active !== undefined &&
              active !== secondPrompt &&
              active.status === 'Saved' &&
              active.text.toString() === keptDraft &&
              environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
            );
          },
          secondSubscribe,
          'explicit keep applied original backup source over collaborator edit',
        );
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);
      } finally {
        secondReopen.close();
      }
    } finally {
      reopenedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

test('explicit Load latest on a collaborator conflict durably prevents stale replay even if backup deletion fails', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Discard after collaborator edit</h1></main>';
  const serverInitial = '<main><h1>Server v1</h1></main>';
  const collaboratorEdit = '<main><h1>Server v2 by collaborator</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft,
      serverDraft: serverInitial,
    });
    environment.server.offline = true;
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return active !== undefined && active !== replaced && active.draftSource() === keptDraft;
      },
      subscribeHostAndServer(host, environment.server, environment.indexedDB),
      'fresh document waiting offline with backup',
    );
    host.close();
    environment.server.offline = false;
    environment.server.collaboratorEdit(INDEX_FILE, WORKSPACE, collaboratorEdit);

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => reopenedHost.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined,
        reopenedSubscribe,
        'conflict prompt after collaborator edit',
      );
      const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.deepEqual(prompted.replacement, { localSource: keptDraft, serverSource: collaboratorEdit });

      // Fail deleting the durable backup record while choosing Load latest: the normal-storage marker must still prevent replay.
      environment.indexedDB.failStoreDelete(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, new Error('Delete interrupted'));
      prompted.resolveReplacedDraft('latest');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active !== prompted && active.status === 'Saved' && active.text.toString() === collaboratorEdit;
        },
        reopenedSubscribe,
        'load latest kept collaborator edit despite backup delete failure',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), collaboratorEdit);
      assert.ok(typeof environment.indexedDB.readStoreValue(storageName, 'custom', RESTORED_BACKUP_CUSTOM_KEY) === 'string');

      // Reopen once deletion works again: the stale backup is retired without prompting or replaying.
      reopenedHost.close();
      environment.indexedDB.failStoreDelete(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, undefined);

      const finalHost = new DocumentHost();
      const finalSubscribe = subscribeHostAndServer(finalHost, environment.server, environment.indexedDB);
      try {
        finalHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => {
            const active = finalHost.current(INDEX_FILE, WORKSPACE);
            return (
              active !== undefined &&
              active.status === 'Saved' &&
              environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
            );
          },
          finalSubscribe,
          'final reopen retired dismissed backup without replay',
        );
        assert.equal(currentDocument(finalHost, INDEX_FILE, WORKSPACE).text.toString(), collaboratorEdit);
        assert.equal(currentDocument(finalHost, INDEX_FILE, WORKSPACE).replacement, undefined);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), collaboratorEdit);
      } finally {
        finalHost.close();
      }
    } finally {
      reopenedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

test('role refusal followed by a persisted collaborator change preserves both versions, asks again, and stays durable if interrupted again', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraft = '<main><h1>Kept draft blocked by role</h1></main>';
  const serverInitial = '<main><h1>Server copy v1</h1></main>';
  const collaboratorFirst = '<main><h1>Collaborator persisted v2</h1></main>';
  const collaboratorSecond = '<main><h1>Collaborator persisted v3</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft,
      serverDraft: serverInitial,
    });

    // Role refusal retains the backup while normal IndexedDB holds serverInitial on epoch-2.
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
    host.close();

    // Another collaborator edits epoch-2 to collaboratorFirst; reopening persists collaboratorFirst into IndexedDB and asks.
    environment.server.collaboratorEdit(INDEX_FILE, WORKSPACE, collaboratorFirst);
    const clientReopen = new DocumentHost();
    const clientSubscribe = subscribeHostAndServer(clientReopen, environment.server, environment.indexedDB);
    try {
      clientReopen.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = clientReopen.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.replacement !== undefined && reconstructPersistedSource(environment, storageName) === collaboratorFirst;
        },
        clientSubscribe,
        'collaborator change persisted to IndexedDB while asking',
      );
      assert.deepEqual(currentDocument(clientReopen, INDEX_FILE, WORKSPACE).replacement, {
        localSource: keptDraft,
        serverSource: collaboratorFirst,
      });
    } finally {
      clientReopen.close();
    }

    // Reopen as admin with collaboratorFirst already persisted in IndexedDB and no restored marker:
    // decideBackupRecovery must neither retire the backup nor overwrite collaboratorFirst.
    setEditorRole('admin');
    const adminReopen = new DocumentHost();
    const adminSubscribe = subscribeHostAndServer(adminReopen, environment.server, environment.indexedDB);
    try {
      adminReopen.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = adminReopen.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
        },
        adminSubscribe,
        'admin reopen preserved backup and asked over persisted collaborator edit',
      );
      const adminPrompt = currentDocument(adminReopen, INDEX_FILE, WORKSPACE);
      assert.equal(adminPrompt.text.toString(), collaboratorFirst);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), collaboratorFirst);
      assert.deepEqual(adminPrompt.replacement, { localSource: keptDraft, serverSource: collaboratorFirst });
      assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

      // User chooses Keep my changes, gets interrupted offline again, and a collaborator edits again to collaboratorSecond.
      environment.server.offline = true;
      adminPrompt.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = adminReopen.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active !== adminPrompt && active.draftSource() === keptDraft;
        },
        adminSubscribe,
        'interrupted again offline after re-confirming keep',
      );
      adminReopen.close();

      environment.server.offline = false;
      environment.server.collaboratorEdit(INDEX_FILE, WORKSPACE, collaboratorSecond);

      const finalHost = new DocumentHost();
      const finalSubscribe = subscribeHostAndServer(finalHost, environment.server, environment.indexedDB);
      try {
        finalHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => finalHost.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined,
          finalSubscribe,
          'asked again after second collaborator change during interruption',
        );
        const finalPrompt = currentDocument(finalHost, INDEX_FILE, WORKSPACE);
        assert.deepEqual(finalPrompt.replacement, { localSource: keptDraft, serverSource: collaboratorSecond });
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), collaboratorSecond);

        // Confirm Keep my changes against collaboratorSecond: original keptDraft applies cleanly and backup retires.
        finalPrompt.resolveReplacedDraft('keep');
        await waitForState(
          () => {
            const active = finalHost.current(INDEX_FILE, WORKSPACE);
            return (
              active !== undefined &&
              active !== finalPrompt &&
              active.status === 'Saved' &&
              active.text.toString() === keptDraft &&
              environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
            );
          },
          finalSubscribe,
          'final keep recovered original draft and retired backup',
        );
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraft);
      } finally {
        finalHost.close();
      }
    } finally {
      adminReopen.close();
    }
  } finally {
    setEditorRole('admin');
    host.close();
    environment.restore();
  }
});

test('a crash before recording the restored marker preserves both newer edits and the backup and asks on reopen', async () => {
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

    // Reopen once storage recovers: relationship is unknown without the marker, so preserve both and ask without overwriting.
    host.close();
    environment.indexedDB.failStoreWrite(storageName, 'custom', undefined);

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
        },
        reopenedSubscribe,
        'reopened host asked when marker was missing',
      );
      const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.equal(prompted.text.toString(), newerEdit);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), newerEdit);
      assert.deepEqual(prompted.replacement, { localSource: keptDraft, serverSource: newerEdit });
      assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

      // Choosing Load latest keeps the newer edit, retires the backup, and never replays the older backup on reopen.
      prompted.resolveReplacedDraft('latest');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== prompted &&
            active.status === 'Saved' &&
            active.text.toString() === newerEdit &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'load latest kept newer edit and cleared backup',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), newerEdit);
    } finally {
      reopenedHost.close();
    }

    // Reopen again to confirm no stale replay occurs after explicit Load latest.
    const verifiedHost = new DocumentHost();
    const verifiedSubscribe = subscribeHostAndServer(verifiedHost, environment.server, environment.indexedDB);
    try {
      verifiedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(() => verifiedHost.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', verifiedSubscribe, 'subsequent reopen stayed on newer edit');
      assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).text.toString(), newerEdit);
      assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).replacement, undefined);
    } finally {
      verifiedHost.close();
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

test('newer offline edit after a failed marker write survives epoch replacement matching the stale backup', async () => {
  for (const choice of ['keep', 'latest'] as const) {
    const environment = installBrowserEnvironment();
    const host = new DocumentHost();
    const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
    const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
    const restoredDraftA = '<main><h1>Draft A</h1></main>';
    const serverInitial = '<main><h1>Server S2</h1></main>';
    const newerOfflineB = '<main><h1>Newer offline edit B</h1></main>';
    try {
      const replaced = await triggerReplacedDraft(environment, host, {
        file: INDEX_FILE,
        workspaceId: WORKSPACE,
        keptDraft: restoredDraftA,
        serverDraft: serverInitial,
      });

      // Restore A while marker writes fail so backup A remains in recovery storage without a marker.
      environment.indexedDB.failStoreWrite(storageName, 'custom', new Error('Custom store unavailable'));
      replaced.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = host.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== replaced &&
            active.status === 'Saved' &&
            active.text.toString() === restoredDraftA &&
            reconstructPersistedSource(environment, storageName) === restoredDraftA
          );
        },
        subscribe,
        `draft A restored and persisted before marker failure (${choice})`,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);
      assert.equal(environment.indexedDB.readStoreValue(storageName, 'custom', RESTORED_BACKUP_CUSTOM_KEY), undefined);

      // Make and persist newer offline edit B on epoch-2 while server still has A.
      environment.server.dropUpdates = true;
      currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource(newerOfflineB);
      await waitForState(() => reconstructPersistedSource(environment, storageName) === newerOfflineB, subscribe, `newer offline edit B persisted (${choice})`);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), restoredDraftA);

      // Replace the server document with a new epoch containing A (matching the stale backup).
      host.close();
      environment.indexedDB.failStoreWrite(storageName, 'custom', undefined);
      environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', restoredDraftA);
      environment.server.dropUpdates = false;

      // Reopen: must NOT select backup A or auto-adopt and delete B; B must survive and be presented for choice.
      const reopenedHost = new DocumentHost();
      const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
      try {
        reopenedHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => {
            const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
            return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
          },
          reopenedSubscribe,
          `epoch replacement presented offline B against server A (${choice})`,
        );
        const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
        assert.deepEqual(prompted.replacement, { localSource: newerOfflineB, serverSource: restoredDraftA });
        assert.equal(prompted.draftSource(), newerOfflineB);
        assert.equal(environment.indexedDB.hasDatabase(storageName), true);
        assert.equal(reconstructPersistedSource(environment, storageName), newerOfflineB);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), restoredDraftA);

        const expectedFinal = choice === 'keep' ? newerOfflineB : restoredDraftA;
        prompted.resolveReplacedDraft(choice);
        await waitForState(
          () => {
            const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
            return (
              active !== undefined &&
              active !== prompted &&
              active.status === 'Saved' &&
              active.text.toString() === expectedFinal &&
              environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
            );
          },
          reopenedSubscribe,
          `choice ${choice} completed cleanly and retired backup`,
        );
        assert.equal(reconstructPersistedSource(environment, storageName), expectedFinal);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), expectedFinal);
      } finally {
        reopenedHost.close();
      }

      // Subsequent reopen stays on the chosen version with no stale prompt.
      const verifiedHost = new DocumentHost();
      const verifiedSubscribe = subscribeHostAndServer(verifiedHost, environment.server, environment.indexedDB);
      try {
        const expectedFinal = choice === 'keep' ? newerOfflineB : restoredDraftA;
        verifiedHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => verifiedHost.current(INDEX_FILE, WORKSPACE)?.status === 'Saved',
          verifiedSubscribe,
          `subsequent reopen stayed on ${choice} result`,
        );
        assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).text.toString(), expectedFinal);
        assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).replacement, undefined);
      } finally {
        verifiedHost.close();
      }
    } finally {
      host.close();
      environment.restore();
    }
  }
});

test('empty offline edit after a failed marker write survives epoch replacement matching the stale backup', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const restoredDraftA = '<main><h1>Draft A</h1></main>';
  const serverInitial = '<main><h1>Server S2</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft: restoredDraftA,
      serverDraft: serverInitial,
    });

    environment.indexedDB.failStoreWrite(storageName, 'custom', new Error('Custom store unavailable'));
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active !== replaced &&
          active.status === 'Saved' &&
          active.text.toString() === restoredDraftA &&
          reconstructPersistedSource(environment, storageName) === restoredDraftA
        );
      },
      subscribe,
      'draft A restored before empty offline edit',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Clear the document completely offline so the current local edit is the empty string.
    environment.server.dropUpdates = true;
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource('');
    await waitForState(() => reconstructPersistedSource(environment, storageName) === '', subscribe, 'empty offline edit persisted');

    host.close();
    environment.indexedDB.failStoreWrite(storageName, 'custom', undefined);
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', restoredDraftA);
    environment.server.dropUpdates = false;

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
        },
        reopenedSubscribe,
        'epoch replacement presented empty local edit against server A',
      );
      const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.deepEqual(prompted.replacement, { localSource: '', serverSource: restoredDraftA });
      assert.equal(prompted.draftSource(), '');
      assert.equal(reconstructPersistedSource(environment, storageName), '');

      prompted.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== prompted &&
            active.status === 'Saved' &&
            active.text.toString() === '' &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'empty local edit kept on epoch-3 and backup retired',
      );
      assert.equal(reconstructPersistedSource(environment, storageName), '');
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), '');
    } finally {
      reopenedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

async function resolveRefusedBackupOnMatchingEpoch(choice: 'keep' | 'latest') {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraftA = '<main><h1>Kept draft A</h1></main>';
  const serverCopy = '<main><h1>Server copy S2</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft: keptDraftA,
      serverDraft: serverCopy,
    });

    setEditorRole('client');
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active !== replaced &&
          active.status === 'Needs attention' &&
          reconstructPersistedSource(environment, storageName) === serverCopy
        );
      },
      subscribeHostAndServer(host, environment.server, environment.indexedDB),
      'role refusal persisted server copy while retaining backup A',
    );
    host.close();

    // Server moves to epoch-3 with the same server copy text while backup A is still pending.
    setEditorRole('admin');
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', serverCopy);

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
        },
        reopenedSubscribe,
        'epoch-3 surfaced pending backup A instead of auto-adopting matching server copy',
      );
      const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.deepEqual(prompted.replacement, { localSource: keptDraftA, serverSource: serverCopy });
      assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

      if (choice === 'latest') {
        const gate = environment.indexedDB.pauseDelete(storageName);
        prompted.resolveReplacedDraft('latest');
        await gate.started;
        reopenedHost.close();
        gate.release();
        await waitForState(() => !environment.indexedDB.hasDatabase(storageName), reopenedSubscribe, 'interrupted deletion finished');

        const sentBeforeReopen = environment.server.sentMessages.length;
        reopenedHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(() => reopenedHost.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', reopenedSubscribe, 'dismissed backup stayed dismissed');
        const active = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
        assert.equal(active.text.toString(), serverCopy);
        assert.equal(active.replacement, undefined);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverCopy);
        assert.deepEqual(
          environment.server.sentMessages.slice(sentBeforeReopen).filter((entry) => entry.message['type'] === 'update'),
          [],
        );
        assert.equal(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName), undefined);
        return;
      }

      prompted.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== prompted &&
            active.status === 'Saved' &&
            active.text.toString() === keptDraftA &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'pending backup A restored onto epoch-3 and retired',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraftA);
    } finally {
      reopenedHost.close();
    }
  } finally {
    setEditorRole('admin');
    host.close();
    environment.restore();
  }
}

test('role refusal followed by a new epoch matching the old server copy still surfaces the pending backup', async () => {
  await resolveRefusedBackupOnMatchingEpoch('keep');
});

test('closing during Load the latest on a matching epoch never uploads the refused draft on reopen', async () => {
  await resolveRefusedBackupOnMatchingEpoch('latest');
});

test('undoing back to the server baseline after a failed marker write asks instead of replaying the old backup on reopen', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const restoredDraftA = '<main><h1>Restored draft A</h1></main>';
  const serverBaselineB = '<main><h1>Server baseline B</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft: restoredDraftA,
      serverDraft: serverBaselineB,
    });

    // Restore A over server B while marker write fails.
    environment.indexedDB.failStoreWrite(storageName, 'custom', new Error('Custom store unavailable'));
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active !== replaced &&
          active.status === 'Saved' &&
          active.text.toString() === restoredDraftA &&
          reconstructPersistedSource(environment, storageName) === restoredDraftA
        );
      },
      subscribe,
      'draft A restored over server B without marker',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);
    assert.equal(environment.indexedDB.readStoreValue(storageName, 'custom', RESTORED_BACKUP_CUSTOM_KEY), undefined);

    // Intentionally undo A back to B and wait for the revert to persist and save.
    await currentDocument(host, INDEX_FILE, WORKSPACE).history.step('undo');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active.status === 'Saved' &&
          active.text.toString() === serverBaselineB &&
          environment.server.sourceOf(INDEX_FILE, WORKSPACE) === serverBaselineB &&
          reconstructPersistedSource(environment, storageName) === serverBaselineB
        );
      },
      subscribe,
      'undo reverted back to baseline B and saved',
    );

    // Reopen: matching the saved baseline digest must NOT replay A over the intentional revert B.
    host.close();
    environment.indexedDB.failStoreWrite(storageName, 'custom', undefined);

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
        },
        reopenedSubscribe,
        'reopen asked instead of overwriting intentional undo B with A',
      );
      const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.equal(prompted.text.toString(), serverBaselineB);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverBaselineB);
      assert.deepEqual(prompted.replacement, { localSource: restoredDraftA, serverSource: serverBaselineB });
      assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);

      // Choosing Load latest preserves the intentional revert B and retires the backup permanently.
      prompted.resolveReplacedDraft('latest');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== prompted &&
            active.status === 'Saved' &&
            active.text.toString() === serverBaselineB &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'load latest kept intentional undo B and cleared backup',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverBaselineB);
    } finally {
      reopenedHost.close();
    }

    // Reopen once more to confirm B stays saved with no prompt or stale replay.
    const verifiedHost = new DocumentHost();
    const verifiedSubscribe = subscribeHostAndServer(verifiedHost, environment.server, environment.indexedDB);
    try {
      verifiedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(() => verifiedHost.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', verifiedSubscribe, 'final reopen stayed on B');
      assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).text.toString(), serverBaselineB);
      assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).replacement, undefined);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverBaselineB);
    } finally {
      verifiedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

test('saving an empty server baseline again after a failed marker write asks on reopen and honors Keep my changes', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const restoredDraftA = '<main><h1>Restored draft A</h1></main>';
  const emptyBaselineB = '';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft: restoredDraftA,
      serverDraft: emptyBaselineB,
    });

    environment.indexedDB.failStoreWrite(storageName, 'custom', new Error('Custom store unavailable'));
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active !== replaced &&
          active.status === 'Saved' &&
          active.text.toString() === restoredDraftA &&
          reconstructPersistedSource(environment, storageName) === restoredDraftA
        );
      },
      subscribe,
      'draft A restored over empty baseline without marker',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Explicitly save the empty baseline again.
    currentDocument(host, INDEX_FILE, WORKSPACE).replaceSource(emptyBaselineB);
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active.status === 'Saved' &&
          active.text.toString() === emptyBaselineB &&
          environment.server.sourceOf(INDEX_FILE, WORKSPACE) === emptyBaselineB &&
          reconstructPersistedSource(environment, storageName) === emptyBaselineB
        );
      },
      subscribe,
      'empty baseline saved again without marker',
    );

    host.close();
    environment.indexedDB.failStoreWrite(storageName, 'custom', undefined);

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
        },
        reopenedSubscribe,
        'reopen asked instead of replaying A over saved empty baseline',
      );
      const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.equal(prompted.text.toString(), emptyBaselineB);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), emptyBaselineB);
      assert.deepEqual(prompted.replacement, { localSource: restoredDraftA, serverSource: emptyBaselineB });

      // Choosing Keep my changes explicitly restores A over the empty baseline and retires the backup.
      prompted.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== prompted &&
            active.status === 'Saved' &&
            active.text.toString() === restoredDraftA &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'explicit keep restored A over empty baseline and retired backup',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), restoredDraftA);
    } finally {
      reopenedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

test('role refusal over server B followed by distinct server epoch C offers backup A for Keep, Load latest, Copy, and reload', async () => {
  for (const choice of ['keep', 'latest'] as const) {
    const environment = installBrowserEnvironment();
    const host = new DocumentHost();
    const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
    const keptDraftA = '<main><h1>Kept draft A</h1></main>';
    const serverBaselineB = '<main><h1>Server baseline B</h1></main>';
    const serverEpochC = '<main><h1>Server epoch C</h1></main>';
    try {
      const replaced = await triggerReplacedDraft(environment, host, {
        file: INDEX_FILE,
        workspaceId: WORKSPACE,
        keptDraft: keptDraftA,
        serverDraft: serverBaselineB,
      });

      // Client role refuses restoring A over server B, leaving unchanged baseline B in normal storage and backup A in recovery storage.
      setEditorRole('client');
      replaced.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = host.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== replaced &&
            active.status === 'Needs attention' &&
            active.replacement?.localSource === keptDraftA &&
            reconstructPersistedSource(environment, storageName) === serverBaselineB
          );
        },
        subscribeHostAndServer(host, environment.server, environment.indexedDB),
        `role refusal retained backup A over baseline B (${choice})`,
      );
      host.close();

      // Server moves to epoch-3 with distinct C before admin reopens.
      setEditorRole('admin');
      environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', serverEpochC);

      // First reopen without deciding: must offer A vs C (never B vs C) and Copy must return A.
      const firstAdminHost = new DocumentHost();
      const firstSubscribe = subscribeHostAndServer(firstAdminHost, environment.server, environment.indexedDB);
      try {
        firstAdminHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => {
            const active = firstAdminHost.current(INDEX_FILE, WORKSPACE);
            return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
          },
          firstSubscribe,
          `first admin reopen offered A vs C (${choice})`,
        );
        const firstPrompt = currentDocument(firstAdminHost, INDEX_FILE, WORKSPACE);
        assert.deepEqual(firstPrompt.replacement, { localSource: keptDraftA, serverSource: serverEpochC });
        assert.equal(firstPrompt.draftSource(), keptDraftA);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverEpochC);
        assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);
      } finally {
        firstAdminHost.close();
      }

      // Reload without deciding: backup A stays intact and the same A vs C prompt returns.
      const adminHost = new DocumentHost();
      const adminSubscribe = subscribeHostAndServer(adminHost, environment.server, environment.indexedDB);
      try {
        adminHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => {
            const active = adminHost.current(INDEX_FILE, WORKSPACE);
            return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
          },
          adminSubscribe,
          `reloaded admin host offered A vs C (${choice})`,
        );
        const prompted = currentDocument(adminHost, INDEX_FILE, WORKSPACE);
        assert.deepEqual(prompted.replacement, { localSource: keptDraftA, serverSource: serverEpochC });
        assert.equal(prompted.draftSource(), keptDraftA);

        const expectedFinal = choice === 'keep' ? keptDraftA : serverEpochC;
        prompted.resolveReplacedDraft(choice);
        await waitForState(
          () => {
            const active = adminHost.current(INDEX_FILE, WORKSPACE);
            return (
              active !== undefined &&
              active !== prompted &&
              active.status === 'Saved' &&
              active.text.toString() === expectedFinal &&
              reconstructPersistedSource(environment, storageName) === expectedFinal &&
              environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
            );
          },
          adminSubscribe,
          `choice ${choice} resolved A vs C cleanly and retired backup`,
        );
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), expectedFinal);
        assert.equal(reconstructPersistedSource(environment, storageName), expectedFinal);
      } finally {
        adminHost.close();
      }

      // Subsequent reopen stays on the chosen version with no spurious prompt for obsolete baseline B.
      const verifiedHost = new DocumentHost();
      const verifiedSubscribe = subscribeHostAndServer(verifiedHost, environment.server, environment.indexedDB);
      try {
        const expectedFinal = choice === 'keep' ? keptDraftA : serverEpochC;
        verifiedHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => verifiedHost.current(INDEX_FILE, WORKSPACE)?.status === 'Saved',
          verifiedSubscribe,
          `subsequent reopen stayed on ${choice} result`,
        );
        assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).text.toString(), expectedFinal);
        assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).replacement, undefined);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), expectedFinal);
      } finally {
        verifiedHost.close();
      }
    } finally {
      setEditorRole('admin');
      host.close();
      environment.restore();
    }
  }
});

test('interruption mid-Keep after role refusal and epoch C still preserves backup A across epoch D', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const keptDraftA = '<main><h1>Kept draft A</h1></main>';
  const serverBaselineB = '<main><h1>Server baseline B</h1></main>';
  const serverEpochC = '<main><h1>Server epoch C</h1></main>';
  const serverEpochD = '<main><h1>Server epoch D</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft: keptDraftA,
      serverDraft: serverBaselineB,
    });

    setEditorRole('client');
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active !== replaced &&
          active.status === 'Needs attention' &&
          reconstructPersistedSource(environment, storageName) === serverBaselineB
        );
      },
      subscribeHostAndServer(host, environment.server, environment.indexedDB),
      'role refusal over baseline B',
    );
    host.close();

    setEditorRole('admin');
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', serverEpochC);

    const adminHost = new DocumentHost();
    const adminSubscribe = subscribeHostAndServer(adminHost, environment.server, environment.indexedDB);
    try {
      adminHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(() => adminHost.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined, adminSubscribe, 'admin offered A vs C');
      const prompted = currentDocument(adminHost, INDEX_FILE, WORKSPACE);
      assert.deepEqual(prompted.replacement, { localSource: keptDraftA, serverSource: serverEpochC });
      assert.equal(prompted.draftSource(), keptDraftA);

      // Interrupt Keep while offline after local storage resets, then advance the server to epoch-4 D.
      environment.server.offline = true;
      prompted.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = adminHost.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active !== prompted && active.draftSource() === keptDraftA;
        },
        adminSubscribe,
        'interrupted offline after Keep A on epoch-3',
      );
    } finally {
      adminHost.close();
    }

    environment.server.offline = false;
    environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-4', serverEpochD);

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => reopenedHost.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined,
        reopenedSubscribe,
        'reopen after interruption asked A vs D',
      );
      const promptedD = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.deepEqual(promptedD.replacement, { localSource: keptDraftA, serverSource: serverEpochD });
      assert.equal(promptedD.draftSource(), keptDraftA);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), serverEpochD);

      promptedD.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== promptedD &&
            active.status === 'Saved' &&
            active.text.toString() === keptDraftA &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'final Keep restored A onto epoch-4 D and retired backup',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), keptDraftA);
    } finally {
      reopenedHost.close();
    }
  } finally {
    setEditorRole('admin');
    host.close();
    environment.restore();
  }
});

test('three-way difference after role refusal and persisted collaborator change preserves every unseen version serially', async () => {
  for (const firstChoice of ['keep', 'latest'] as const) {
    const environment = installBrowserEnvironment();
    const host = new DocumentHost();
    const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
    const keptDraftA = '<main><h1>Kept draft A</h1></main>';
    const serverInitialB = '<main><h1>Server initial B</h1></main>';
    const collaboratorB2 = '<main><h1>Collaborator persisted B2</h1></main>';
    const serverEpochC = '<main><h1>Server epoch C</h1></main>';
    try {
      const replaced = await triggerReplacedDraft(environment, host, {
        file: INDEX_FILE,
        workspaceId: WORKSPACE,
        keptDraft: keptDraftA,
        serverDraft: serverInitialB,
      });

      // Role refuses A over B, then collaborator changes epoch-2 to B2 and a reopen persists B2 to IndexedDB.
      setEditorRole('client');
      replaced.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = host.current(INDEX_FILE, WORKSPACE);
          return active !== undefined && active !== replaced && active.replacement?.localSource === keptDraftA;
        },
        subscribeHostAndServer(host, environment.server, environment.indexedDB),
        `role refusal retained A (${firstChoice})`,
      );
      host.close();

      environment.server.collaboratorEdit(INDEX_FILE, WORKSPACE, collaboratorB2);
      const persistHost = new DocumentHost();
      const persistSubscribe = subscribeHostAndServer(persistHost, environment.server, environment.indexedDB);
      try {
        persistHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () =>
            persistHost.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined && reconstructPersistedSource(environment, storageName) === collaboratorB2,
          persistSubscribe,
          `collaborator B2 persisted on epoch-2 (${firstChoice})`,
        );
      } finally {
        persistHost.close();
      }

      // Server replaces epoch-2 with distinct epoch-3 C: B2, A, and C are all distinct.
      setEditorRole('admin');
      environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', serverEpochC);

      const adminHost = new DocumentHost();
      const adminSubscribe = subscribeHostAndServer(adminHost, environment.server, environment.indexedDB);
      try {
        adminHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => {
            const active = adminHost.current(INDEX_FILE, WORKSPACE);
            return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
          },
          adminSubscribe,
          `first prompt presented B2 vs C (${firstChoice})`,
        );
        const firstPrompt = currentDocument(adminHost, INDEX_FILE, WORKSPACE);
        assert.deepEqual(firstPrompt.replacement, { localSource: collaboratorB2, serverSource: serverEpochC });
        assert.equal(firstPrompt.draftSource(), collaboratorB2);

        const expectedSecondServer = firstChoice === 'keep' ? collaboratorB2 : serverEpochC;
        firstPrompt.resolveReplacedDraft(firstChoice);
        await waitForState(
          () => {
            const active = adminHost.current(INDEX_FILE, WORKSPACE);
            return (
              active !== undefined &&
              active !== firstPrompt &&
              active.status === 'Needs attention' &&
              active.replacement?.localSource === keptDraftA &&
              active.replacement.serverSource === expectedSecondServer
            );
          },
          adminSubscribe,
          `second prompt preserved A against ${firstChoice} result`,
        );
        const secondPrompt = currentDocument(adminHost, INDEX_FILE, WORKSPACE);
        assert.equal(secondPrompt.draftSource(), keptDraftA);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), expectedSecondServer);
      } finally {
        adminHost.close();
      }

      // Reloading before answering the second prompt still preserves A and presents the same A vs server choice.
      const reloadHost = new DocumentHost();
      const reloadSubscribe = subscribeHostAndServer(reloadHost, environment.server, environment.indexedDB);
      try {
        const expectedSecondServer = firstChoice === 'keep' ? collaboratorB2 : serverEpochC;
        reloadHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => {
            const active = reloadHost.current(INDEX_FILE, WORKSPACE);
            return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
          },
          reloadSubscribe,
          `reload kept second prompt for A (${firstChoice})`,
        );
        const reloadedPrompt = currentDocument(reloadHost, INDEX_FILE, WORKSPACE);
        assert.deepEqual(reloadedPrompt.replacement, { localSource: keptDraftA, serverSource: expectedSecondServer });
        assert.equal(reloadedPrompt.draftSource(), keptDraftA);

        // Resolving the second prompt (Keep for latest-first, Latest for keep-first) lands cleanly on the chosen version.
        const secondChoice = firstChoice === 'keep' ? 'latest' : 'keep';
        const expectedFinal = secondChoice === 'keep' ? keptDraftA : expectedSecondServer;
        reloadedPrompt.resolveReplacedDraft(secondChoice);
        await waitForState(
          () => {
            const active = reloadHost.current(INDEX_FILE, WORKSPACE);
            return (
              active !== undefined &&
              active !== reloadedPrompt &&
              active.status === 'Saved' &&
              active.text.toString() === expectedFinal &&
              reconstructPersistedSource(environment, storageName) === expectedFinal &&
              environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
            );
          },
          reloadSubscribe,
          `second prompt ${secondChoice} completed and retired all backups`,
        );
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), expectedFinal);
        assert.equal(reconstructPersistedSource(environment, storageName), expectedFinal);
      } finally {
        reloadHost.close();
      }
    } finally {
      setEditorRole('admin');
      host.close();
      environment.restore();
    }
  }
});

test('offline undo back to baseline B after marker failure never uploads B and honors both Load latest and Keep on same epoch', async () => {
  for (const choice of ['latest', 'keep'] as const) {
    const environment = installBrowserEnvironment();
    const host = new DocumentHost();
    const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
    const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
    const restoredDraftA = '<main><h1>Restored draft A</h1></main>';
    const serverBaselineB = '<main><h1>Server baseline B</h1></main>';
    try {
      const replaced = await triggerReplacedDraft(environment, host, {
        file: INDEX_FILE,
        workspaceId: WORKSPACE,
        keptDraft: restoredDraftA,
        serverDraft: serverBaselineB,
      });

      // Restore A over baseline B while custom-store marker writes fail so backup A stays pending without a marker.
      environment.indexedDB.failStoreWrite(storageName, 'custom', new Error('Custom store unavailable'));
      replaced.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = host.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== replaced &&
            active.status === 'Saved' &&
            active.text.toString() === restoredDraftA &&
            environment.server.sourceOf(INDEX_FILE, WORKSPACE) === restoredDraftA &&
            reconstructPersistedSource(environment, storageName) === restoredDraftA
          );
        },
        subscribe,
        `draft A restored and saved before marker failure (${choice})`,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName)) !== undefined);
      assert.equal(environment.indexedDB.readStoreValue(storageName, 'custom', RESTORED_BACKUP_CUSTOM_KEY), undefined);

      // Go offline and intentionally undo A back to baseline B; server must still hold A.
      environment.server.dropUpdates = true;
      await currentDocument(host, INDEX_FILE, WORKSPACE).history.step('undo');
      await waitForState(
        () => reconstructPersistedSource(environment, storageName) === serverBaselineB,
        subscribe,
        `offline undo B persisted locally (${choice})`,
      );
      assert.equal(currentDocument(host, INDEX_FILE, WORKSPACE).text.toString(), serverBaselineB);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), restoredDraftA);

      // Close host, reconnect network, and restore marker writes before reopening the same epoch.
      host.close();
      environment.indexedDB.failStoreWrite(storageName, 'custom', undefined);
      environment.server.dropUpdates = false;
      const sentBeforeReopen = environment.server.sentMessages.length;

      // First reopen without deciding: must present offline B against server-only A without uploading B.
      const firstReopenHost = new DocumentHost();
      const firstReopenSubscribe = subscribeHostAndServer(firstReopenHost, environment.server, environment.indexedDB);
      try {
        firstReopenHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => {
            const active = firstReopenHost.current(INDEX_FILE, WORKSPACE);
            return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
          },
          firstReopenSubscribe,
          `first same-epoch reopen presented offline B vs server A (${choice})`,
        );
        const firstPrompt = currentDocument(firstReopenHost, INDEX_FILE, WORKSPACE);
        assert.deepEqual(firstPrompt.replacement, { localSource: serverBaselineB, serverSource: restoredDraftA });
        assert.equal(firstPrompt.draftSource(), serverBaselineB);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), restoredDraftA);
        assert.deepEqual(
          environment.server.sentMessages.slice(sentBeforeReopen).filter((entry) => entry.message['type'] === 'update'),
          [],
          'Offline undo B must never be uploaded on initial reopen',
        );
      } finally {
        firstReopenHost.close();
      }

      // Reload without deciding and resolve through actual recovery: still must not upload B before decision.
      const reopenedHost = new DocumentHost();
      const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
      try {
        reopenedHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => {
            const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
            return active !== undefined && active.status === 'Needs attention' && active.replacement !== undefined;
          },
          reopenedSubscribe,
          `same-epoch reopen presented offline B vs server A (${choice})`,
        );
        const prompted = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
        assert.deepEqual(prompted.replacement, { localSource: serverBaselineB, serverSource: restoredDraftA });
        assert.equal(prompted.draftSource(), serverBaselineB);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), restoredDraftA);
        assert.deepEqual(
          environment.server.sentMessages.slice(sentBeforeReopen).filter((entry) => entry.message['type'] === 'update'),
          [],
          'Offline undo B must never be uploaded before the user decides',
        );

        const sentBeforeChoice = environment.server.sentMessages.length;
        const expectedFinal = choice === 'keep' ? serverBaselineB : restoredDraftA;
        prompted.resolveReplacedDraft(choice);
        await waitForState(
          () => {
            const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
            return (
              active !== undefined &&
              active !== prompted &&
              active.status === 'Saved' &&
              active.text.toString() === expectedFinal &&
              reconstructPersistedSource(environment, storageName) === expectedFinal &&
              environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
            );
          },
          reopenedSubscribe,
          `choice ${choice} completed recovery and cleared backup`,
        );
        if (choice === 'latest') {
          assert.deepEqual(
            environment.server.sentMessages.slice(sentBeforeChoice).filter((entry) => entry.message['type'] === 'update'),
            [],
            'Load latest must reset to fresh server state without ever sending offline undo B',
          );
        }
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), expectedFinal);
        assert.equal(reconstructPersistedSource(environment, storageName), expectedFinal);
      } finally {
        reopenedHost.close();
      }

      // Subsequent reopen stays cleanly on the chosen version with no prompt and no stale replay.
      const verifiedHost = new DocumentHost();
      const verifiedSubscribe = subscribeHostAndServer(verifiedHost, environment.server, environment.indexedDB);
      try {
        const expectedFinal = choice === 'keep' ? serverBaselineB : restoredDraftA;
        verifiedHost.open(INDEX_FILE, WORKSPACE);
        await waitForState(
          () => verifiedHost.current(INDEX_FILE, WORKSPACE)?.status === 'Saved',
          verifiedSubscribe,
          `subsequent reopen stayed on ${choice} result`,
        );
        assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).text.toString(), expectedFinal);
        assert.equal(currentDocument(verifiedHost, INDEX_FILE, WORKSPACE).replacement, undefined);
        assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), expectedFinal);
      } finally {
        verifiedHost.close();
      }
    } finally {
      host.close();
      environment.restore();
    }
  }
});

test('same-epoch offline undo plus collaborator edit C never sends B, survives delete failure, and serially offers backup A', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const restoredDraftA = '<main><h1>Restored draft A</h1></main>';
  const serverBaselineB = '<main><h1>Server baseline B</h1></main>';
  const collaboratorC = '<main><h1>Collaborator edit C</h1></main>';
  try {
    const replaced = await triggerReplacedDraft(environment, host, {
      file: INDEX_FILE,
      workspaceId: WORKSPACE,
      keptDraft: restoredDraftA,
      serverDraft: serverBaselineB,
    });

    environment.indexedDB.failStoreWrite(storageName, 'custom', new Error('Custom store unavailable'));
    replaced.resolveReplacedDraft('keep');
    await waitForState(
      () => {
        const active = host.current(INDEX_FILE, WORKSPACE);
        return (
          active !== undefined &&
          active !== replaced &&
          active.status === 'Saved' &&
          active.text.toString() === restoredDraftA &&
          reconstructPersistedSource(environment, storageName) === restoredDraftA
        );
      },
      subscribe,
      'draft A restored without marker',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Offline undo to B while a collaborator updates the same epoch on the server to C.
    environment.server.dropUpdates = true;
    await currentDocument(host, INDEX_FILE, WORKSPACE).history.step('undo');
    await waitForState(() => reconstructPersistedSource(environment, storageName) === serverBaselineB, subscribe, 'offline undo B persisted');
    host.close();

    environment.indexedDB.failStoreWrite(storageName, 'custom', undefined);
    environment.server.dropUpdates = false;
    environment.server.collaboratorEdit(INDEX_FILE, WORKSPACE, collaboratorC);
    const sentBeforeReopen = environment.server.sentMessages.length;

    const reopenedHost = new DocumentHost();
    const reopenedSubscribe = subscribeHostAndServer(reopenedHost, environment.server, environment.indexedDB);
    try {
      reopenedHost.open(INDEX_FILE, WORKSPACE);
      await waitForState(
        () => reopenedHost.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined,
        reopenedSubscribe,
        'reopen offered offline B against server-only C',
      );
      const firstPrompt = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.deepEqual(firstPrompt.replacement, { localSource: serverBaselineB, serverSource: collaboratorC });
      assert.equal(firstPrompt.draftSource(), serverBaselineB);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), collaboratorC);
      assert.deepEqual(
        environment.server.sentMessages.slice(sentBeforeReopen).filter((entry) => entry.message['type'] === 'update'),
        [],
        'Offline undo B must not be uploaded before decision',
      );

      // Fail local storage deletion during Load latest: B must stay blocked and never leak on retry.
      environment.indexedDB.failDelete(storageName, new Error('Delete blocked'));
      firstPrompt.resolveReplacedDraft('latest');
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(environment.indexedDB.hasDatabase(storageName), true);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), collaboratorC);

      // Clear delete failure and choose Load latest: wipes B without uploading it, then presents preserved backup A vs C.
      environment.indexedDB.failDelete(storageName, undefined);
      firstPrompt.resolveReplacedDraft('latest');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== firstPrompt &&
            active.status === 'Needs attention' &&
            active.replacement?.localSource === restoredDraftA &&
            active.replacement.serverSource === collaboratorC
          );
        },
        reopenedSubscribe,
        'after discarding offline B, preserved backup A was presented against C',
      );
      assert.deepEqual(
        environment.server.sentMessages.slice(sentBeforeReopen).filter((entry) => entry.message['type'] === 'update'),
        [],
        'Discarding offline B must never send B to the server',
      );
      const secondPrompt = currentDocument(reopenedHost, INDEX_FILE, WORKSPACE);
      assert.equal(secondPrompt.draftSource(), restoredDraftA);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), collaboratorC);

      // Explicitly choosing Keep on the second prompt restores A onto C and retires all backups.
      secondPrompt.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const active = reopenedHost.current(INDEX_FILE, WORKSPACE);
          return (
            active !== undefined &&
            active !== secondPrompt &&
            active.status === 'Saved' &&
            active.text.toString() === restoredDraftA &&
            environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName) === undefined
          );
        },
        reopenedSubscribe,
        'second prompt Keep restored A onto C and retired backup',
      );
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), restoredDraftA);
    } finally {
      reopenedHost.close();
    }
  } finally {
    host.close();
    environment.restore();
  }
});

/** Check the prompt before and after a reload so a decision cannot discard an unseen draft or silently upload it. */
async function verifyPreservedDraft(
  environment: BrowserEnvironment,
  host: DocumentHost,
  expected: { readonly localSource: string; readonly serverSource: string },
) {
  const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  for (const phase of ['after choice', 'after reload'] as const) {
    const sentBeforeReload = environment.server.sentMessages.length;
    if (phase === 'after reload') {
      host.open(INDEX_FILE, WORKSPACE);
    }
    await waitForState(
      () => host.current(INDEX_FILE, WORKSPACE)?.replacement?.localSource === expected.localSource,
      subscribe,
      `preserved draft offered ${phase}`,
    );
    const active = currentDocument(host, INDEX_FILE, WORKSPACE);
    assert.deepEqual(active.replacement, expected);
    assert.equal(active.draftSource(), expected.localSource);
    assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), expected.serverSource);
    const backup = parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName));
    assert.equal(backup?.source, expected.localSource);
    assert.equal(backup?.requireConfirmation, true);
    if (phase === 'after reload') {
      assert.deepEqual(
        environment.server.sentMessages.slice(sentBeforeReload).filter((entry) => entry.message['type'] === 'update'),
        [],
      );
    }
  }
  currentDocument(host, INDEX_FILE, WORKSPACE).resolveReplacedDraft('keep');
  await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'preserved version restored after reload');
  assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), expected.localSource);
  assert.equal(reconstructPersistedSource(environment, storageName), expected.localSource);
  assert.equal(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName), undefined);
}

for (const choice of ['keep', 'latest'] as const) {
  test(`offline undo before the first save survives ${choice} on a new epoch`, async () => {
    const environment = installBrowserEnvironment();
    const host = new DocumentHost();
    const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
    const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
    const draft = '<h1>Draft A</h1>';
    const baseline = '<h1>Baseline B</h1>';
    const replacement = '<h1>Replacement C</h1>';
    try {
      const conflict = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft: draft, serverDraft: baseline });
      const markerFailure = new Error('Marker unavailable');
      environment.indexedDB.failStoreWrite(storageName, 'custom', markerFailure);
      environment.server.dropUpdates = true;
      conflict.resolveReplacedDraft('keep');
      await waitForState(() => environment.indexedDB.lastStorageFailure === markerFailure, subscribe, 'marker failed before server confirmation');
      assert.equal(reconstructPersistedSource(environment, storageName), draft);
      const restored = currentDocument(host, INDEX_FILE, WORKSPACE);
      assert.equal(restored.status, 'Saving');
      await restored.history.step('undo');
      await waitForState(() => reconstructPersistedSource(environment, storageName) === baseline, subscribe, 'offline undo persisted');
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), baseline);
      host.close();

      environment.indexedDB.failStoreWrite(storageName, 'custom', undefined);
      environment.server.dropUpdates = false;
      environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', replacement);
      const sentBeforeReopen = environment.server.sentMessages.length;
      const reopened = host.open(INDEX_FILE, WORKSPACE);
      await waitForState(() => reopened.replacement !== undefined, subscribe, 'unconfirmed draft offered against C');
      assert.deepEqual(reopened.replacement, { localSource: draft, serverSource: replacement });
      assert.deepEqual(
        environment.server.sentMessages.slice(sentBeforeReopen).filter((entry) => entry.message['type'] === 'update'),
        [],
      );
      reopened.resolveReplacedDraft(choice);
      await verifyPreservedDraft(environment, host, { localSource: baseline, serverSource: choice === 'keep' ? draft : replacement });
    } finally {
      host.close();
      environment.restore();
    }
  });

  test(`a promoted backup survives ${choice} on reconnect before the server acknowledges the kept edit`, async () => {
    const environment = installBrowserEnvironment();
    const host = new DocumentHost();
    const subscribe = subscribeHostAndServer(host, environment.server, environment.indexedDB);
    const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
    const draft = '<h1>Draft A</h1>';
    const local = '<h1>Local B2</h1>';
    const replacement = '<h1>Replacement C</h1>';
    const next = '<h1>Replacement D</h1>';
    try {
      // Seed the outstanding A alongside a distinct persisted B2. Keep B2 on C, then lose only its acknowledgement.
      environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-2', '<h1>Baseline B</h1>');
      const initial = host.open(INDEX_FILE, WORKSPACE);
      await waitForState(() => initial.status === 'Saved', subscribe, 'baseline saved');
      environment.server.dropUpdates = true;
      initial.replaceSource(local);
      await waitForState(() => reconstructPersistedSource(environment, storageName) === local, subscribe, 'B2 persisted');
      host.close();
      environment.server.dropUpdates = false;
      environment.indexedDB.writeStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName, backupFixture({ source: draft }));
      environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', replacement);
      const conflict = host.open(INDEX_FILE, WORKSPACE);
      await waitForState(() => conflict.replacement !== undefined, subscribe, 'B2 offered against C');
      assert.deepEqual(conflict.replacement, { localSource: local, serverSource: replacement });
      environment.server.dropSaveAcknowledgements = true;
      conflict.resolveReplacedDraft('keep');
      await waitForState(
        () => {
          const backup = parseDraftRecoveryBackup(environment.indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName));
          return backup?.source === draft && backup.requireConfirmation === true;
        },
        // The store emits during the write. Wait for the document to observe the committed promotion.
        (listener) => host.subscribe(listener),
        'A promoted while B2 awaits acknowledgement',
      );
      const active = currentDocument(host, INDEX_FILE, WORKSPACE);
      assert.equal(active.status, 'Saving');
      assert.equal(active.replacement, undefined);
      assert.equal(environment.server.sourceOf(INDEX_FILE, WORKSPACE), local);

      environment.server.dropSaveAcknowledgements = false;
      environment.server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-4', next);
      const sentBeforeReconnect = environment.server.sentMessages.length;
      active.retrySave();
      await waitForState(() => active.replacement !== undefined, subscribe, 'B2 offered against D without reopening');
      assert.deepEqual(active.replacement, { localSource: local, serverSource: next });
      assert.deepEqual(
        environment.server.sentMessages.slice(sentBeforeReconnect).filter((entry) => entry.message['type'] === 'update'),
        [],
      );
      active.resolveReplacedDraft(choice);
      await verifyPreservedDraft(environment, host, { localSource: draft, serverSource: choice === 'keep' ? local : next });
    } finally {
      host.close();
      environment.restore();
    }
  });
}

function assertRecoveryRetry(host: DocumentHost) {
  const active = currentDocument(host, INDEX_FILE, WORKSPACE);
  assert.equal(active.status, 'Needs attention');
  assert.equal(active.ready, false);
  assert.equal(active.replacement, undefined);
  assert.deepEqual(active.attention.flatMap(causeActions), ['retry']);
  const unexpectedChoice = () => assert.fail('Recovery cannot offer draft choices before checking storage');
  const entries = attentionEntries(active.attention, studioTranslate, {
    retry: () => active.retrySave(),
    keepDraft: unexpectedChoice,
    loadLatest: unexpectedChoice,
    copyDraft: unexpectedChoice,
  });
  const retry = entries.find((entry) => entry.kind === 'item');
  assert.ok(retry);
  assert.equal(retry.label, studioTranslate('ui.retry'));
  return retry.onSelect;
}

for (const failure of ['read', 'promotion'] as const) {
  test(`a failed recovery ${failure} pauses replay and preserves A when keeping offline B2 on epoch D`, async () => {
    const environment = installBrowserEnvironment();
    const host = new DocumentHost();
    const { indexedDB, server } = environment;
    const subscribe = subscribeHostAndServer(host, server, indexedDB);
    const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
    const draft = backupFixture({ source: '<h1>Draft A</h1>' });
    const local = '<h1>Offline B2</h1>';
    const replacement = '<h1>Replacement D</h1>';
    try {
      server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-2', '<h1>Baseline B</h1>');
      const initial = host.open(INDEX_FILE, WORKSPACE);
      await waitForState(() => initial.status === 'Saved', subscribe, 'baseline saved');
      server.dropUpdates = true;
      initial.replaceSource(local);
      await waitForState(() => reconstructPersistedSource(environment, storageName) === local, subscribe, 'offline B2 persisted');
      host.close();
      server.dropUpdates = false;

      // A completed B2 restoration can still have A waiting behind it until the promotion commits.
      const stored = failure === 'read' ? draft : buildDraftRecoveryBackup(backupFixture({ id: 'restored', source: local }), [draft]);
      await writeDraftRecoveryBackup(stored);
      if (failure === 'read') {
        indexedDB.failOpen(DRAFT_RECOVERY_DATABASE, new Error('Recovery database unavailable'));
      } else {
        indexedDB.failStoreWrite(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, new Error('Promotion failed'));
      }
      server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-4', replacement);
      const sentBeforeOpen = server.sentMessages.length;
      const reopened = host.open(INDEX_FILE, WORKSPACE);
      await waitForState(() => reopened.status === 'Needs attention', subscribe, 'recovery paused');
      const retry = assertRecoveryRetry(host);
      assert.equal(reopened.draftSource(), local);
      assert.deepEqual(indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName), stored);
      assert.equal(reconstructPersistedSource(environment, storageName), local);

      indexedDB.failOpen(DRAFT_RECOVERY_DATABASE, undefined);
      indexedDB.failStoreWrite(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, undefined);
      retry();
      await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.replacement !== undefined, subscribe, 'retry offered B2 against D');
      const conflict = currentDocument(host, INDEX_FILE, WORKSPACE);
      assert.deepEqual(conflict.replacement, { localSource: local, serverSource: replacement });
      assert.deepEqual(
        server.sentMessages.slice(sentBeforeOpen).filter((entry) => entry.message['type'] === 'update'),
        [],
      );
      conflict.resolveReplacedDraft('keep');
      await verifyPreservedDraft(environment, host, { localSource: draft.source, serverSource: local });
    } finally {
      host.close();
      environment.restore();
    }
  });
}

test('a failed dismissal during automatic adoption of a refused draft offers retry without replaying the old baseline', async () => {
  const environment = installBrowserEnvironment();
  const host = new DocumentHost();
  const { indexedDB, server } = environment;
  const subscribe = subscribeHostAndServer(host, server, indexedDB);
  const storageName = documentStorageName(environment.origin, INDEX_FILE, WORKSPACE);
  const draft = '<main><h1>Draft A</h1></main>';
  const baseline = '<main><h1>Baseline B</h1></main>';
  const readBackup = () => parseDraftRecoveryBackup(indexedDB.readStoreValue(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, storageName));
  try {
    const conflict = await triggerReplacedDraft(environment, host, { file: INDEX_FILE, workspaceId: WORKSPACE, keptDraft: draft, serverDraft: baseline });
    setEditorRole('client');
    conflict.resolveReplacedDraft('keep');
    await waitForState(() => readBackup()?.resolution?.kind === 'refused', subscribe, 'client refusal recorded');
    assert.equal(reconstructPersistedSource(environment, storageName), baseline);
    host.close();
    setEditorRole('admin');

    server.setRoom(INDEX_FILE, WORKSPACE, 'epoch-3', draft);
    const failure = new Error('Dismissal failed');
    indexedDB.failStoreWrite(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, failure);
    const sentBeforeOpen = server.sentMessages.length;
    const reopened = host.open(INDEX_FILE, WORKSPACE);
    await waitForState(() => indexedDB.lastStorageFailure === failure, subscribe, 'automatic dismissal failed');
    await waitForState(() => reopened.status === 'Needs attention', subscribe, 'retry available after failed dismissal');
    const retry = assertRecoveryRetry(host);
    assert.equal(readBackup()?.resolution?.kind, 'refused');
    assert.equal(reconstructPersistedSource(environment, storageName), baseline);

    indexedDB.failStoreWrite(DRAFT_RECOVERY_DATABASE, DRAFT_RECOVERY_STORE, undefined);
    retry();
    await waitForState(() => host.current(INDEX_FILE, WORKSPACE)?.status === 'Saved', subscribe, 'retry adopted the matching draft');
    assert.equal(currentDocument(host, INDEX_FILE, WORKSPACE).text.toString(), draft);
    assert.equal(server.sourceOf(INDEX_FILE, WORKSPACE), draft);
    assert.equal(readBackup(), undefined);
    assert.deepEqual(
      server.sentMessages.slice(sentBeforeOpen).filter((entry) => entry.message['type'] === 'update'),
      [],
    );
  } finally {
    setEditorRole('admin');
    host.close();
    environment.restore();
  }
});
