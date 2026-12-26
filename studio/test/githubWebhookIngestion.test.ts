// Goal: GitHub webhook ingestion enforces the 1 MiB body limit incrementally into a single bounded buffer
// rather than buffering unbounded input or retaining per-chunk views, cancels oversized or broken streams
// early without waking the preview container, drains refused 404/405 bodies with the same incremental cap
// (preserving the Windows small-body workaround), and preserves exact-byte HMAC-SHA256 verification up to
// the boundary.
// Method: first drive the production webhook handler (`handleGitHubWebhook`) and reader (`readWebhookBody`)
// with instrumented ReadableStreams whose `pull` and `cancel` counts prove early termination, exact-boundary
// acceptance, many small chunks, immediate copying from a reused mutated backing buffer, chunk-split UTF-8
// preservation, bounded refusal draining on disabled/wrong-method paths, and stream-error handling. Then run
// the shipped Worker in workerd (`startWorkerRuntime`), covering valid smaller bodies, exact 1 MiB streamed
// deliveries, understated and oversized Content-Length headers on accepted and refused paths, and a real
// HTTP/1.1 chunked oversize upload with `X-Forwarded-Proto: https` that never sends its terminating
// zero-length chunk so receiving 413 proves early termination through the production Worker entry.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { connect } from 'node:net';
import { test } from 'node:test';
import {
  handleGitHubWebhook,
  readWebhookBody,
  WEBHOOK_BODY_LIMITS,
  type GitHubWebhookEnvironment,
  type GitHubWebhookRequest,
} from '../src/cloudflare/githubWebhook';
import { GITHUB_PUSH_INTERNAL_PATH, GITHUB_WEBHOOK_LIMITS, GITHUB_WEBHOOK_PATH } from '../src/features/history/gitWorkspaceContract';
import { startWorkerRuntime, WORKER_RUNTIME_LIMITS, WORKER_TEST, type WorkerRuntime } from './workerRuntime';

// A fake secret for tests only; production reads it from `wrangler secret put GITHUB_WEBHOOK_SECRET`.
const SECRET = 'test-webhook-secret-0123456789';
const CHUNK_SIZE_BYTES = 64 * 1024;
const RAW_RESPONSE_TIMEOUT_MS = 30_000;
const RAW_RESPONSE_BYTES_MAX = 64 * 1024;

function signedBytes(bytes: Uint8Array, secret = SECRET): string {
  return 'sha256=' + createHmac('sha256', secret).update(bytes).digest('hex');
}

function pushBytes(fields: Readonly<Record<string, unknown>> = {}): Uint8Array<ArrayBuffer> {
  const payload = JSON.stringify({ ref: 'refs/heads/main', repository: { full_name: 'owner/site' }, deleted: false, ...fields });
  return new TextEncoder().encode(payload);
}

/** Builds a valid GitHub push JSON payload whose UTF-8 encoding is exactly `targetBytes` bytes long. */
function exactSizePushBytes(targetBytes: number): Uint8Array<ArrayBuffer> {
  const template = pushBytes({ padding: '' });
  assert.ok(targetBytes >= template.byteLength, 'Target payload size fits the push JSON envelope');
  const paddingLength = targetBytes - template.byteLength;
  const bytes = pushBytes({ padding: 'a'.repeat(paddingLength) });
  assert.equal(bytes.byteLength, targetBytes);
  return bytes;
}

function splitBytes(bytes: Uint8Array<ArrayBuffer>, chunkSizeBytes: number): readonly Uint8Array<ArrayBuffer>[] {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSizeBytes) {
    chunks.push(bytes.slice(offset, Math.min(offset + chunkSizeBytes, bytes.byteLength)));
  }
  return chunks;
}

interface InstrumentedStream {
  readonly stream: ReadableStream<Uint8Array<ArrayBuffer>>;
  readonly pulledChunks: () => number;
  readonly pulledBytes: () => number;
  readonly cancelled: () => boolean;
}

function createChunkStream(chunks: readonly Uint8Array<ArrayBuffer>[]): InstrumentedStream {
  let index = 0;
  let pulled = 0;
  let bytes = 0;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        const next = chunks[index];
        if (next === undefined) {
          controller.close();
          return;
        }
        index++;
        pulled++;
        bytes += next.byteLength;
        controller.enqueue(next);
      },
      cancel() {
        wasCancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    pulledChunks: () => pulled,
    pulledBytes: () => bytes,
    cancelled: () => wasCancelled,
  };
}

