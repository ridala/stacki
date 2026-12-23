import { assert } from '../../vendor/stacki/shared/core/assert';
import {
  GITHUB_PUSH_INTERNAL_PATH,
  GITHUB_WEBHOOK_LIMITS,
  githubPushFollowed,
  githubSignatureValid,
  parseGitHubPush,
} from '../features/history/gitWorkspaceContract';
import { REFUSED_BODY_BYTES_MAX } from './requestBody';

export const WEBHOOK_BODY_LIMITS = {
  /** Maximum empty chunks tolerated before treating a stalled stream as unreadable. */
  emptyChunksMax: 1024,
  /** Starting capacity for the single growing body buffer; avoids allocating 1 MiB for small probes. */
  initialBufferBytes: 4096,
} as const satisfies Record<string, number>;

/** Minimum request surface needed to verify and ingest a GitHub webhook delivery. */
export type GitHubWebhookRequest = Pick<Request, 'method' | 'headers' | 'body'>;

/** Minimum environment surface needed to verify and forward a GitHub push delivery. */
export interface GitHubWebhookEnvironment {
  readonly GITHUB_WEBHOOK_SECRET?: string;
  readonly GITHUB_REPOSITORY: string;
  readonly GITHUB_BRANCH: string;
  readonly STUDIO_ORIGIN: string;
  readonly CONTAINER_TOKEN: string;
  readonly PREVIEW: {
    getByName(name: string): {
      fetch(request: Request): Promise<Response>;
    };
  };
}

export type WebhookBodyResult =
  | { readonly kind: 'ok'; readonly body: Uint8Array<ArrayBuffer> }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'unreadable' };

type StreamStep = { readonly kind: 'done' } | { readonly kind: 'chunk'; readonly value: Uint8Array } | { readonly kind: 'error' };
type StreamConsumeOutcome = 'ok' | 'too-large' | 'unreadable';

// A push to the published branch makes the container take it in at once, so a developer's push never
// leaves the people editing on an old copy until they publish. GitHub signs each delivery with the hook's
// secret (X-Hub-Signature-256, HMAC-SHA256 over the raw body); the secret lives only in
// `wrangler secret put GITHUB_WEBHOOK_SECRET`. Without it the route does not exist.
export async function handleGitHubWebhook(request: GitHubWebhookRequest, environment: GitHubWebhookEnvironment): Promise<Response> {
  const secret = environment.GITHUB_WEBHOOK_SECRET ?? '';
  if (secret.length < GITHUB_WEBHOOK_LIMITS.secretBytesMin) {
    await drainWebhookBody(request, REFUSED_BODY_BYTES_MAX);
    return new Response('Not found', { status: 404 });
  }
  if (request.method !== 'POST') {
    await drainWebhookBody(request, REFUSED_BODY_BYTES_MAX);
    return new Response('Method not allowed', { status: 405 });
  }
  const bodyResult = await readWebhookBody(request, GITHUB_WEBHOOK_LIMITS.bodyBytesMax);
  switch (bodyResult.kind) {
    case 'too-large':
      return new Response('Payload too large', { status: 413 });
    case 'unreadable':
      return new Response('Invalid request body', { status: 400 });
    case 'ok':
      break;
  }
  const body = bodyResult.body;
  if (!(await githubSignatureValid(secret, request.headers.get('x-hub-signature-256'), body))) {
    return new Response('Invalid signature', { status: 401 });
  }
  const event = request.headers.get('x-github-event');
  if (event === 'ping') {
    return new Response(null, { status: 204 });
  }
  if (event !== 'push') {
    return new Response('Ignored event', { status: 202 });
  }
  const push = parseGitHubPush(new TextDecoder().decode(body));
  if (push === undefined) {
    return new Response('Invalid push', { status: 400 });
  }
  if (!githubPushFollowed(push, environment)) {
    return new Response('Ignored push', { status: 202 });
  }
  // The object answers at once and follows on its own time: a cold container takes longer than GitHub waits.
  return environment.PREVIEW.getByName('project').fetch(
    new Request(environment.STUDIO_ORIGIN + GITHUB_PUSH_INTERNAL_PATH, { method: 'POST', headers: { 'x-studio-token': environment.CONTAINER_TOKEN } }),
  );
}

/**
 * Reads a webhook body incrementally up to `limitBytes` into a single bounded buffer, cancelling the
 * stream as soon as the byte limit is exceeded so absent or understated `Content-Length` headers
 * cannot buffer unbounded input and small views cannot pin large backing buffers.
 */
