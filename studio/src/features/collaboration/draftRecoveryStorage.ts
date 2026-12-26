// Durable backup storage for replaced drafts ("Keep my changes").
// Why a separate IndexedDB database: resolving a replaced draft destroys the page's y-indexeddb database so the
// browser can reconnect over the server's new document identity. Storing the kept text in a separate database before
// deleting the old draft protects the person's edits if navigation, tab close, disconnect, or a storage error
// interrupts restoration, and keeps arbitrary user file sizes out of localStorage's small quota.
import * as Y from 'yjs';
import { record } from '../../shared/validation';
import { parseWorkspaceId } from '../../shared/workspaceIdentity';
import { decideReplacedDraft, parseConfirmedDigest, sourceDigest } from './draftReplacement';

export const DRAFT_RECOVERY_DATABASE = 'astro-studio:draft-recovery';
export const DRAFT_RECOVERY_STORE = 'backups';
export const RESTORED_BACKUP_CUSTOM_KEY = 'restored-draft-backup';

const BACKUP_ID_CHARS_MAX = 100;
const STORAGE_NAME_CHARS_MAX = 1000;
const FILE_CHARS_MAX = 500;
const EPOCH_CHARS_MAX = 100;

/** A single preserved draft entry stored inside the durable recovery database. */
export interface DraftRecoveryBackupEntry {
  readonly version: 1;
  readonly id: string;
  readonly storageName: string;
  readonly file: string;
  readonly workspaceId: string | undefined;
  readonly source: string;
  readonly replacedEpoch: string;
  readonly serverSourceDigest: string;
  readonly requireConfirmation?: true;
}

/** A kept replaced draft persisted outside the page's y-indexeddb database while resetting storage. */
export interface DraftRecoveryBackup extends DraftRecoveryBackupEntry {
  /** Additional independently preserved drafts waiting for explicit resolution after this backup is resolved. */
  readonly additionalBackups?: readonly DraftRecoveryBackupEntry[];
  /** Only the primary draft can have a recorded outcome. Promoting a different draft starts a new decision. */
  readonly resolution?: { readonly kind: 'refused'; readonly epoch: string } | { readonly kind: 'dismissed' };
}

export interface BackupRecoveryInput {
  readonly storageName: string;
  readonly file: string;
  readonly workspaceId: string | undefined;
  readonly backup: DraftRecoveryBackup | undefined;
  readonly localEpoch: string;
  readonly localSource: string;
  readonly restoredBackupId: string | undefined;
  readonly localPersistenceSynced: boolean;
}

/** What a freshly opened document should do with a durable backup found in browser storage. */
export type BackupRecoveryDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'restore'; readonly backup: DraftRecoveryBackup }
  | { readonly kind: 'ask'; readonly backup: DraftRecoveryBackup }
  | { readonly kind: 'retire'; readonly backupId: string }
  | { readonly kind: 'keep-waiting' };

export interface ReplacedDraftWithBackupInput {
  readonly localSource: string;
  readonly localEpoch: string;
  readonly backup: DraftRecoveryBackup | undefined;
  readonly serverSource: string;
  readonly confirmedDigest: string | undefined;
}

/** What a browser does on an epoch mismatch when a pending recovery backup may also exist. */
export type ReplacedDraftWithBackupDecision =
  | { readonly kind: 'adopt' }
  | { readonly kind: 'ask'; readonly localSource: string; readonly additionalBackups: readonly DraftRecoveryBackupEntry[] };

export interface SameEpochRecoveryInput {
  readonly pendingKind: 'restore' | 'ask' | 'keep-waiting';
  readonly backup: DraftRecoveryBackup;
  readonly hadLocalEpoch: boolean;
  readonly localSource: string;
  readonly serverSource: string;
  readonly serverCoversLocal: boolean;
}

/** What a browser does on a same-epoch sync when a durable recovery backup is still pending. */
export type SameEpochRecoveryDecision =
  | { readonly kind: 'proceed' }
  | { readonly kind: 'restore'; readonly backup: DraftRecoveryBackup }
  | { readonly kind: 'retire'; readonly backup: DraftRecoveryBackup }
  | {
      readonly kind: 'ask';
      readonly localSource: string;
      readonly serverSource: string;
      readonly backup: DraftRecoveryBackup;
      readonly additionalBackups: readonly DraftRecoveryBackupEntry[];
      /** True when normal storage holds unsent local Yjs changes that "Load the latest" must wipe rather than keep. */
      readonly resetStorageOnLatest: boolean;
    };