function createRepeatingChunkStream(chunkSizeBytes: number, chunkCount: number): InstrumentedStream {
  let emitted = 0;
  let bytes = 0;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        if (emitted >= chunkCount) {
          controller.close();
          return;
        }
        emitted++;
        bytes += chunkSizeBytes;
        controller.enqueue(new Uint8Array(chunkSizeBytes).fill(0x61));
      },
      cancel() {
        wasCancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    pulledChunks: () => emitted,
    pulledBytes: () => bytes,
    cancelled: () => wasCancelled,
  };
}

interface ReusedBackingStream extends InstrumentedStream {
  readonly backing: Uint8Array<ArrayBuffer>;
}

/**
 * Yields small subarray views into one larger backing buffer, overwriting the entire backing store on every
 * subsequent pull and before closing so any deferred copy or pinned view corrupts the read payload.
 */
function createReusedBackingStream(bytes: Uint8Array<ArrayBuffer>, sliceBytes: number, backingBytes: number): ReusedBackingStream {
  const sliceOffset = 4096;
  assert.ok(sliceOffset + sliceBytes <= backingBytes, 'Slice fits inside the reused backing buffer');
  const backing = new Uint8Array(backingBytes).fill(0x58);
  let offset = 0;
  let pulled = 0;
  let totalBytes = 0;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        // Poison the previously yielded view before producing the next slice or closing the stream.
        backing.fill(0x21);
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + sliceBytes, bytes.byteLength);
        const chunkLength = end - offset;
        backing.set(bytes.subarray(offset, end), sliceOffset);
        offset = end;
        pulled++;
        totalBytes += chunkLength;
        controller.enqueue(backing.subarray(sliceOffset, sliceOffset + chunkLength));
      },
      cancel() {
        wasCancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    backing,
    pulledChunks: () => pulled,
    pulledBytes: () => totalBytes,
    cancelled: () => wasCancelled,
  };
}

interface TestWebhookEnvironment {
  readonly environment: GitHubWebhookEnvironment;
  readonly forwarded: () => readonly Request[];
}

interface WebhookRequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: ReadableStream<Uint8Array<ArrayBuffer>> | null;
}

interface StreamErrorScenario {
  readonly name: string;
  readonly stream: () => ReadableStream<Uint8Array<ArrayBuffer>>;
}

interface RefusalScenario {
  readonly name: string;
  readonly secret: string | undefined;
  readonly method: string;
  readonly expectedStatus: number;
  readonly expectedText: string;
}

function createTestEnvironment(secret: string | undefined): TestWebhookEnvironment {
  const requests: Request[] = [];
  const environment: GitHubWebhookEnvironment = {
    ...(secret === undefined ? {} : { GITHUB_WEBHOOK_SECRET: secret }),
    GITHUB_REPOSITORY: 'owner/site',
    GITHUB_BRANCH: 'main',
    STUDIO_ORIGIN: WORKER_TEST.studioOrigin,
    CONTAINER_TOKEN: WORKER_TEST.containerToken,
    PREVIEW: {
      getByName(name: string) {
        assert.equal(name, 'project');
        return {
          async fetch(request: Request): Promise<Response> {
            requests.push(request);
            return Response.json({ url: request.url, method: request.method, token: request.headers.get('x-studio-token') });
          },
        };
      },
    },
  };
  return { environment, forwarded: () => requests };
}

function webhookRequest(options: WebhookRequestOptions): GitHubWebhookRequest & Pick<Request, 'arrayBuffer'> {
  return {
    method: options.method ?? 'POST',
    headers: options.headers === undefined ? new Headers() : new Headers({ ...options.headers }),
    body: options.body,
    async arrayBuffer(): Promise<ArrayBuffer> {
      throw new Error('Unexpected full-body buffering via request.arrayBuffer()');
    },
  };
}

interface RawHttpResponse {
  readonly status: number;
  readonly previewReached: boolean;
  readonly text: string;
}

interface UnfinishedChunkedOptions {
  readonly fullChunkBytes: number;
  readonly fullChunkCount: number;
  readonly overflowBytes: number;
}

function decodeChunkedHttpBody(rawBody: Buffer): Buffer | undefined {
  const decoded: Buffer[] = [];
  let offset = 0;
  for (let step = 0; step < RAW_RESPONSE_BYTES_MAX; step++) {
    const lineEnd = rawBody.indexOf('\r\n', offset, 'ascii');
    if (lineEnd < 0) {
      return undefined;
    }
    const sizeToken = rawBody.subarray(offset, lineEnd).toString('ascii').split(';')[0]?.trim() ?? '';
    if (!/^[0-9a-fA-F]+$/.test(sizeToken)) {
      return undefined;
    }
    const chunkSize = Number.parseInt(sizeToken, 16);
    if (!Number.isSafeInteger(chunkSize) || chunkSize > RAW_RESPONSE_BYTES_MAX) {
      return undefined;
    }
    offset = lineEnd + 2;
    if (chunkSize === 0) {
      if (rawBody.subarray(offset, offset + 2).toString('ascii') === '\r\n') {
        return Buffer.concat(decoded);
      }
      if (rawBody.indexOf('\r\n\r\n', offset, 'ascii') >= 0) {
        return Buffer.concat(decoded);
      }
      return undefined;
    }
    if (rawBody.length < offset + chunkSize + 2 || rawBody.subarray(offset + chunkSize, offset + chunkSize + 2).toString('ascii') !== '\r\n') {
      return undefined;
    }
    decoded.push(rawBody.subarray(offset, offset + chunkSize));
    offset += chunkSize + 2;
  }
  return undefined;
}

