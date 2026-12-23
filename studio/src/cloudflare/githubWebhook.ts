import { assert } from '../../vendor/stacki/shared/core/assert';
import {
  GITHUB_PUSH_INTERNAL_PATH,
  GITHUB_WEBHOOK_LIMITS,
  githubPushFollowed,
  githubSignatureValid,
  parseGitHubPush,
} from '../features/history/gitWorkspaceContract';
import { discardBody } from './requestBody';

export const WEBHOOK_BODY_LIMITS = {
  /** Maximum empty chunks tolerated before treating a stalled stream as unreadable. */
  emptyChunksMax: 1024,
} as const satisfies Record<string, number>;

/** Minimum request surface needed to verify and ingest a GitHub webhook delivery. */
export type GitHubWebhookRequest = Pick<Request, 'method' | 'headers' | 'body' | 'arrayBuffer'>;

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

// A push to the published branch makes the container take it in at once, so a developer's push never
// leaves the people editing on an old copy until they publish. GitHub signs each delivery with the hook's
// secret (X-Hub-Signature-256, HMAC-SHA256 over the raw body); the secret lives only in
// `wrangler secret put GITHUB_WEBHOOK_SECRET`. Without it the route does not exist.
export async function handleGitHubWebhook(request: GitHubWebhookRequest, environment: GitHubWebhookEnvironment): Promise<Response> {
  const secret = environment.GITHUB_WEBHOOK_SECRET ?? '';
  if (secret.length < GITHUB_WEBHOOK_LIMITS.secretBytesMin) {
    await discardBody(request);
    return new Response('Not found', { status: 404 });
  }
  if (request.method !== 'POST') {
    await discardBody(request);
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
 * Reads a webhook body incrementally up to `limitBytes`, cancelling the stream as soon as the byte
 * limit is exceeded so absent or understated `Content-Length` headers cannot buffer unbounded input.
 */
export async function readWebhookBody(
  request: Pick<Request, 'body' | 'headers'>,
  limitBytes: number = GITHUB_WEBHOOK_LIMITS.bodyBytesMax,
): Promise<WebhookBodyResult> {
  assert(Number.isSafeInteger(limitBytes), 'Webhook body limit must be a safe integer');
  assert(limitBytes >= 0, 'Webhook body limit must be non-negative');
  if (declaredLengthOversized(request.headers.get('content-length'), limitBytes)) {
    await cancelTarget(request.body, 'Payload too large');
    return { kind: 'too-large' };
  }
  const stream = request.body;
  if (stream === null) {
    return { kind: 'ok', body: new Uint8Array(0) };
  }
  if (stream.locked) {
    return { kind: 'unreadable' };
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let emptyChunks = 0;
  // Every non-empty chunk adds at least one byte and empty chunks are bounded separately, so this cap is unreachable for valid streams.
  const readsMax = limitBytes + WEBHOOK_BODY_LIMITS.emptyChunksMax + 2;
  try {
    for (let read = 0; read < readsMax; read++) {
      const step = await readNextChunk(reader);
      switch (step.kind) {
        case 'done':
          return { kind: 'ok', body: concatChunks(chunks, totalBytes) };
        case 'error':
          await cancelTarget(reader, 'Stream read failed');
          return { kind: 'unreadable' };
        case 'chunk':
          break;
      }
      if (step.value.byteLength === 0) {
        emptyChunks++;
        if (emptyChunks > WEBHOOK_BODY_LIMITS.emptyChunksMax) {
          await cancelTarget(reader, 'Too many empty chunks');
          return { kind: 'unreadable' };
        }
        continue;
      }
      totalBytes += step.value.byteLength;
      if (totalBytes > limitBytes) {
        await cancelTarget(reader, 'Payload too large');
        return { kind: 'too-large' };
      }
      chunks.push(step.value);
    }
    await cancelTarget(reader, 'Read bound exceeded');
    return { kind: 'unreadable' };
  } finally {
    reader.releaseLock();
  }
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

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  assert(offset === totalBytes, 'Copied webhook bytes match measured total');
  return body;
}
