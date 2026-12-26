// Minimal browser environment for exercising real SharedDocument, DocumentHost, Yjs, and IndexeddbPersistence in Node tests.
// Provides an in-memory IndexedDB with transaction auto-commit, an in-memory Yjs sync server over a fake WebSocket,
// and isolated browser storage globals restored cleanly after each test.
import * as Y from 'yjs';
import { record, string, textChange } from '../src/shared/validation';
import type { DocumentHost, SharedDocument } from '../src/features/collaboration/useDocument';

interface StoredObjectStore {
  readonly autoIncrement: boolean;
  nextKey: number;
  readonly entries: Map<IDBValidKey, unknown>;
}

interface StoredDatabase {
  readonly name: string;
  version: number;
  readonly stores: Map<string, StoredObjectStore>;
}

class FakeKeyRange {
  constructor(
    readonly lower: IDBValidKey | undefined,
    readonly upper: IDBValidKey | undefined,
    readonly lowerOpen: boolean,
    readonly upperOpen: boolean,
  ) {}

  static only(value: IDBValidKey): FakeKeyRange {
    return new FakeKeyRange(value, value, false, false);
  }

  static lowerBound(lower: IDBValidKey, open = false): FakeKeyRange {
    return new FakeKeyRange(lower, undefined, open, false);
  }

  static upperBound(upper: IDBValidKey, open = false): FakeKeyRange {
    return new FakeKeyRange(undefined, upper, false, open);
  }

  static bound(lower: IDBValidKey, upper: IDBValidKey, lowerOpen = false, upperOpen = false): FakeKeyRange {
    return new FakeKeyRange(lower, upper, lowerOpen, upperOpen);
  }
}

function compareKeys(left: IDBValidKey, right: IDBValidKey): number {
  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }
  const leftText = String(left);
  const rightText = String(right);
  if (leftText < rightText) {
    return -1;
  }
  if (leftText > rightText) {
    return 1;
  }
  return 0;
}

function keyInRange(key: IDBValidKey, query: IDBValidKey | FakeKeyRange | null | undefined): boolean {
  if (query === undefined || query === null) {
    return true;
  }
  if (query instanceof FakeKeyRange) {
    if (query.lower !== undefined) {
      const comparison = compareKeys(key, query.lower);
      if (query.lowerOpen ? comparison <= 0 : comparison < 0) {
        return false;
      }
    }
    if (query.upper !== undefined) {
      const comparison = compareKeys(key, query.upper);
      if (query.upperOpen ? comparison >= 0 : comparison > 0) {
        return false;
      }
    }
    return true;
  }
  return compareKeys(key, query) === 0;
}

class FakeRequest<T = unknown> {
  result: T | undefined;
  error: Error | null = null;
  onsuccess: ((event: { readonly target: FakeRequest<T> }) => void) | null = null;
  onerror: ((event: { readonly target: FakeRequest<T> }) => void) | null = null;
  onupgradeneeded: ((event: { readonly target: FakeRequest<T> }) => void) | null = null;
  onblocked: (() => void) | null = null;
}

class FakeKeyCursor {
  constructor(
    private readonly keys: readonly IDBValidKey[],
    private index: number,
    private readonly request: FakeRequest<FakeKeyCursor | null>,
    private readonly finishStep: () => void,
    private readonly beginStep: () => void,
  ) {}

  get key(): IDBValidKey {
    const value = this.keys[this.index];
    if (value === undefined) {
      throw new Error('Cursor exhausted');
    }
    return value;
  }

  continue(): void {
    this.index += 1;
    this.beginStep();
    queueMicrotask(() => {
      const next = this.index < this.keys.length ? this : null;
      this.request.result = next;
      this.request.onsuccess?.({ target: this.request });
      this.finishStep();
    });
  }
}

class FakeObjectStore {
  constructor(
    private readonly databaseName: string,
    private readonly storeName: string,
    private readonly stored: StoredObjectStore,
    private readonly transaction: FakeTransaction,
    private readonly host: FakeIndexedDB,
  ) {}

  get(key: IDBValidKey): FakeRequest<unknown> {
    return this.transaction.run(() => {
      const value = this.stored.entries.get(key);
      return value === undefined ? undefined : structuredClone(value);
    });
  }