function parseRawHttpResponse(raw: Buffer, options: { readonly closed: boolean }): RawHttpResponse | undefined {
  const separator = raw.indexOf('\r\n\r\n', 0, 'ascii');
  if (separator < 0) {
    return undefined;
  }
  const headerBlock = raw.subarray(0, separator).toString('latin1');
  const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(headerBlock);
  const statusCode = statusMatch?.[1];
  if (statusCode === undefined) {
    return undefined;
  }
  const previewReached = /\r\nx-stub-preview:\s*reached\b/i.test(headerBlock);
  const bodyBuffer = raw.subarray(separator + 4);
  const contentLengthHeader = /\r\ncontent-length:\s*(\d+)/i.exec(headerBlock)?.[1];
  if (contentLengthHeader !== undefined) {
    const expectedBytes = Number(contentLengthHeader);
    if (bodyBuffer.length < expectedBytes) {
      return undefined;
    }
    return { status: Number(statusCode), previewReached, text: bodyBuffer.subarray(0, expectedBytes).toString('utf8') };
  }
  if (/\r\ntransfer-encoding:\s*[^\r\n]*\bchunked\b/i.test(headerBlock)) {
    const decoded = decodeChunkedHttpBody(bodyBuffer);
    if (decoded === undefined) {
      return undefined;
    }
    return { status: Number(statusCode), previewReached, text: decoded.toString('utf8') };
  }
  if (!options.closed) {
    return undefined;
  }
  return { status: Number(statusCode), previewReached, text: bodyBuffer.toString('utf8') };
}

function chunkFrame(byteLength: number): Buffer {
  return Buffer.concat([Buffer.from(`${byteLength.toString(16)}\r\n`, 'ascii'), Buffer.alloc(byteLength, 0x61), Buffer.from('\r\n', 'ascii')]);
}

/**
 * Streams an HTTP/1.1 chunked POST over a raw socket without `Content-Length` and without sending the
 * terminating `0\r\n\r\n` chunk. Receiving `413` before EOF proves the Worker stopped reading early.
 */
async function sendUnfinishedChunkedOversize(runtime: WorkerRuntime, options: UnfinishedChunkedOptions): Promise<RawHttpResponse> {
  const origin = await runtime.origin();
  const port = Number(origin.port || (origin.protocol === 'https:' ? 443 : 80));
  const socket = connect({ host: origin.hostname, port });
  const chunks: Buffer[] = [];
  let bytesReceived = 0;
  let settled = false;
  let wakeWriter: (() => void) | undefined;

  const responsePromise = new Promise<RawHttpResponse>((resolve, reject) => {
    const finish = (outcome: { readonly ok: true; readonly value: RawHttpResponse } | { readonly ok: false; readonly error: Error }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      wakeWriter?.();
      wakeWriter = undefined;
      socket.destroy();
      if (outcome.ok) {
        resolve(outcome.value);
      } else {
        reject(outcome.error);
      }
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: new Error('The Worker did not answer the unfinished chunked oversize webhook in time') });
    }, RAW_RESPONSE_TIMEOUT_MS);
    socket.on('data', (chunk: Buffer) => {
      bytesReceived += chunk.length;
      if (bytesReceived > RAW_RESPONSE_BYTES_MAX) {
        finish({ ok: false, error: new Error('The raw webhook response exceeded its limit') });
        return;
      }
      chunks.push(chunk);
      const parsed = parseRawHttpResponse(Buffer.concat(chunks), { closed: false });
      if (parsed !== undefined) {
        finish({ ok: true, value: parsed });
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      const parsed = parseRawHttpResponse(Buffer.concat(chunks), { closed: true });
      if (parsed !== undefined) {
        finish({ ok: true, value: parsed });
        return;
      }
      finish({ ok: false, error });
    });
    socket.on('close', () => {
      const raw = Buffer.concat(chunks);
      const parsed = parseRawHttpResponse(raw, { closed: true });
      if (parsed !== undefined) {
        finish({ ok: true, value: parsed });
        return;
      }
      finish({ ok: false, error: new Error('The socket closed without a complete HTTP response: ' + raw.toString('latin1', 0, 200)) });
    });
  });

  // Miniflare's entry worker reconstructs `https://studio.test` from `Host` + `X-Forwarded-Proto: https`
  // so the raw socket reaches the production webhook route instead of `worker.ts`'s unknown-host 404.
  const head = Buffer.from(
    `POST ${GITHUB_WEBHOOK_PATH} HTTP/1.1\r\n` +
      'Host: studio.test\r\n' +
      'X-Forwarded-Proto: https\r\n' +
      'Transfer-Encoding: chunked\r\n' +
      'x-github-event: push\r\n' +
      `x-hub-signature-256: sha256=${'0'.repeat(64)}\r\n` +
      'Connection: close\r\n\r\n',
    'ascii',
  );
  const fullFrame = chunkFrame(options.fullChunkBytes);
  const overflowFrame = chunkFrame(options.overflowBytes);

  const writeFrame = async (frame: Buffer): Promise<boolean> => {
    if (settled || socket.destroyed) {
      return false;
    }
    if (socket.write(frame)) {
      return true;
    }
    if (settled || socket.destroyed) {
      return false;
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        socket.off('drain', done);
        socket.off('close', done);
        socket.off('error', done);
        if (wakeWriter === done) {
          wakeWriter = undefined;
        }
        resolve();
      };
      wakeWriter = done;
      socket.on('drain', done);
      socket.on('close', done);
      socket.on('error', done);
    });
    return !settled && !socket.destroyed;
  };

  const writePromise = (async () => {
    if (!(await writeFrame(head))) {
      return;
    }
    for (let index = 0; index < options.fullChunkCount; index++) {
      if (!(await writeFrame(fullFrame))) {
        return;
      }
    }
    await writeFrame(overflowFrame);
    // Intentionally omit the terminating `0\r\n\r\n` chunk and keep the stream open until the Worker answers.
  })();

  const [response] = await Promise.all([responsePromise, writePromise]);
  return response;
}