/** Returns a flat leaf backup entry marked for explicit confirmation before it can ever overwrite server text. */
export function asConfirmationBackupEntry(entry: DraftRecoveryBackupEntry): DraftRecoveryBackupEntry {
  return {
    version: 1,
    id: entry.id,
    storageName: entry.storageName,
    file: entry.file,
    workspaceId: entry.workspaceId,
    source: entry.source,
    replacedEpoch: entry.replacedEpoch,
    serverSourceDigest: entry.serverSourceDigest,
    requireConfirmation: true,
  };
}

/** Builds a backup record carrying deduplicated additional unseen drafts marked for explicit confirmation. */
export function buildDraftRecoveryBackup(primary: DraftRecoveryBackupEntry, additional: readonly DraftRecoveryBackupEntry[]): DraftRecoveryBackup {
  const base = stripAdditionalBackups(primary);
  const filtered = filterBackupEntriesExcluding(additional, [base.source]).map(asConfirmationBackupEntry);
  if (filtered.length === 0) {
    return base;
  }
  return { ...base, additionalBackups: filtered };
}

/** Collects every distinct leaf backup entry from `backup` whose source is not listed in `excludedSources`. */
export function collectDistinctBackupEntries(backup: DraftRecoveryBackup, excludedSources: readonly string[]): readonly DraftRecoveryBackupEntry[] {
  const allEntries: readonly DraftRecoveryBackupEntry[] = [stripAdditionalBackups(backup), ...(backup.additionalBackups ?? [])];
  return filterBackupEntriesExcluding(allEntries, excludedSources);
}

/** Validates a backup record read back from IndexedDB; anything malformed counts as absent. */
export function parseDraftRecoveryBackup(input: unknown): DraftRecoveryBackup | undefined {
  let entry: Record<string, unknown>;
  try {
    entry = record(input);
  } catch {
    return undefined;
  }
  const base = parseDraftRecoveryBackupEntryRecord(entry);
  if (base === undefined) {
    return undefined;
  }
  const resolution = entry['resolution'];
  if (resolution === undefined) {
    return parseBackupChain(base, entry['additionalBackups']);
  }
  if (typeof resolution !== 'object' || resolution === null || !('kind' in resolution)) {
    return undefined;
  }
  if (resolution.kind === 'dismissed') {
    return entry['additionalBackups'] === undefined ? { ...base, resolution: { kind: 'dismissed' } } : undefined;
  }
  if (resolution.kind !== 'refused' || !('epoch' in resolution)) {
    return undefined;
  }
  const epoch = parseBoundedString(resolution.epoch, EPOCH_CHARS_MAX);
  if (epoch === undefined) {
    return undefined;
  }
  return parseBackupChain({ ...base, resolution: { kind: 'refused', epoch } }, entry['additionalBackups']);
}

function parseBackupChain(base: DraftRecoveryBackup, additionalRaw: unknown): DraftRecoveryBackup | undefined {
  if (additionalRaw === undefined) {
    return base;
  }
  if (!Array.isArray(additionalRaw)) {
    return undefined;
  }
  const additionalBackups: DraftRecoveryBackupEntry[] = [];
  for (let index = 0; index < additionalRaw.length; index++) {
    let nestedRecord: Record<string, unknown>;
    try {
      nestedRecord = record(additionalRaw[index]);
    } catch {
      return undefined;
    }
    if (nestedRecord['additionalBackups'] !== undefined || nestedRecord['resolution'] !== undefined) {
      return undefined;
    }
    const parsed = parseDraftRecoveryBackupEntryRecord(nestedRecord);
    if (parsed === undefined) {
      return undefined;
    }
    if (parsed.storageName !== base.storageName || parsed.file !== base.file || parsed.workspaceId !== base.workspaceId) {
      return undefined;
    }
    additionalBackups.push(parsed);
  }
  if (additionalBackups.length === 0) {
    return base;
  }
  return { ...base, additionalBackups };
}

/** Validates the restored-backup marker stored in a document's normal IndexedDB custom store. */
export function parseRestoredBackupId(input: unknown): string | undefined {
  return parseBoundedString(input, BACKUP_ID_CHARS_MAX);
}

/**
 * Decides whether a durable backup should be restored automatically (only over synced empty normal storage),
 * asked about because normal persistence holds ambiguous state without a restored marker, retained while the
 * old draft is still present, ignored as out-of-scope, or retired.
 */