export async function readWebhookBody(
  request: Pick<Request, 'body' | 'headers'>,
  limitBytes: number = GITHUB_WEBHOOK_LIMITS.bodyBytesMax,
): Promise<WebhookBodyResult> {
  let buffer: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  let totalBytes = 0;
  const outcome = await consumeWebhookStream(request, limitBytes, (chunk, offsetBytes, nextTotalBytes) => {
    if (nextTotalBytes > buffer.byteLength) {
      buffer = growWebhookBuffer(buffer, offsetBytes, nextTotalBytes, limitBytes);
    }
    buffer.set(chunk, offsetBytes);
    totalBytes = nextTotalBytes;
  });
  switch (outcome) {
    case 'ok': {
      assert(totalBytes <= limitBytes, 'Buffered webhook body stays within byte limit');
      assert(totalBytes <= buffer.byteLength, 'Buffered webhook body fits within allocated buffer');
      const body = totalBytes === buffer.byteLength ? buffer : buffer.subarray(0, totalBytes);
      return { kind: 'ok', body };
    }
    case 'too-large':
      return { kind: 'too-large' };
    case 'unreadable':
      return { kind: 'unreadable' };
  }
}

// Refused requests drain small bodies before answering so Windows does not reset the connection on
// unread bytes (requestBody.ts), while still enforcing the byte bound incrementally without buffering.
async function drainWebhookBody(request: Pick<Request, 'body' | 'headers'>, limitBytes: number): Promise<void> {
  await consumeWebhookStream(request, limitBytes);
}

async function consumeWebhookStream(
  request: Pick<Request, 'body' | 'headers'>,
  limitBytes: number,
  onChunk?: (chunk: Uint8Array, offsetBytes: number, nextTotalBytes: number) => void,
): Promise<StreamConsumeOutcome> {
  assert(Number.isSafeInteger(limitBytes), 'Webhook body limit must be a safe integer');
  assert(limitBytes >= 0, 'Webhook body limit must be non-negative');
  if (declaredLengthOversized(request.headers.get('content-length'), limitBytes)) {
    await cancelTarget(request.body, 'Payload too large');
    return 'too-large';
  }
  const stream = request.body;
  if (stream === null) {
    return 'ok';
  }
  if (stream.locked) {
    return 'unreadable';
  }
  const reader = stream.getReader();
  let totalBytes = 0;
  let emptyChunks = 0;
  // Every non-empty chunk adds at least one byte and empty chunks are bounded separately, so this cap is unreachable for valid streams.
  const readsMax = limitBytes + WEBHOOK_BODY_LIMITS.emptyChunksMax + 2;
  try {
    for (let read = 0; read < readsMax; read++) {
      const step = await readNextChunk(reader);
      switch (step.kind) {
        case 'done':
          return 'ok';
        case 'error':
          await cancelTarget(reader, 'Stream read failed');
          return 'unreadable';
        case 'chunk':
          break;
      }
      if (step.value.byteLength === 0) {
        emptyChunks++;
        if (emptyChunks > WEBHOOK_BODY_LIMITS.emptyChunksMax) {
          await cancelTarget(reader, 'Too many empty chunks');
          return 'unreadable';
        }
        continue;
      }
      const nextTotalBytes = totalBytes + step.value.byteLength;
      if (nextTotalBytes > limitBytes) {
        await cancelTarget(reader, 'Payload too large');
        return 'too-large';
      }
      onChunk?.(step.value, totalBytes, nextTotalBytes);
      totalBytes = nextTotalBytes;
    }
    await cancelTarget(reader, 'Read bound exceeded');
    return 'unreadable';
  } finally {
    reader.releaseLock();
  }
}

function growWebhookBuffer(current: Uint8Array<ArrayBuffer>, usedBytes: number, requiredBytes: number, limitBytes: number): Uint8Array<ArrayBuffer> {
  assert(requiredBytes <= limitBytes, 'Webhook buffer growth stays within byte limit');
  assert(usedBytes <= current.byteLength, 'Used webhook bytes fit in current buffer');
  const doubled = current.byteLength === 0 ? WEBHOOK_BODY_LIMITS.initialBufferBytes : current.byteLength * 2;
  const targetBytes = Math.min(limitBytes, Math.max(doubled, requiredBytes));
  const next = new Uint8Array(targetBytes);
  if (usedBytes > 0) {
    next.set(current.subarray(0, usedBytes), 0);
  }
  return next;
}

function declaredLengthOversized(header: string | null, limitBytes: number): boolean {
  if (header === null) {
    return false;
  }
  const trimmed = header.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    return false;
  }
  const digits = trimmed.replace(/^0+/, '') || '0';
  if (digits.length > 16) {
    return true;
  }
  const bytes = Number(digits);
  if (!Number.isSafeInteger(bytes)) {
    return true;
  }
  return bytes > limitBytes;
}

async function readNextChunk(reader: { read(): Promise<{ readonly done: boolean; readonly value?: unknown }> }): Promise<StreamStep> {
  let step: { readonly done: boolean; readonly value?: unknown };
  try {
    step = await reader.read();
  } catch {
    return { kind: 'error' };
  }
  if (step.done) {
    return { kind: 'done' };
  }
  const value: unknown = step.value;
  if (!(value instanceof Uint8Array)) {
    return { kind: 'error' };
  }
  return { kind: 'chunk', value };
}

async function cancelTarget(target: { cancel(reason?: string): Promise<void> } | null, reason: string): Promise<void> {
  if (target === null) {
    return;
  }
  try {
    await target.cancel(reason);
  } catch {
    // Cancelling an already-errored or closed stream is not a secondary failure.
  }
}