test('valid smaller chunked delivery preserves exact bytes across split UTF-8 characters', async () => {
  const bytes = pushBytes({ note: 'café 🚀 update' });
  // Split at 1-byte boundaries so every multi-byte UTF-8 sequence crosses chunk boundaries.
  const source = createChunkStream(splitBytes(bytes, 1));
  const { environment, forwarded } = createTestEnvironment(SECRET);
  const response = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(bytes) },
      body: source.stream,
    }),
    environment,
  );
  assert.equal(response.status, 200);
  assert.equal(source.cancelled(), false);
  assert.equal(source.pulledBytes(), bytes.byteLength);
  assert.equal(forwarded().length, 1);
  assert.equal(forwarded()[0]?.url, WORKER_TEST.studioOrigin + GITHUB_PUSH_INTERNAL_PATH);
  assert.equal(forwarded()[0]?.headers.get('x-studio-token'), WORKER_TEST.containerToken);
});

test('exact 1 MiB chunked delivery without Content-Length verifies signature and forwards push', async () => {
  const bytes = exactSizePushBytes(GITHUB_WEBHOOK_LIMITS.bodyBytesMax);
  const source = createChunkStream(splitBytes(bytes, CHUNK_SIZE_BYTES));
  const { environment, forwarded } = createTestEnvironment(SECRET);
  const response = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(bytes) },
      body: source.stream,
    }),
    environment,
  );
  assert.equal(response.status, 200);
  assert.equal(source.cancelled(), false);
  assert.equal(source.pulledBytes(), GITHUB_WEBHOOK_LIMITS.bodyBytesMax);
  assert.equal(forwarded().length, 1);
});

test('chunked oversize delivery without Content-Length stops and cancels on the first overflowing chunk', async () => {
  // 16 chunks of 64 KiB hit 1 MiB exactly; chunk 17 crosses the limit, leaving 83 chunks unread.
  const source = createRepeatingChunkStream(CHUNK_SIZE_BYTES, 100);
  const { environment, forwarded } = createTestEnvironment(SECRET);
  const response = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
      body: source.stream,
    }),
    environment,
  );
  assert.equal(response.status, 413);
  assert.equal(await response.text(), 'Payload too large');
  assert.equal(source.cancelled(), true);
  assert.equal(source.pulledChunks(), 17);
  assert.equal(source.pulledBytes(), 17 * CHUNK_SIZE_BYTES);
  assert.equal(forwarded().length, 0);
});