export function decideBackupRecovery(input: BackupRecoveryInput): BackupRecoveryDecision {
  const { backup } = input;
  if (backup === undefined) {
    return { kind: 'none' };
  }
  if (backup.storageName !== input.storageName || backup.file !== input.file || backup.workspaceId !== input.workspaceId) {
    return { kind: 'none' };
  }
  if (!input.localPersistenceSynced) {
    return { kind: 'ask', backup };
  }
  if (input.restoredBackupId === backup.id) {
    return { kind: 'retire', backupId: backup.id };
  }
  const emptyStorage = input.localEpoch === '' && input.localSource.length === 0;
  if (backup.resolution?.kind === 'dismissed') {
    // A completed reset leaves empty storage. If deletion failed, never replay surviving edits without asking.
    return emptyStorage ? { kind: 'retire', backupId: backup.id } : { kind: 'ask', backup };
  }
  if (emptyStorage) {
    return backup.requireConfirmation === true ? { kind: 'ask', backup } : { kind: 'restore', backup };
  }
  if (input.localSource === backup.source) {
    if (input.localEpoch === '' || input.localEpoch === backup.replacedEpoch) {
      return { kind: 'keep-waiting' };
    }
    return { kind: 'retire', backupId: backup.id };
  }
  // Normal persistence holds content whose relationship to the backup is unknown without a restored marker
  // (for example, an intentional undo or save back to the server baseline after a marker write failed, a
  // collaborator's change, a refused restoration, or subsequent edits including empty edits). Matching the
  // saved server baseline text does not prove restoration never happened, so preserve both versions and ask.
  return { kind: 'ask', backup };
}

/**
 * Decides whether an epoch-mismatched draft can be adopted automatically or must ask, without letting a stale
 * recovery backup mask a distinct current local edit (including an empty edit), without letting an unchanged server
 * baseline from a refused restoration overwrite the unrecovered backup, and without silently discarding any unseen
 * version in a three-way difference.
 */