  put(value: unknown, key?: IDBValidKey): FakeRequest<IDBValidKey> {
    return this.transaction.run(() => {
      this.host.checkStoreWrite(this.databaseName, this.storeName);
      const targetKey = key === undefined ? this.allocateKey() : key;
      if (this.host.isStoreWriteDropped(this.databaseName, this.storeName, value)) {
        return targetKey;
      }
      this.stored.entries.set(targetKey, structuredClone(value));
      this.host.notify();
      return targetKey;
    });
  }

  add(value: unknown, key?: IDBValidKey): FakeRequest<IDBValidKey> {
    return this.transaction.run(() => {
      this.host.checkStoreWrite(this.databaseName, this.storeName);
      const targetKey = key === undefined ? this.allocateKey() : key;
      if (this.host.isStoreWriteDropped(this.databaseName, this.storeName, value)) {
        return targetKey;
      }
      if (this.stored.entries.has(targetKey)) {
        throw new Error('Key already exists');
      }
      this.stored.entries.set(targetKey, structuredClone(value));
      this.host.notify();
      return targetKey;
    });
  }

  delete(query: IDBValidKey | FakeKeyRange): FakeRequest<undefined> {
    return this.transaction.run(() => {
      this.host.checkStoreDelete(this.databaseName, this.storeName);
      for (const key of [...this.stored.entries.keys()]) {
        if (keyInRange(key, query)) {
          this.stored.entries.delete(key);
        }
      }
      this.host.notify();
      return undefined;
    });
  }

  getAll(query?: IDBValidKey | FakeKeyRange | null, count?: number): FakeRequest<unknown[]> {
    return this.transaction.run(() => {
      const keys = [...this.stored.entries.keys()].filter((key) => keyInRange(key, query)).sort(compareKeys);
      const limited = count === undefined ? keys : keys.slice(0, count);
      return limited.map((key) => structuredClone(this.stored.entries.get(key)));
    });
  }

  count(query?: IDBValidKey | FakeKeyRange | null): FakeRequest<number> {
    return this.transaction.run(() => [...this.stored.entries.keys()].filter((key) => keyInRange(key, query)).length);
  }

  openKeyCursor(query?: IDBValidKey | FakeKeyRange | null, direction: IDBCursorDirection = 'next'): FakeRequest<FakeKeyCursor | null> {
    const request = new FakeRequest<FakeKeyCursor | null>();
    this.transaction.beginOperation();
    queueMicrotask(() => {
      const keys = [...this.stored.entries.keys()].filter((key) => keyInRange(key, query)).sort(compareKeys);
      if (direction === 'prev' || direction === 'prevunique') {
        keys.reverse();
      }
      if (keys.length === 0) {
        request.result = null;
      } else {
        request.result = new FakeKeyCursor(
          keys,
          0,
          request,
          () => this.transaction.endOperation(),
          () => this.transaction.beginOperation(),
        );
      }
      request.onsuccess?.({ target: request });
      this.transaction.endOperation();
    });
    return request;
  }

  private allocateKey(): number {
    if (!this.stored.autoIncrement) {
      throw new Error('Missing key for non-autoIncrement store');
    }
    const key = this.stored.nextKey;
    this.stored.nextKey += 1;
    return key;
  }
}

class FakeTransaction {
  error: Error | null = null;
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private pending = 0;
  private aborted = false;
  private finished = false;
  private completionScheduled = false;

  constructor(
    private readonly database: StoredDatabase,
    private readonly host: FakeIndexedDB,
  ) {}

  objectStore(name: string): FakeObjectStore {
    const store = this.database.stores.get(name);
    if (store === undefined) {
      throw new Error(`Object store not found: ${name}`);
    }
    return new FakeObjectStore(this.database.name, name, store, this, this.host);
  }

  abort(): void {
    if (this.aborted || this.finished) {
      return;
    }
    this.aborted = true;
    this.finished = true;
    queueMicrotask(() => {
      this.onabort?.();
    });
  }

  beginOperation(): void {
    this.pending += 1;
  }

  endOperation(): void {
    this.pending -= 1;
    if (this.pending === 0 && !this.aborted && !this.finished && !this.completionScheduled) {
      this.completionScheduled = true;
      queueMicrotask(() => {
        this.completionScheduled = false;
        if (this.pending === 0 && !this.aborted && !this.finished) {
          this.finished = true;
          this.oncomplete?.();
        }
      });
    }
  }