test('understated Content-Length still enforces the 1 MiB byte limit incrementally and cancels early', async () => {
  const source = createRepeatingChunkStream(CHUNK_SIZE_BYTES, 100);
  const { environment, forwarded } = createTestEnvironment(SECRET);
  const response = await handleGitHubWebhook(
    webhookRequest({
      headers: {
        'content-length': '32',
        'x-github-event': 'push',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      },
      body: source.stream,
    }),
    environment,
  );
  assert.equal(response.status, 413);
  assert.equal(await response.text(), 'Payload too large');
  assert.equal(source.cancelled(), true);
  assert.equal(source.pulledChunks(), 17);
  assert.equal(forwarded().length, 0);
});

test('declared oversize Content-Length rejects immediately without reading any stream chunks', async () => {
  for (const header of [String(GITHUB_WEBHOOK_LIMITS.bodyBytesMax + 1), '9007199254740993', '99999999999999999999']) {
    const source = createRepeatingChunkStream(CHUNK_SIZE_BYTES, 10);
    const { environment, forwarded } = createTestEnvironment(SECRET);
    const response = await handleGitHubWebhook(
      webhookRequest({
        headers: {
          'content-length': header,
          'x-github-event': 'push',
          'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
        },
        body: source.stream,
      }),
      environment,
    );
    assert.equal(response.status, 413, `Content-Length ${header}`);
    assert.equal(source.pulledChunks(), 0, `Content-Length ${header} must not pull chunks`);
    assert.equal(source.cancelled(), true, `Content-Length ${header} must cancel body`);
    assert.equal(forwarded().length, 0);
  }
});

test('malformed Content-Length falls back to incremental streaming for both valid and oversize bodies', async () => {
  const validBytes = pushBytes();
  for (const header of ['abc', '-5', '10, 10', '']) {
    const validSource = createChunkStream(splitBytes(validBytes, 16));
    const validEnvironment = createTestEnvironment(SECRET);
    const validResponse = await handleGitHubWebhook(
      webhookRequest({
        headers: {
          'content-length': header,
          'x-github-event': 'push',
          'x-hub-signature-256': signedBytes(validBytes),
        },
        body: validSource.stream,
      }),
      validEnvironment.environment,
    );
    assert.equal(validResponse.status, 200, `valid body with malformed Content-Length ${JSON.stringify(header)}`);
    assert.equal(validEnvironment.forwarded().length, 1);

    const oversizeSource = createRepeatingChunkStream(CHUNK_SIZE_BYTES, 40);
    const oversizeEnvironment = createTestEnvironment(SECRET);
    const oversizeResponse = await handleGitHubWebhook(
      webhookRequest({
        headers: {
          'content-length': header,
          'x-github-event': 'push',
          'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
        },
        body: oversizeSource.stream,
      }),
      oversizeEnvironment.environment,
    );
    assert.equal(oversizeResponse.status, 413, `oversize body with malformed Content-Length ${JSON.stringify(header)}`);
    assert.equal(oversizeSource.cancelled(), true);
    assert.equal(oversizeSource.pulledChunks(), 17);
    assert.equal(oversizeEnvironment.forwarded().length, 0);
  }
});

test('stream errors return 400 without waking the container, including mid-body failures and failing cancel', async () => {
  const cases: readonly StreamErrorScenario[] = [
    {
      name: 'error on first read',
      stream: () =>
        new ReadableStream<Uint8Array<ArrayBuffer>>(
          {
            pull(controller) {
              controller.error(new Error('reset before first byte'));
            },
          },
          { highWaterMark: 0 },
        ),
    },
    {
      name: 'error mid-body after partial chunks',
      stream: () => {
        let pulled = 0;
        return new ReadableStream<Uint8Array<ArrayBuffer>>(
          {
            pull(controller) {
              pulled++;
              if (pulled <= 2) {
                controller.enqueue(new TextEncoder().encode('{"ref":"refs/heads/main"'));
                return;
              }
              controller.error(new Error('stream aborted mid-body'));
            },
          },
          { highWaterMark: 0 },
        );
      },
    },
    {
      name: 'error followed by rejecting cancel',
      stream: () =>
        new ReadableStream<Uint8Array<ArrayBuffer>>(
          {
            pull(controller) {
              controller.error(new Error('broken pipe'));
            },
            cancel() {
              return Promise.reject(new Error('cancel failed too'));
            },
          },
          { highWaterMark: 0 },
        ),
    },
  ];
  for (const scenario of cases) {
    const { environment, forwarded } = createTestEnvironment(SECRET);
    const response = await handleGitHubWebhook(
      webhookRequest({
        headers: { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
        body: scenario.stream(),
      }),
      environment,
    );
    assert.equal(response.status, 400, scenario.name);
    assert.equal(await response.text(), 'Invalid request body');
    assert.equal(forwarded().length, 0, scenario.name);
  }
});

test('excessive empty chunks and locked streams are rejected with 400 without looping', async () => {
  let emptyPulled = 0;
  let emptyCancelled = false;
  const emptyStorm = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        emptyPulled++;
        controller.enqueue(new Uint8Array(0));
      },
      cancel() {
        emptyCancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const emptyEnvironment = createTestEnvironment(SECRET);
  const emptyResponse = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
      body: emptyStorm,
    }),
    emptyEnvironment.environment,
  );
  assert.equal(emptyResponse.status, 400);
  assert.equal(emptyCancelled, true);
  assert.equal(emptyPulled, WEBHOOK_BODY_LIMITS.emptyChunksMax + 1);
  assert.equal(emptyEnvironment.forwarded().length, 0);

  const lockedStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(pushBytes());
      controller.close();
    },
  });
  const activeReader = lockedStream.getReader();
  try {
    const lockedEnvironment = createTestEnvironment(SECRET);
    const lockedResponse = await handleGitHubWebhook(
      webhookRequest({
        headers: { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
        body: lockedStream,
      }),
      lockedEnvironment.environment,
    );
    assert.equal(lockedResponse.status, 400);
    assert.equal(lockedEnvironment.forwarded().length, 0);
  } finally {
    await activeReader.cancel();
    activeReader.releaseLock();
  }
});