export function decideReplacedDraftWithBackup(input: ReplacedDraftWithBackupInput): ReplacedDraftWithBackupDecision {
  const { backup } = input;
  if (backup === undefined) {
    const decision = decideReplacedDraft({
      localSource: input.localSource,
      serverSource: input.serverSource,
      confirmedDigest: input.confirmedDigest,
    });
    switch (decision.kind) {
      case 'adopt':
        return { kind: 'adopt' };
      case 'ask':
        return { kind: 'ask', localSource: input.localSource, additionalBackups: [] };
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  }

  const backupCandidates = collectDistinctBackupEntries(backup, [input.serverSource]);
  const localMatchesServer = input.localSource === input.serverSource;
  const localMatchesBackup = backupCandidates.some((entry) => entry.source === input.localSource);
  const matchesBaseline = sourceDigest(input.localSource) === backup.serverSourceDigest;
  const refusedHere = backup.resolution?.kind === 'refused' && backup.resolution.epoch === input.localEpoch;
  if (localMatchesServer || localMatchesBackup || (matchesBaseline && refusedHere)) {
    const firstBackup = backupCandidates[0];
    if (firstBackup === undefined) {
      return { kind: 'adopt' };
    }
    return {
      kind: 'ask',
      localSource: firstBackup.source,
      additionalBackups: backupCandidates.slice(1).map(asConfirmationBackupEntry),
    };
  }

  // An offline undo can match the baseline even if the server never saw the restoration. Keep the original
  // prompt order and give the undo its own identity so either choice leaves it available for review.
  const possibleUndo = matchesBaseline && input.localEpoch.length > 0 && input.localEpoch !== backup.replacedEpoch;
  if (possibleUndo && backup.source !== input.serverSource && input.confirmedDigest !== sourceDigest(backup.source)) {
    const baseline = asConfirmationBackupEntry({
      ...backup,
      id: crypto.randomUUID(),
      source: input.localSource,
      replacedEpoch: input.localEpoch,
      serverSourceDigest: sourceDigest(input.serverSource),
    });
    return {
      kind: 'ask',
      localSource: backup.source,
      additionalBackups: [baseline, ...backupCandidates.slice(1).map(asConfirmationBackupEntry)],
    };
  }

  return { kind: 'ask', localSource: input.localSource, additionalBackups: backupCandidates.map(asConfirmationBackupEntry) };
}

/**
 * Decides how a same-epoch sync reconciles server-only state, the normal local Yjs document, and a pending durable
 * backup without merging unsent offline changes into "server" state or uploading local edits before the person chooses.
 */
export function decideSameEpochRecovery(input: SameEpochRecoveryInput): SameEpochRecoveryDecision {
  const { backup } = input;
  const distinctAdditional = filterBackupEntriesExcluding(backup.additionalBackups ?? [], [input.serverSource]);

  if (input.pendingKind === 'keep-waiting') {
    if (distinctAdditional.length === 0) {
      return { kind: 'proceed' };
    }
    if (input.serverCoversLocal && input.serverSource === backup.source) {
      return { kind: 'retire', backup };
    }
    if (!input.serverCoversLocal && input.localSource !== input.serverSource) {
      const additionalAfterLocal = filterBackupEntriesExcluding(distinctAdditional, [input.localSource]).map(asConfirmationBackupEntry);
      return {
        kind: 'ask',
        localSource: input.localSource,
        serverSource: input.serverSource,
        backup,
        additionalBackups: additionalAfterLocal,
        resetStorageOnLatest: true,
      };
    }
    const nextBackup = distinctAdditional[0];
    if (nextBackup !== undefined) {
      return {
        kind: 'ask',
        localSource: nextBackup.source,
        serverSource: input.serverSource,
        backup,
        additionalBackups: distinctAdditional.slice(1).map(asConfirmationBackupEntry),
        resetStorageOnLatest: true,
      };
    }
    return { kind: 'proceed' };
  }

  if (!input.hadLocalEpoch || input.serverCoversLocal) {
    if (input.serverSource === backup.source) {
      return { kind: 'retire', backup };
    }
    if (
      !input.hadLocalEpoch &&
      input.pendingKind === 'restore' &&
      backup.requireConfirmation !== true &&
      sourceDigest(input.serverSource) === backup.serverSourceDigest
    ) {
      return { kind: 'restore', backup };
    }
    return {
      kind: 'ask',
      localSource: backup.source,
      serverSource: input.serverSource,
      backup,
      additionalBackups: filterBackupEntriesExcluding(distinctAdditional, [backup.source]).map(asConfirmationBackupEntry),
      resetStorageOnLatest: false,
    };
  }

  // Normal local storage holds unsent offline changes (hadLocalEpoch && !serverCoversLocal).
  // Distinguish server-only state from local edits and preserve every unseen version until resolved.
  const backupCandidates = collectDistinctBackupEntries(backup, [input.serverSource]);
  if (input.localSource !== input.serverSource) {
    const additionalAfterLocal = filterBackupEntriesExcluding(backupCandidates, [input.localSource]).map(asConfirmationBackupEntry);
    return {
      kind: 'ask',
      localSource: input.localSource,
      serverSource: input.serverSource,
      backup,
      additionalBackups: additionalAfterLocal,
      resetStorageOnLatest: true,
    };
  }

  const firstBackup = backupCandidates[0];
  if (firstBackup !== undefined) {
    return {
      kind: 'ask',
      localSource: firstBackup.source,
      serverSource: input.serverSource,
      backup,
      additionalBackups: backupCandidates.slice(1).map(asConfirmationBackupEntry),
      resetStorageOnLatest: true,
    };
  }

  return { kind: 'retire', backup };
}

/** True when every client clock in `required` has been reached in `persisted` (monotonic even after newer edits). */
export function stateVectorCovers(persisted: ReadonlyMap<number, number>, required: ReadonlyMap<number, number>): boolean {
  for (const [clientId, requiredClock] of required) {
    const persistedClock = persisted.get(clientId) ?? 0;
    if (persistedClock < requiredClock) {
      return false;
    }
  }
  return true;
}

/** True when `persisted` covers every insertion clock and every deletion in `required` (monotonic after newer edits). */
export function snapshotCovers(persisted: Y.Snapshot, required: Y.Snapshot): boolean {
  if (!stateVectorCovers(persisted.sv, required.sv)) {
    return false;
  }
  const mergedDeletes = Y.mergeDeleteSets([persisted.ds, required.ds]);
  return Y.equalDeleteSets(persisted.ds, mergedDeletes);
}

/** True when the Yjs updates stored in normal IndexedDB cover the full restored snapshot, including deletions. */
export function persistedUpdatesCover(updates: readonly Uint8Array[], required: Y.Snapshot): boolean {
  const probe = new Y.Doc();
  try {
    for (const update of updates) {
      Y.applyUpdate(probe, update);
    }
    return snapshotCovers(Y.snapshot(probe), required);
  } catch {
    return false;
  } finally {
    probe.destroy();
  }
}

/** Persists a recovery backup in the separate IndexedDB database and resolves only once the transaction commits. */
export async function writeDraftRecoveryBackup(backup: DraftRecoveryBackup): Promise<void> {
  if (parseDraftRecoveryBackup(backup) === undefined) {
    throw new Error('Assertion failed: draft recovery backup is valid before write');
  }
  const resolution = backup.resolution;
  if (resolution?.kind === 'refused') {
    // A late refusal must never recreate a discarded draft or overwrite a newer choice.
    await updateCurrentBackup(backup.storageName, backup.id, (current) => {
      return current.resolution?.kind === 'dismissed' ? current : { ...current, resolution };
    });
    return;
  }
  const database = await openRecoveryDatabase();
  try {
    await runTransaction(database, DRAFT_RECOVERY_STORE, 'readwrite', (store) => {
      store.put(backup, backup.storageName);
    });
  } finally {
    database.close();
  }
}

/** Reads the durable backup scoped to `storageName`, or undefined when absent or malformed. */
export async function readDraftRecoveryBackup(storageName: string): Promise<DraftRecoveryBackup | undefined> {
  const database = await openRecoveryDatabase();
  try {
    let raw: unknown;
    await runTransaction(database, DRAFT_RECOVERY_STORE, 'readonly', (store) => {
      const request = store.get(storageName);
      request.onsuccess = () => {
        raw = request.result;
      };
    });
    return parseDraftRecoveryBackup(raw);
  } finally {
    database.close();
  }
}

/** Retiring a draft promotes the next unseen draft in the same transaction. */
export function deleteDraftRecoveryBackup(storageName: string, expectedId: string): Promise<DraftRecoveryBackup | undefined> {
  return updateCurrentBackup(storageName, expectedId, promoteNextBackup);
}

async function updateCurrentBackup(
  storageName: string,
  expectedId: string,
  update: (current: DraftRecoveryBackup) => DraftRecoveryBackup | undefined,
): Promise<DraftRecoveryBackup | undefined> {
  const database = await openRecoveryDatabase();
  try {
    let next: DraftRecoveryBackup | undefined;
    await runTransaction(database, DRAFT_RECOVERY_STORE, 'readwrite', (store) => {
      const request = store.get(storageName);
      request.onsuccess = () => {
        const current = parseDraftRecoveryBackup(request.result);
        if (current?.id !== expectedId) {
          return;
        }
        next = update(current);
        if (next === undefined) {
          store.delete(storageName);
        } else if (next !== current) {
          store.put(next, storageName);
        }
      };
    });
    return next;
  } finally {
    database.close();
  }
}

/** Verifies by read-back that normal y-indexeddb persistence has committed at least `requiredSnapshot` (insertions and deletions). */
export async function verifyNormalPersistence(database: IDBDatabase, requiredSnapshot: Y.Snapshot): Promise<boolean> {
  try {
    let raw: unknown;
    await runTransaction(database, 'updates', 'readonly', (store) => {
      const request = store.getAll();
      request.onsuccess = () => {
        raw = request.result;
      };
    });
    if (!Array.isArray(raw)) {
      return false;
    }
    const updates: Uint8Array[] = [];
    for (let index = 0; index < raw.length; index++) {
      const entry: unknown = raw[index];
      if (!(entry instanceof Uint8Array)) {
        return false;
      }
      updates.push(entry);
    }
    return persistedUpdatesCover(updates, requiredSnapshot);
  } catch {
    return false;
  }
}

/** Reads the restored-backup id recorded in a document's normal IndexedDB custom store, if any. */
export async function readRestoredBackupId(database: IDBDatabase): Promise<string | undefined> {
  try {
    let raw: unknown;
    await runTransaction(database, 'custom', 'readonly', (store) => {
      const request = store.get(RESTORED_BACKUP_CUSTOM_KEY);
      request.onsuccess = () => {
        raw = request.result;
      };
    });
    return parseRestoredBackupId(raw);
  } catch {
    return undefined;
  }
}

/** Records that `backupId` was restored or explicitly dismissed so a crash before backup deletion cannot replay it. */
export async function writeRestoredBackupId(database: IDBDatabase, backupId: string): Promise<boolean> {
  if (parseRestoredBackupId(backupId) === undefined) {
    throw new Error('Assertion failed: restored backup id is valid before write');
  }
  try {
    await runTransaction(database, 'custom', 'readwrite', (store) => {
      store.put(backupId, RESTORED_BACKUP_CUSTOM_KEY);
    });
    return true;
  } catch {
    return false;
  }
}

function parseDraftRecoveryBackupEntryRecord(entry: Readonly<Record<string, unknown>>): DraftRecoveryBackupEntry | undefined {
  if (entry['version'] !== 1) {
    return undefined;
  }
  const id = parseBoundedString(entry['id'], BACKUP_ID_CHARS_MAX);
  const storageName = parseBoundedString(entry['storageName'], STORAGE_NAME_CHARS_MAX);
  const file = parseBoundedString(entry['file'], FILE_CHARS_MAX);
  const replacedEpoch = parseBoundedString(entry['replacedEpoch'], EPOCH_CHARS_MAX);
  const serverSourceDigest = parseConfirmedDigest(entry['serverSourceDigest']);
  const source = entry['source'];
  const requireConfirmation = entry['requireConfirmation'];
  if (
    id === undefined ||
    storageName === undefined ||
    file === undefined ||
    replacedEpoch === undefined ||
    serverSourceDigest === undefined ||
    typeof source !== 'string'
  ) {
    return undefined;
  }
  if (requireConfirmation !== undefined && requireConfirmation !== true) {
    return undefined;
  }
  let workspaceId: string | undefined;
  try {
    workspaceId = parseWorkspaceId(entry['workspaceId']);
  } catch {
    return undefined;
  }
  if (requireConfirmation === true) {
    return {
      version: 1,
      id,
      storageName,
      file,
      workspaceId,
      source,
      replacedEpoch,
      serverSourceDigest,
      requireConfirmation: true,
    };
  }
  return {
    version: 1,
    id,
    storageName,
    file,
    workspaceId,
    source,
    replacedEpoch,
    serverSourceDigest,
  };
}

function stripAdditionalBackups(entry: DraftRecoveryBackupEntry): DraftRecoveryBackupEntry {
  if (entry.requireConfirmation === true) {
    return {
      version: 1,
      id: entry.id,
      storageName: entry.storageName,
      file: entry.file,
      workspaceId: entry.workspaceId,
      source: entry.source,
      replacedEpoch: entry.replacedEpoch,
      serverSourceDigest: entry.serverSourceDigest,
      requireConfirmation: true,
    };
  }
  return {
    version: 1,
    id: entry.id,
    storageName: entry.storageName,
    file: entry.file,
    workspaceId: entry.workspaceId,
    source: entry.source,
    replacedEpoch: entry.replacedEpoch,
    serverSourceDigest: entry.serverSourceDigest,
  };
}

function filterBackupEntriesExcluding(entries: readonly DraftRecoveryBackupEntry[], excludedSources: readonly string[]): readonly DraftRecoveryBackupEntry[] {
  const seen = new Set<string>(excludedSources);
  const kept: DraftRecoveryBackupEntry[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry !== undefined && !seen.has(entry.source)) {
      seen.add(entry.source);
      kept.push(stripAdditionalBackups(entry));
    }
  }
  return kept;
}

