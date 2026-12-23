// Goal: GitHub webhook ingestion enforces the 1 MiB body limit incrementally during streaming rather than
// buffering an unbounded request first, cancels oversized or broken streams early without waking the preview
// container, and preserves exact-byte HMAC-SHA256 verification and valid delivery behavior up to the boundary.
// Method: first drive the production webhook handler (`handleGitHubWebhook`) with instrumented ReadableStreams
// whose `pull` and `cancel` counts prove exact early termination, exact-boundary acceptance, chunk-split UTF-8
// preservation, and stream-error handling. Then run the shipped Worker in workerd (`startWorkerRuntime`),
// covering valid smaller bodies, exact 1 MiB streamed deliveries, understated and oversized Content-Length
// headers, and a real HTTP/1.1 chunked oversize upload that never sends its terminating zero-length chunk so
// receiving 413 proves early termination through the production Worker entry.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { connect } from 'node:net';
import { test } from 'node:test';
import { handleGitHubWebhook, WEBHOOK_BODY_LIMITS, type GitHubWebhookEnvironment, type GitHubWebhookRequest } from '../src/cloudflare/githubWebhook';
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

function createTestEnvironment(secret: string | undefined = SECRET): TestWebhookEnvironment {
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

function webhookRequest(options: WebhookRequestOptions): GitHubWebhookRequest {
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

function parseRawHttpResponse(raw: string, options: { readonly closed: boolean }): RawHttpResponse | undefined {
  const separator = raw.indexOf('\r\n\r\n');
  if (separator < 0) {
    return undefined;
  }
  const headerBlock = raw.slice(0, separator);
  const statusMatch = /^HTTP\/1\.1 (\d{3})/.exec(headerBlock);
  const statusCode = statusMatch?.[1];
  if (statusCode === undefined) {
    return undefined;
  }
  const contentLengthHeader = /\r\ncontent-length:\s*(\d+)/i.exec(headerBlock)?.[1];
  const bodyText = raw.slice(separator + 4);
  if (contentLengthHeader !== undefined) {
    const expectedBytes = Number(contentLengthHeader);
    if (Buffer.byteLength(bodyText, 'latin1') < expectedBytes) {
      return undefined;
    }
    const previewReached = /\r\nx-stub-preview:\s*reached/i.test(headerBlock);
    return { status: Number(statusCode), previewReached, text: bodyText.slice(0, expectedBytes) };
  }
  if (!options.closed) {
    return undefined;
  }
  const previewReached = /\r\nx-stub-preview:\s*reached/i.test(headerBlock);
  return { status: Number(statusCode), previewReached, text: bodyText };
}

/**
 * Streams an HTTP/1.1 chunked POST over a raw socket without `Content-Length` and without sending the
 * terminating `0\r\n\r\n` chunk. Receiving `413` before EOF proves the Worker stopped reading early.
 */
async function sendUnfinishedChunkedOversize(runtime: WorkerRuntime, chunkSizeBytes: number, chunkCount: number): Promise<RawHttpResponse> {
  const origin = await runtime.origin();
  const socket = connect({ host: origin.hostname, port: Number(origin.port) });
  const chunks: Buffer[] = [];
  let bytesReceived = 0;
  let settled = false;

  const responsePromise = new Promise<RawHttpResponse>((resolve, reject) => {
    const finish = (outcome: { readonly ok: true; readonly value: RawHttpResponse } | { readonly ok: false; readonly error: Error }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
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
      const parsed = parseRawHttpResponse(Buffer.concat(chunks).toString('latin1'), { closed: false });
      if (parsed !== undefined) {
        finish({ ok: true, value: parsed });
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      const parsed = parseRawHttpResponse(Buffer.concat(chunks).toString('latin1'), { closed: true });
      if (parsed !== undefined) {
        finish({ ok: true, value: parsed });
        return;
      }
      finish({ ok: false, error });
    });
    socket.on('close', () => {
      const raw = Buffer.concat(chunks).toString('latin1');
      const parsed = parseRawHttpResponse(raw, { closed: true });
      if (parsed !== undefined) {
        finish({ ok: true, value: parsed });
        return;
      }
      finish({ ok: false, error: new Error('The socket closed without a complete HTTP response: ' + raw.slice(0, 200)) });
    });
  });

  const head =
    `POST ${GITHUB_WEBHOOK_PATH} HTTP/1.1\r\n` +
    'Host: studio.test\r\n' +
    'Transfer-Encoding: chunked\r\n' +
    'x-github-event: push\r\n' +
    `x-hub-signature-256: sha256=${'0'.repeat(64)}\r\n` +
    'Connection: close\r\n\r\n';
  const chunkFrame = Buffer.concat([
    Buffer.from(`${chunkSizeBytes.toString(16)}\r\n`, 'ascii'),
    Buffer.alloc(chunkSizeBytes, 0x61),
    Buffer.from('\r\n', 'ascii'),
  ]);
  const writePromise = (async () => {
    if (settled || socket.destroyed) {
      return;
    }
    socket.write(head);
    for (let index = 0; index < chunkCount; index++) {
      if (settled || socket.destroyed) {
        return;
      }
      if (!socket.write(chunkFrame)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            socket.off('drain', done);
            socket.off('close', done);
            socket.off('error', done);
            resolve();
          };
          socket.on('drain', done);
          socket.on('close', done);
          socket.on('error', done);
        });
      }
    }
    // Intentionally omit the terminating `0\r\n\r\n` chunk and keep the stream open until the Worker answers.
  })();

  const [response] = await Promise.all([responsePromise, writePromise]);
  return response;
}