test('exact 1 MiB body with bad signature returns 401 and empty null body preserves ping/push behavior', async () => {
  const exactBytes = exactSizePushBytes(GITHUB_WEBHOOK_LIMITS.bodyBytesMax);
  const badSignatureEnvironment = createTestEnvironment(SECRET);
  const badSignatureResponse = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
      body: createChunkStream(splitBytes(exactBytes, CHUNK_SIZE_BYTES)).stream,
    }),
    badSignatureEnvironment.environment,
  );
  assert.equal(badSignatureResponse.status, 401);
  assert.equal(badSignatureEnvironment.forwarded().length, 0);

  const emptySignature = signedBytes(new Uint8Array(0));
  const pingEnvironment = createTestEnvironment(SECRET);
  const pingResponse = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'ping', 'x-hub-signature-256': emptySignature },
      body: null,
    }),
    pingEnvironment.environment,
  );
  assert.equal(pingResponse.status, 204);
  assert.equal(pingEnvironment.forwarded().length, 0);

  const pushEnvironment = createTestEnvironment(SECRET);
  const pushResponse = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'push', 'x-hub-signature-256': emptySignature },
      body: null,
    }),
    pushEnvironment.environment,
  );
  assert.equal(pushResponse.status, 400);
  assert.equal(pushEnvironment.forwarded().length, 0);
});

test('many 1-byte chunks across multiple buffer growths preserve exact bytes without retaining chunk arrays', async () => {
  const bytes = exactSizePushBytes(20_000);
  const source = createChunkStream(splitBytes(bytes, 1));
  const { environment, forwarded } = createTestEnvironment(SECRET);
  const response = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(bytes) },
      body: source.stream,
    }),
    environment,
  );
  assert.equal(response.status, 200);
  assert.equal(source.cancelled(), false);
  assert.equal(source.pulledChunks(), bytes.byteLength);
  assert.equal(source.pulledBytes(), bytes.byteLength);
  assert.equal(forwarded().length, 1);
});

test('views into a large reused backing buffer are copied immediately instead of pinned or mutated', async () => {
  const bytes = exactSizePushBytes(9_000);
  const source = createReusedBackingStream(bytes, 128, CHUNK_SIZE_BYTES);
  const { environment, forwarded } = createTestEnvironment(SECRET);
  const response = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(bytes) },
      body: source.stream,
    }),
    environment,
  );
  assert.equal(response.status, 200);
  assert.equal(source.cancelled(), false);
  assert.equal(source.pulledBytes(), bytes.byteLength);
  assert.equal(forwarded().length, 1);

  const smallBytes = pushBytes({ note: 'small view in large backing store' });
  const smallSource = createReusedBackingStream(smallBytes, 32, CHUNK_SIZE_BYTES);
  const bodyResult = await readWebhookBody({ headers: new Headers(), body: smallSource.stream });
  assert.ok(bodyResult.kind === 'ok', 'Expected ok webhook body result');
  assert.equal(Buffer.compare(bodyResult.body, smallBytes), 0);
  assert.notEqual(bodyResult.body.buffer, smallSource.backing.buffer);
  assert.ok(bodyResult.body.buffer.byteLength <= WEBHOOK_BODY_LIMITS.initialBufferBytes);
});