  run<T>(operation: () => T): FakeRequest<T> {
    const request = new FakeRequest<T>();
    this.beginOperation();
    queueMicrotask(() => {
      if (this.aborted) {
        this.endOperation();
        return;
      }
      try {
        request.result = operation();
        request.onsuccess?.({ target: request });
      } catch (error: unknown) {
        const failure = error instanceof Error ? error : new Error(String(error));
        request.error = failure;
        this.error = failure;
        request.onerror?.({ target: request });
        this.onerror?.();
        this.abort();
      }
      this.endOperation();
    });
    return request;
  }
}

class FakeDatabase {
  onversionchange: (() => void) | null = null;
  private closed = false;

  constructor(
    private readonly stored: StoredDatabase,
    private readonly host: FakeIndexedDB,
  ) {}

  get objectStoreNames(): { contains(name: string): boolean } {
    return {
      contains: (name: string) => this.stored.stores.has(name),
    };
  }

  createObjectStore(name: string, options?: IDBObjectStoreParameters): FakeObjectStore {
    const store: StoredObjectStore = {
      autoIncrement: options?.autoIncrement === true,
      nextKey: 1,
      entries: new Map(),
    };
    this.stored.stores.set(name, store);
    return new FakeObjectStore(this.stored.name, name, store, new FakeTransaction(this.stored, this.host), this.host);
  }

  transaction(storeNames: string | readonly string[], _mode?: IDBTransactionMode): FakeTransaction {
    if (this.closed) {
      throw new Error('Database connection is closed');
    }
    const names = typeof storeNames === 'string' ? [storeNames] : storeNames;
    for (const name of names) {
      if (!this.stored.stores.has(name)) {
        throw new Error(`Object store not found: ${name}`);
      }
    }
    return new FakeTransaction(this.stored, this.host);
  }

  close(): void {
    this.closed = true;
  }
}

interface DeleteGate {
  readonly onStart: () => void;
  readonly wait: Promise<void>;
}

export class FakeIndexedDB {
  lastStorageFailure: Error | undefined;
  private readonly databases = new Map<string, StoredDatabase>();
  private readonly openFailures = new Map<string, Error>();
  private readonly deleteFailures = new Map<string, Error>();
  private readonly deleteGates = new Map<string, DeleteGate>();
  private readonly writeFailures = new Map<string, Error>();
  private readonly droppedWrites = new Set<string>();
  private readonly dropWritePredicates = new Map<string, (value: unknown) => boolean>();
  private readonly deleteStoreFailures = new Map<string, Error>();
  private readonly listeners = new Set<() => void>();

  open(name: string, version?: number): FakeRequest<FakeDatabase> {
    const request = new FakeRequest<FakeDatabase>();
    queueMicrotask(() => {
      const failure = this.openFailures.get(name);
      if (failure !== undefined) {
        request.error = failure;
        request.onerror?.({ target: request });
        return;
      }
      const existing = this.databases.get(name);
      const needsUpgrade = existing === undefined || (version !== undefined && version > existing.version);
      const stored: StoredDatabase = existing ?? { name, version: version ?? 1, stores: new Map() };
      if (existing === undefined) {
        this.databases.set(name, stored);
      } else if (version !== undefined && version > existing.version) {
        existing.version = version;
      }
      const connection = new FakeDatabase(stored, this);
      request.result = connection;
      if (needsUpgrade) {
        request.onupgradeneeded?.({ target: request });
      }
      request.onsuccess?.({ target: request });
    });
    return request;
  }

  deleteDatabase(name: string): FakeRequest<undefined> {
    const request = new FakeRequest<undefined>();
    const finish = () => {
      const failure = this.deleteFailures.get(name);
      if (failure !== undefined) {
        this.lastStorageFailure = failure;
        request.error = failure;
        request.onerror?.({ target: request });
        this.notify();
        return;
      }
      this.databases.delete(name);
      request.result = undefined;
      request.onsuccess?.({ target: request });
      this.notify();
    };
    queueMicrotask(() => {
      const gate = this.deleteGates.get(name);
      if (gate !== undefined) {
        this.deleteGates.delete(name);
        gate.onStart();
        void gate.wait.then(finish);
        return;
      }
      finish();
    });
    return request;
  }

  hasDatabase(name: string): boolean {
    return this.databases.has(name);
  }

  failOpen(databaseName: string, error: Error | undefined): void {
    if (error === undefined) {
      this.openFailures.delete(databaseName);
    } else {
      this.openFailures.set(databaseName, error);
    }
  }