test('valid smaller chunked delivery preserves exact bytes across split UTF-8 characters', async () => {
  const bytes = pushBytes({ note: 'café 🚀 update' });
  // Split at 1-byte boundaries so every multi-byte UTF-8 sequence crosses chunk boundaries.
  const source = createChunkStream(splitBytes(bytes, 1));
  const { environment, forwarded } = createTestEnvironment();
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
  const { environment, forwarded } = createTestEnvironment();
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
  const { environment, forwarded } = createTestEnvironment();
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
  const { environment, forwarded } = createTestEnvironment();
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
    const { environment, forwarded } = createTestEnvironment();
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
    const validEnvironment = createTestEnvironment();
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
    const oversizeEnvironment = createTestEnvironment();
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
    const { environment, forwarded } = createTestEnvironment();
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
  const emptyEnvironment = createTestEnvironment();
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
    const lockedEnvironment = createTestEnvironment();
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
  const badSignatureEnvironment = createTestEnvironment();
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
  const pingEnvironment = createTestEnvironment();
  const pingResponse = await handleGitHubWebhook(
    webhookRequest({
      headers: { 'x-github-event': 'ping', 'x-hub-signature-256': emptySignature },
      body: null,
    }),
    pingEnvironment.environment,
  );
  assert.equal(pingResponse.status, 204);
  assert.equal(pingEnvironment.forwarded().length, 0);

  const pushEnvironment = createTestEnvironment();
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
      for (const headers of [
        { 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(oversize) },
        { 'content-length': '16', 'x-github-event': 'push', 'x-hub-signature-256': signedBytes(oversize) },
      ]) {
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

    assert.deepEqual(runtime.unexpectedLogs([]), [], 'Normal and direct webhook deliveries logged no unexpected warnings or errors');

    await context.test('unfinished chunked oversize upload without Content-Length receives 413 before EOF', async () => {
      // 17 chunks of 64 KiB cross the 1 MiB limit; no terminating zero-length chunk is ever sent.
      const response = await sendUnfinishedChunkedOversize(runtime, CHUNK_SIZE_BYTES, 17);
      assert.equal(response.status, 413);
      assert.equal(response.previewReached, false);
      assert.equal(response.text, 'Payload too large');
    });

    assert.deepEqual(runtime.unexpectedLogs([/disconnected/i, /broken pipe/i]), [], 'Unfinished chunked upload logged no unexpected warnings or errors');
  },
);