test('disabled webhook and unsupported method drain small bodies but stop early on understated or chunked oversize bodies', async () => {
  const scenarios: readonly RefusalScenario[] = [
    { name: 'disabled webhook', secret: undefined, method: 'POST', expectedStatus: 404, expectedText: 'Not found' },
    { name: 'short webhook secret', secret: 'too-short', method: 'POST', expectedStatus: 404, expectedText: 'Not found' },
    { name: 'unsupported method', secret: SECRET, method: 'PUT', expectedStatus: 405, expectedText: 'Method not allowed' },
  ];
  const smallBytes = pushBytes();

  for (const scenario of scenarios) {
    // Small body with matching Content-Length is drained completely to preserve the Windows refusal workaround.
    const smallSource = createChunkStream(splitBytes(smallBytes, 16));
    const smallEnvironment = createTestEnvironment(scenario.secret);
    assert.equal('GITHUB_WEBHOOK_SECRET' in smallEnvironment.environment, scenario.secret !== undefined, `${scenario.name}: secret presence`);
    assert.equal(smallEnvironment.environment.GITHUB_WEBHOOK_SECRET, scenario.secret, `${scenario.name}: secret value`);
    const smallResponse = await handleGitHubWebhook(
      webhookRequest({
        method: scenario.method,
        headers: { 'content-length': String(smallBytes.byteLength) },
        body: smallSource.stream,
      }),
      smallEnvironment.environment,
    );
    assert.equal(smallResponse.status, scenario.expectedStatus, `${scenario.name}: small body status`);
    assert.equal(await smallResponse.text(), scenario.expectedText, `${scenario.name}: small body text`);
    assert.equal(smallSource.cancelled(), false, `${scenario.name}: small body drained without cancel`);
    assert.equal(smallSource.pulledBytes(), smallBytes.byteLength, `${scenario.name}: small body drained completely`);
    assert.equal(smallEnvironment.forwarded().length, 0);

    // Understated Content-Length and absent Content-Length both stop and cancel on chunk 17 without calling arrayBuffer().
    const oversizeHeaders: readonly Readonly<Record<string, string>>[] = [{ 'content-length': '32' }, {}];
    for (const headers of oversizeHeaders) {
      const oversizeSource = createRepeatingChunkStream(CHUNK_SIZE_BYTES, 100);
      const oversizeEnvironment = createTestEnvironment(scenario.secret);
      const oversizeResponse = await handleGitHubWebhook(
        webhookRequest({
          method: scenario.method,
          headers,
          body: oversizeSource.stream,
        }),
        oversizeEnvironment.environment,
      );
      assert.equal(oversizeResponse.status, scenario.expectedStatus, `${scenario.name}: oversize status`);
      assert.equal(await oversizeResponse.text(), scenario.expectedText, `${scenario.name}: oversize text`);
      assert.equal(oversizeSource.cancelled(), true, `${scenario.name}: oversize stream cancelled early`);
      assert.equal(oversizeSource.pulledChunks(), 17, `${scenario.name}: stopped on first overflowing chunk`);
      assert.equal(oversizeEnvironment.forwarded().length, 0);
    }

    // Declared oversize Content-Length cancels immediately without pulling any chunks.
    const declaredSource = createRepeatingChunkStream(CHUNK_SIZE_BYTES, 10);
    const declaredEnvironment = createTestEnvironment(scenario.secret);
    const declaredResponse = await handleGitHubWebhook(
      webhookRequest({
        method: scenario.method,
        headers: { 'content-length': String(GITHUB_WEBHOOK_LIMITS.bodyBytesMax + 1) },
        body: declaredSource.stream,
      }),
      declaredEnvironment.environment,
    );
    assert.equal(declaredResponse.status, scenario.expectedStatus, `${scenario.name}: declared oversize status`);
    assert.equal(declaredSource.pulledChunks(), 0, `${scenario.name}: declared oversize pulled no chunks`);
    assert.equal(declaredSource.cancelled(), true, `${scenario.name}: declared oversize cancelled body`);
    assert.equal(declaredEnvironment.forwarded().length, 0);

    // A stream error during refusal drain still answers with the intended 404/405 status.
    const erroredEnvironment = createTestEnvironment(scenario.secret);
    const erroredResponse = await handleGitHubWebhook(
      webhookRequest({
        method: scenario.method,
        headers: { 'content-length': '32' },
        body: new ReadableStream<Uint8Array<ArrayBuffer>>(
          {
            pull(controller) {
              controller.error(new Error('reset during refusal drain'));
            },
          },
          { highWaterMark: 0 },
        ),
      }),
      erroredEnvironment.environment,
    );
    assert.equal(erroredResponse.status, scenario.expectedStatus, `${scenario.name}: errored drain status`);
    assert.equal(erroredEnvironment.forwarded().length, 0);
  }
});

