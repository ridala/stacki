// Durable backup storage for replaced drafts ("Keep my changes").
// Why a separate IndexedDB database: resolving a replaced draft destroys the page's y-indexeddb database so the
// browser can reconnect over the server's new document identity. Storing the kept text in a separate database before
// deleting the old draft protects the person's edits if navigation, tab close, disconnect, or a storage error
// interrupts restoration, and keeps arbitrary user file sizes out of localStorage's small quota.
import * as Y from 'yjs';
import { record } from '../../shared/validation';
import { parseWorkspaceId } from '../../shared/workspaceIdentity';
import { decideReplacedDraft, parseConfirmedDigest } from './draftReplacement';

export const DRAFT_RECOVERY_DATABASE = 'astro-studio:draft-recovery';
export const DRAFT_RECOVERY_STORE = 'backups';
export const RESTORED_BACKUP_CUSTOM_KEY = 'restored-draft-backup';

const BACKUP_ID_CHARS_MAX = 100;
const STORAGE_NAME_CHARS_MAX = 1000;
const FILE_CHARS_MAX = 500;
const EPOCH_CHARS_MAX = 100;

/** A kept replaced draft persisted outside the page's y-indexeddb database while resetting storage. */
export interface DraftRecoveryBackup {
  readonly version: 1;
  readonly id: string;
  readonly storageName: string;
  readonly file: string;
  readonly workspaceId: string | undefined;
  readonly source: string;
  readonly replacedEpoch: string;
  readonly serverSourceDigest: string;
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
  readonly backupSource: string | undefined;
  readonly serverSource: string;
  readonly confirmedDigest: string | undefined;
}

/** What a browser does on an epoch mismatch when a pending recovery backup may also exist. */
export type ReplacedDraftWithBackupDecision = { readonly kind: 'adopt' } | { readonly kind: 'ask'; readonly localSource: string };

/** Validates a backup record read back from IndexedDB; anything malformed counts as absent. */
export function parseDraftRecoveryBackup(input: unknown): DraftRecoveryBackup | undefined {
  let entry: Record<string, unknown>;
  try {
    entry = record(input);
  } catch {
    return undefined;
  }
  if (entry['version'] !== 1) {
    return undefined;
  }
  const id = parseBoundedString(entry['id'], BACKUP_ID_CHARS_MAX);
  const storageName = parseBoundedString(entry['storageName'], STORAGE_NAME_CHARS_MAX);
  const file = parseBoundedString(entry['file'], FILE_CHARS_MAX);
  const replacedEpoch = parseBoundedString(entry['replacedEpoch'], EPOCH_CHARS_MAX);
  const serverSourceDigest = parseConfirmedDigest(entry['serverSourceDigest']);
  const source = entry['source'];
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
  let workspaceId: string | undefined;
  try {
    workspaceId = parseWorkspaceId(entry['workspaceId']);
  } catch {
    return undefined;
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
  if (input.localEpoch === '' && input.localSource.length === 0) {
    return { kind: 'restore', backup };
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
 * recovery backup mask a distinct current local edit (including an empty edit) or letting matching local text
 * silently discard a distinct pending backup.
 */
export function decideReplacedDraftWithBackup(input: ReplacedDraftWithBackupInput): ReplacedDraftWithBackupDecision {
  if (input.backupSource === undefined) {
    const decision = decideReplacedDraft({
      localSource: input.localSource,
      serverSource: input.serverSource,
      confirmedDigest: input.confirmedDigest,
    });
    switch (decision.kind) {
      case 'adopt':
        return { kind: 'adopt' };
      case 'ask':
        return { kind: 'ask', localSource: input.localSource };
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  }
  if (input.localSource !== input.serverSource) {
    return { kind: 'ask', localSource: input.localSource };
  }
  if (input.backupSource !== input.serverSource) {
    return { kind: 'ask', localSource: input.backupSource };
  }
  return { kind: 'adopt' };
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

/**
 * Deletes the durable backup for `storageName`. When `expectedId` is supplied, deletion occurs only if the stored
 * record still carries that id, so a stale cleanup callback can never erase a newer recovery backup.
 */
export async function deleteDraftRecoveryBackup(storageName: string, expectedId?: string): Promise<void> {
  const database = await openRecoveryDatabase();
  try {
    await runTransaction(database, DRAFT_RECOVERY_STORE, 'readwrite', (store) => {
      if (expectedId === undefined) {
        store.delete(storageName);
        return;
      }
      const readRequest = store.get(storageName);
      readRequest.onsuccess = () => {
        const raw: unknown = readRequest.result;
        const existing = parseDraftRecoveryBackup(raw);
        if (existing !== undefined && existing.id === expectedId) {
          store.delete(storageName);
        }
      };
    });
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