  failDelete(databaseName: string, error: Error | undefined): void {
    if (error === undefined) {
      this.deleteFailures.delete(databaseName);
    } else {
      this.deleteFailures.set(databaseName, error);
    }
  }

  pauseDelete(databaseName: string): { readonly started: Promise<void>; release(): void } {
    let onStart = () => {};
    const started = new Promise<void>((resolve) => {
      onStart = resolve;
    });
    let release = () => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.deleteGates.set(databaseName, { onStart, wait });
    return { started, release };
  }

  failStoreWrite(databaseName: string, storeName: string, error: Error | undefined): void {
    const key = storeFaultKey(databaseName, storeName);
    if (error === undefined) {
      this.writeFailures.delete(key);
    } else {
      this.writeFailures.set(key, error);
    }
  }

  dropStoreWrites(databaseName: string, storeName: string, dropped: boolean): void {
    const key = storeFaultKey(databaseName, storeName);
    if (dropped) {
      this.droppedWrites.add(key);
    } else {
      this.droppedWrites.delete(key);
    }
  }

  dropStoreWritesWhen(databaseName: string, storeName: string, predicate: ((value: unknown) => boolean) | undefined): void {
    const key = storeFaultKey(databaseName, storeName);
    if (predicate === undefined) {
      this.dropWritePredicates.delete(key);
    } else {
      this.dropWritePredicates.set(key, predicate);
    }
  }

  isStoreWriteDropped(databaseName: string, storeName: string, value: unknown): boolean {
    const key = storeFaultKey(databaseName, storeName);
    if (this.droppedWrites.has(key)) {
      return true;
    }
    const predicate = this.dropWritePredicates.get(key);
    return predicate !== undefined && predicate(value);
  }

  failStoreDelete(databaseName: string, storeName: string, error: Error | undefined): void {
    const key = storeFaultKey(databaseName, storeName);
    if (error === undefined) {
      this.deleteStoreFailures.delete(key);
    } else {
      this.deleteStoreFailures.set(key, error);
    }
  }

  checkStoreWrite(databaseName: string, storeName: string): void {
    const failure = this.writeFailures.get(storeFaultKey(databaseName, storeName));
    if (failure !== undefined) {
      this.lastStorageFailure = failure;
      this.notify();
      throw failure;
    }
  }

  checkStoreDelete(databaseName: string, storeName: string): void {
    const failure = this.deleteStoreFailures.get(storeFaultKey(databaseName, storeName));
    if (failure !== undefined) {
      throw failure;
    }
  }

  readStoreValue(databaseName: string, storeName: string, key: IDBValidKey): unknown {
    const value = this.databases.get(databaseName)?.stores.get(storeName)?.entries.get(key);
    return value === undefined ? undefined : structuredClone(value);
  }

  readStoreValues(databaseName: string, storeName: string): readonly unknown[] {
    const store = this.databases.get(databaseName)?.stores.get(storeName);
    if (store === undefined) {
      return [];
    }
    const keys = [...store.entries.keys()].sort(compareKeys);
    return keys.map((key) => structuredClone(store.entries.get(key)));
  }