test(
  'shipped Worker enforces the 1 MiB webhook limit incrementally and answers 413 before chunked EOF',
  { timeout: WORKER_RUNTIME_LIMITS.testFileMs },
  async (context) => {
    const runtime = await startWorkerRuntime({ vars: { GITHUB_WEBHOOK_SECRET: SECRET } });
    context.after(() => runtime.dispose());
    const address = WORKER_TEST.studioOrigin + GITHUB_WEBHOOK_PATH;

    await context.test('valid smaller signed push reaches the preview container', async () => {
      const bytes = pushBytes();
      const response = await runtime.fetch(address, {
        method: 'POST',
        headers: { 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(bytes) },
        body: bytes,
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-stub-preview'), 'reached');
      await response.text();
    });

    await context.test('exact 1 MiB streamed body without Content-Length verifies signature and reaches the container', async () => {
      const bytes = exactSizePushBytes(GITHUB_WEBHOOK_LIMITS.bodyBytesMax);
      const response = await runtime.direct({
        url: address,
        method: 'POST',
        headers: { 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(bytes) },
        body: Buffer.from(bytes).toString('base64'),
        streamed: true,
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-stub-preview'), 'reached');
      await response.text();
    });

    await context.test('1 MiB + 1 byte streamed body without Content-Length or with understated Content-Length returns 413', async () => {
      const oversize = new Uint8Array(GITHUB_WEBHOOK_LIMITS.bodyBytesMax + 1).fill(0x61);
      const encoded = Buffer.from(oversize).toString('base64');
      const oversizeHeaders: readonly Readonly<Record<string, string>>[] = [
        { 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(oversize) },
        { 'content-length': '16', 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(oversize) },
      ];
      for (const headers of oversizeHeaders) {
        const response = await runtime.direct({
          url: address,
          method: 'POST',
          headers,
          body: encoded,
          streamed: true,
        });
        assert.equal(response.status, 413);
        assert.equal(response.headers.get('x-stub-preview'), null);
        assert.equal(await response.text(), 'Payload too large');
      }
    });

    await context.test('declared oversize Content-Length returns 413 without reaching the container', async () => {
      const small = Buffer.from('tiny').toString('base64');
      for (const header of [String(GITHUB_WEBHOOK_LIMITS.bodyBytesMax + 1), '9007199254740993']) {
        const response = await runtime.direct({
          url: address,
          method: 'POST',
          headers: { 'content-length': header, 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
          body: small,
          streamed: true,
        });
        assert.equal(response.status, 413, header);
        assert.equal(response.headers.get('x-stub-preview'), null);
        assert.equal(await response.text(), 'Payload too large');
      }
    });

    await context.test('unsupported method with understated Content-Length returns 405 without buffering unbounded input', async () => {
      const oversize = new Uint8Array(GITHUB_WEBHOOK_LIMITS.bodyBytesMax + 1).fill(0x61);
      const response = await runtime.direct({
        url: address,
        method: 'PUT',
        headers: { 'content-length': '16' },
        body: Buffer.from(oversize).toString('base64'),
        streamed: true,
      });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('x-stub-preview'), null);
      assert.equal(await response.text(), 'Method not allowed');
    });

    assert.deepEqual(runtime.unexpectedLogs([]), [], 'Normal and direct webhook deliveries logged no unexpected warnings or errors');

    await context.test('unfinished chunked oversize upload without Content-Length receives 413 before EOF', async () => {
      // 16 chunks of 64 KiB reach 1 MiB exactly; one 1 KiB chunk crosses the limit with no terminating zero-length chunk.
      const response = await sendUnfinishedChunkedOversize(runtime, { fullChunkBytes: CHUNK_SIZE_BYTES, fullChunkCount: 16, overflowBytes: 1024 });
      assert.equal(response.status, 413);
      assert.equal(response.previewReached, false);
      assert.equal(response.text, 'Payload too large');
    });

    assert.deepEqual(runtime.unexpectedLogs([/disconnected/i, /broken pipe/i]), [], 'Unfinished chunked upload logged no unexpected warnings or errors');
  },
);

test(
  'disabled webhook in the shipped Worker returns 404 with bounded drain on understated Content-Length',
  { timeout: WORKER_RUNTIME_LIMITS.testFileMs },
  async (context) => {
    const runtime = await startWorkerRuntime();
    context.after(() => runtime.dispose());
    const address = WORKER_TEST.studioOrigin + GITHUB_WEBHOOK_PATH;
    const oversize = new Uint8Array(GITHUB_WEBHOOK_LIMITS.bodyBytesMax + 1).fill(0x61);
    const response = await runtime.direct({
      url: address,
      method: 'POST',
      headers: { 'content-length': '16' },
      body: Buffer.from(oversize).toString('base64'),
      streamed: true,
    });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('x-stub-preview'), null);
    assert.equal(await response.text(), 'Not found');
    assert.deepEqual(runtime.unexpectedLogs([]), [], 'Disabled webhook refusal logged no unexpected warnings or errors');
  },
);