function promoteNextBackup(backup: DraftRecoveryBackup): DraftRecoveryBackup | undefined {
  const additional = backup.additionalBackups;
  if (additional === undefined || additional.length === 0) {
    return undefined;
  }
  const next = additional[0];
  if (next === undefined) {
    return undefined;
  }
  return buildDraftRecoveryBackup(asConfirmationBackupEntry(next), additional.slice(1));
}

function parseBoundedString(value: unknown, maximum: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  if (value.length === 0 || value.length > maximum) {
    return undefined;
  }
  return value;
}

function openRecoveryDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DRAFT_RECOVERY_DATABASE, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(DRAFT_RECOVERY_STORE)) {
        database.createObjectStore(DRAFT_RECOVERY_STORE);
      }
    };
    request.onerror = () => reject(request.error ?? new Error('Draft recovery storage could not be opened'));
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
      };
      resolve(database);
    };
  });
}

function runTransaction(database: IDBDatabase, storeName: string, mode: IDBTransactionMode, work: (store: IDBObjectStore) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction([storeName], mode);
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    transaction.oncomplete = () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve();
    };
    transaction.onerror = () => fail(transaction.error ?? new Error(`IndexedDB transaction failed for ${storeName}`));
    transaction.onabort = () => fail(transaction.error ?? new Error(`IndexedDB transaction aborted for ${storeName}`));
    try {
      work(transaction.objectStore(storeName));
    } catch (error: unknown) {
      try {
        transaction.abort();
      } catch {
        // Ignore secondary abort errors when failing the transaction.
      }
      fail(error);
    }
  });
}