  writeStoreValue(databaseName: string, storeName: string, key: IDBValidKey, value: unknown): void {
    let database = this.databases.get(databaseName);
    if (database === undefined) {
      database = { name: databaseName, version: 1, stores: new Map() };
      this.databases.set(databaseName, database);
    }
    let store = database.stores.get(storeName);
    if (store === undefined) {
      store = { autoIncrement: false, nextKey: 1, entries: new Map() };
      database.stores.set(storeName, store);
    }
    store.entries.set(key, structuredClone(value));
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function storeFaultKey(databaseName: string, storeName: string): string {
  return `${databaseName}::${storeName}`;
}

class FakeCloseEvent extends Event {
  constructor(readonly code: number) {
    super('close');
  }
}

interface RoomState {
  epoch: string;
  doc: Y.Doc;
}

export class FakeSyncServer {
  dropUpdates = false;
  dropSaveAcknowledgements = false;
  offline = false;
  readonly sentMessages: Array<{ readonly file: string; readonly workspaceId: string | undefined; readonly message: Record<string, unknown> }> = [];
  private readonly rooms = new Map<string, RoomState>();
  private readonly sockets = new Set<FakeWebSocket>();
  private readonly listeners = new Set<() => void>();

  setRoom(file: string, workspaceId: string | undefined, epoch: string, source: string): void {
    const key = roomKey(file, workspaceId);
    const existing = this.rooms.get(key);
    existing?.doc.destroy();
    const doc = new Y.Doc();
    doc.getMap('metadata').set('epoch', epoch);
    if (source.length > 0) {
      doc.getText('source').insert(0, source);
    }
    this.rooms.set(key, { epoch, doc });
  }

  sourceOf(file: string, workspaceId: string | undefined): string {
    const room = this.rooms.get(roomKey(file, workspaceId));
    if (room === undefined) {
      throw new Error(`Missing room for ${file}`);
    }
    return room.doc.getText('source').toString();
  }

  /** Applies a collaborator edit on the existing room Y.Doc (same epoch) and broadcasts it to connected sockets. */
  collaboratorEdit(file: string, workspaceId: string | undefined, nextSource: string): void {
    const room = this.rooms.get(roomKey(file, workspaceId));
    if (room === undefined) {
      throw new Error(`Missing room for ${file}`);
    }
    const text = room.doc.getText('source');
    const previous = text.toString();
    if (previous === nextSource) {
      return;
    }
    const change = textChange(previous, nextSource);
    let encodedUpdate = '';
    const capture = (update: Uint8Array) => {
      encodedUpdate = Buffer.from(update).toString('base64');
    };
    room.doc.on('update', capture);
    try {
      room.doc.transact(() => {
        text.delete(change.start, change.remove);
        text.insert(change.start, change.insert);
      });
    } finally {
      room.doc.off('update', capture);
    }
    if (encodedUpdate.length > 0) {
      for (const socket of this.sockets) {
        if (socket.file === file && socket.workspaceId === workspaceId && socket.readyState === FakeWebSocket.OPEN) {
          socket.deliver({ type: 'update', epoch: room.epoch, update: encodedUpdate });
        }
      }
    }
    this.notify();
  }

  attach(socket: FakeWebSocket): void {
    this.sockets.add(socket);
    if (this.offline) {
      queueMicrotask(() => {
        socket.close(1006);
      });
      return;
    }
    queueMicrotask(() => {
      if (socket.readyState === FakeWebSocket.CLOSED) {
        return;
      }
      const room = this.rooms.get(roomKey(socket.file, socket.workspaceId));
      if (room === undefined) {
        socket.close(1006);
        return;
      }
      socket.markOpen();
      const payload = Buffer.from(Y.encodeStateAsUpdate(room.doc)).toString('base64');
      socket.deliver({ type: 'sync', epoch: room.epoch, self: 'peer-self', update: payload });
      this.notify();
    });
  }

  receive(socket: FakeWebSocket, raw: string): void {
    const message = record(JSON.parse(raw));
    this.sentMessages.push({ file: socket.file, workspaceId: socket.workspaceId, message });
    if (message['type'] === 'update') {
      if (this.dropUpdates) {
        this.notify();
        return;
      }
      const room = this.rooms.get(roomKey(socket.file, socket.workspaceId));
      if (room === undefined) {
        return;
      }
      if (message['epoch'] !== room.epoch) {
        return;
      }
      const encoded = string(message['update'], 12_000_000);
      Y.applyUpdate(room.doc, new Uint8Array(Buffer.from(encoded, 'base64')));
      if (this.dropSaveAcknowledgements) {
        this.notify();
        return;
      }
      const save = message['save'];
      queueMicrotask(() => {
        if (socket.readyState === FakeWebSocket.OPEN) {
          socket.deliver({ type: 'saved', save });
          this.notify();
        }
      });
    }
    this.notify();
  }

  detach(socket: FakeWebSocket): void {
    this.sockets.delete(socket);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  destroy(): void {
    for (const socket of [...this.sockets]) {
      socket.close(1000);
    }
    for (const room of this.rooms.values()) {
      room.doc.destroy();
    }
    this.rooms.clear();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeWebSocket.CONNECTING;
  bufferedAmount = 0;
  readonly file: string;
  readonly workspaceId: string | undefined;

  constructor(
    url: string,
    private readonly server: FakeSyncServer,
  ) {
    super();
    const parsed = new URL(url);
    this.file = parsed.searchParams.get('file') ?? '';
    const workspace = parsed.searchParams.get('workspace') ?? '';
    this.workspaceId = workspace.length > 0 ? workspace : undefined;
    this.server.attach(this);
  }

  markOpen(): void {
    if (this.readyState !== FakeWebSocket.CONNECTING) {
      return;
    }
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  deliver(payload: Record<string, unknown>): void {
    if (this.readyState !== FakeWebSocket.OPEN) {
      return;
    }
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) {
      return;
    }
    this.server.receive(this, data);
  }

  close(code = 1000): void {
    if (this.readyState === FakeWebSocket.CLOSED) {
      return;
    }
    this.readyState = FakeWebSocket.CLOSED;
    this.server.detach(this);
    this.dispatchEvent(new FakeCloseEvent(code));
  }
}

function createMemoryStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
    getItem(key: string) {
      return entries.get(key) ?? null;
    },
    key(index: number) {
      return [...entries.keys()][index] ?? null;
    },
    removeItem(key: string) {
      entries.delete(key);
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
  };
}

function roomKey(file: string, workspaceId: string | undefined): string {
  return `${workspaceId ?? ''}::${file}`;
}

export interface BrowserEnvironment {
  readonly indexedDB: FakeIndexedDB;
  readonly server: FakeSyncServer;
  readonly localStorage: Storage;
  readonly sessionStorage: Storage;
  readonly origin: string;
  setOrigin(nextOrigin: string): void;
  restore(): void;
}

export function installBrowserEnvironment(origin = 'http://localhost:4321'): BrowserEnvironment {
  const parsed = new URL(origin);
  const indexedDB = new FakeIndexedDB();
  const server = new FakeSyncServer();
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const browserWindow = new EventTarget();
  const location = {
    origin: parsed.origin,
    protocol: parsed.protocol,
    host: parsed.host,
    href: parsed.href,
  };
  class BoundWebSocket extends FakeWebSocket {
    constructor(url: string) {
      super(url, server);
    }
  }
  const overrides: ReadonlyArray<readonly [string, unknown]> = [
    ['window', browserWindow],
    ['location', location],
    ['localStorage', localStorage],
    ['sessionStorage', sessionStorage],
    ['indexedDB', indexedDB],
    ['IDBKeyRange', FakeKeyRange],
    ['WebSocket', BoundWebSocket],
    ['navigator', { onLine: true }],
  ];
  const saved = overrides.map(([name]) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of overrides) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  return {
    indexedDB,
    server,
    localStorage,
    sessionStorage,
    get origin() {
      return location.origin;
    },
    setOrigin(nextOrigin: string) {
      const next = new URL(nextOrigin);
      location.origin = next.origin;
      location.protocol = next.protocol;
      location.host = next.host;
      location.href = next.href;
    },
    restore() {
      server.destroy();
      for (const [name, descriptor] of saved) {
        if (descriptor === undefined) {
          Reflect.deleteProperty(globalThis, name);
        } else {
          Object.defineProperty(globalThis, name, descriptor);
        }
      }
    },
  };
}

/** Waits for `predicate` to hold on a host or document using event subscriptions rather than fixed pauses. */
export function waitForState(predicate: () => boolean, subscribe: (listener: () => void) => () => void, label: string): Promise<void> {
  if (predicate()) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const unsubscribe = subscribe(() => {
      if (!settled && predicate()) {
        settled = true;
        unsubscribe();
        resolve();
      }
    });
    // Bounded microtask/immediate safety net so an impossible condition fails loudly instead of hanging.
    let turns = 0;
    const check = () => {
      if (settled) {
        return;
      }
      if (predicate()) {
        settled = true;
        unsubscribe();
        resolve();
        return;
      }
      turns += 1;
      if (turns >= 200) {
        settled = true;
        unsubscribe();
        reject(new Error(`Timed out waiting for state: ${label}`));
        return;
      }
      setImmediate(check);
    };
    setImmediate(check);
  });
}

export function subscribeHostAndServer(host: DocumentHost, server: FakeSyncServer, indexedDB?: FakeIndexedDB): (listener: () => void) => () => void {
  return (listener) => {
    const stopHost = host.subscribe(listener);
    const stopServer = server.subscribe(listener);
    const stopDatabase = indexedDB?.subscribe(listener);
    return () => {
      stopHost();
      stopServer();
      stopDatabase?.();
    };
  };
}

export function currentDocument(host: DocumentHost, file: string, workspaceId: string | undefined): SharedDocument {
  const document = host.current(file, workspaceId);
  if (document === undefined) {
    throw new Error(`Expected open document for ${file}`);
  }
  return document;
}
