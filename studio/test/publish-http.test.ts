// Goal: publish jobs return promptly, reject duplicate work, and keep Git workspace leases sound across follow checkouts.
// Method: block the repository boundary and drive real Git workspace fixtures through HTTP without external services.
import { err, ok } from '../vendor/stacki/shared/core/result';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Publisher, type PublishState } from '../src/features/publishing/publish';
import { publishRoute } from '../src/features/publishing/publishRoutes';
import { parsePublishState } from '../src/features/publishing/publishClient';
import { published } from '../src/features/publishing/publishFailure';
import { publishGit } from '../src/features/publishing/publishGit';
import type { RepositoryAccess } from '../src/features/github/github';
import { createRooms } from '../src/features/collaboration/rooms';
import { applyGitWorkspaceChange, followGitHub, lockedGitWorkspace, type GitHubFollow } from '../src/features/history/gitWorkspaceActions';
import { withGitWorkspaceLease } from '../src/features/history/gitWorkspaceLease';
import { switchGitWorkspace } from '../src/features/history/gitWorkspaceSwitch';
import { readWorkspaceId } from '../src/features/project/projectIdentity';
import { DEFAULT_PUBLISH_CONFIG } from '../vendor/stacki/shared/properties/publishConfig';
import { reviewBranch } from '../vendor/stacki/shared/properties/publishReview';
import { createGitWorkspaceFixture } from './gitWorkspaceFixture';

test('publish HTTP returns a job before the commit finishes and duplicate starts share it', async (context) => {
  const root = await publishFixture();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let commits = 0;
  const stages: unknown[] = [];
  const publisher = new Publisher(
    root,
    {
      async commit() {
        stages.push(publisher.state);
        await gate;
        commits++;
        return ok({ sha: 'b'.repeat(40), url: 'https://example.test/commit' });
      },
      async incoming() {
        throw new Error('Unexpected sync');
      },
      async acceptBase() {},
    },
    undefined,
    async () => {
      stages.push(publisher.state);
      await gate;
    },
    async () => {
      stages.push(publisher.state);
      return {};
    },
    async () => {
      stages.push(publisher.state);
      return 'live';
    },
  );
  const publish = context.mock.method(publisher, 'publish');
  const { server, url } = await publishServer(publisher);
  try {
    const start = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(2000) });
    assert.equal(start.status, 202);
    const first = parsePublishState(await start.json());
    assert.equal(first.kind, 'building');
    assert.equal(commits, 0);
    const duplicate = await fetch(url, { method: 'POST' });
    for (const response of [duplicate, await fetch(url)]) {
      const current = parsePublishState(await response.json());
      assert.equal(current.kind, 'building');
      assert.equal(current.id, first.id);
    }
    release();
    let state: PublishState = first;
    for (let attempt = 0; attempt < 100 && state.kind === 'building'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      state = parsePublishState(await (await fetch(url)).json());
    }
    assert.equal(state.kind, 'committed');
    assert.equal(state.deployment, 'live');
    assert.equal(state.id, first.id);
    assert.equal(commits, 1);
    assert.deepEqual(stages, expectedStages(first.id));
  } finally {
    release();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    // Publish runs after the HTTP response and can still use the fixture if an assertion fails early.
    await Promise.all(publish.mock.calls.map(({ result }) => result));
    await rm(root, { recursive: true, force: true });
  }
});

async function publishFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-publish-http-'));
  for (const directory of ['src/pages', 'public', '.stacki/studio/state', 'node_modules']) {
    await mkdir(path.join(root, directory), { recursive: true });
  }
  await writeFile(path.join(root, 'src/pages/index.astro'), '<h1>Draft</h1>');
  await writeFile(path.join(root, '.stacki/studio/state/github-base.json'), JSON.stringify({ sha: 'a'.repeat(40) }));
  return root;
}

async function publishServer(publisher: Publisher) {
  const server = createServer((request, response) => {
    void publishRoute(publisher, request, response, request.url ?? '');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/studio/api/publish`;
  return { server, url };
}

function expectedStages(id: string | undefined) {
  return ['committing', 'cleanup', 'deploying'].map((stage) => ({
    kind: 'building',
    id,
    stage,
    deployment: 'pending',
  }));
}

async function leasedPublishServer(root: string, publisher: Publisher) {
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://studio').pathname;
    const work = async () => {
      await publishRoute(publisher, request, response, pathname);
    };
    const expected = request.headers['x-studio-workspace'];
    const handled =
      request.method === 'GET' || request.method === 'HEAD'
        ? work()
        : withGitWorkspaceLease(root, typeof expected === 'string' ? expected : undefined, work);
    void handled.catch((error: unknown) => {
      response.statusCode = 400;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Request failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/studio/api/publish`;
  return { server, url };
}

const PUBLISH_WAIT_TIMEOUT_MS = 30_000;

function isTerminalPublishState(state: PublishState, id: string): boolean {
  return state.kind !== 'idle' && state.kind !== 'building' && state.id === id;
}

function describePublishState(state: PublishState): string {
  return JSON.stringify(state);
}

function waitForTerminalPublish(publisher: Publisher, id: string): Promise<PublishState> {
  return new Promise((resolve, reject) => {
    // Subscribe emits immediately. If that settles the wait, the check below unsubscribes after subscribe returns.
    let stop: () => void = () => {};
    let settled = false;
    const finish = (outcome: { readonly ok: true; readonly state: PublishState } | { readonly ok: false; readonly error: Error }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      stop();
      if (outcome.ok) {
        resolve(outcome.state);
      } else {
        reject(outcome.error);
      }
    };
    const timer = setTimeout(() => {
      const detail = describePublishState(publisher.state);
      const error = new Error(`Timed out waiting ${PUBLISH_WAIT_TIMEOUT_MS} ms for publish ${id} to finish: ${detail}`);
      finish({ ok: false, error });
    }, PUBLISH_WAIT_TIMEOUT_MS);
    timer.unref();
    stop = publisher.subscribe((state) => {
      if (isTerminalPublishState(state, id)) {
        finish({ ok: true, state });
      } else if (state.kind === 'idle' || state.id !== id) {
        const error = new Error(`Publish ${id} was replaced before finishing: ${describePublishState(state)}`);
        finish({ ok: false, error });
      }
    });
    if (settled) {
      stop();
    }
  });
}

// Wait for a test synchronization gate while failing immediately if the publish finishes or fails first.
function waitForPublishCheckpoint(publisher: Publisher, id: string, checkpoint: Promise<void>, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // Subscribe emits immediately. If that settles the wait, the check below unsubscribes after subscribe returns.
    let stop: () => void = () => {};
    let settled = false;
    const finish = (outcome: { readonly ok: true } | { readonly ok: false; readonly error: unknown }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      stop();
      if (outcome.ok) {
        resolve();
      } else {
        reject(outcome.error);
      }
    };
    const timer = setTimeout(() => {
      const detail = describePublishState(publisher.state);
      const error = new Error(`Timed out waiting ${PUBLISH_WAIT_TIMEOUT_MS} ms for publish ${id} to reach ${label}: ${detail}`);
      finish({ ok: false, error });
    }, PUBLISH_WAIT_TIMEOUT_MS);
    timer.unref();
    stop = publisher.subscribe((state) => {
      if (isTerminalPublishState(state, id)) {
        const error = new Error(`Publish ${id} reached terminal state "${state.kind}" before ${label}: ${describePublishState(state)}`);
        finish({ ok: false, error });
      } else if (state.kind === 'idle' || state.id !== id) {
        const error = new Error(`Publish ${id} was replaced before ${label}: ${describePublishState(state)}`);
        finish({ ok: false, error });
      }
    });
    if (settled) {
      stop();
      return;
    }
    void checkpoint.then(
      () => finish({ ok: true }),
      (error: unknown) => finish({ ok: false, error }),
    );
  });
}

async function gitPublishHarness(
  context: TestContext,
  options: {
    readonly repository: RepositoryAccess;
    readonly reviewWorkflow?: boolean;
    readonly cleanup?: () => Promise<{ readonly warning?: string }>;
    readonly follow?: (runDefault: () => Promise<GitHubFollow>) => Promise<GitHubFollow>;
  },
) {
  const setup = await createGitWorkspaceFixture();
  const rooms = createRooms(setup.root);
  for (const directory of ['public', '.stacki']) {
    await mkdir(path.join(setup.root, directory), { recursive: true });
  }
  await writeFile(path.join(setup.root, '.stacki/studio/state/github-base.json'), JSON.stringify({ sha: setup.head }));
  if (options.reviewWorkflow) {
    await writeFile(
      path.join(setup.root, '.stacki/publish.json'),
      JSON.stringify({
        ...DEFAULT_PUBLISH_CONFIG,
        githubWorkflow: { kind: 'pull-request' },
      }),
    );
  }
  const runFollow = () => followGitHub(setup.root, setup.workspace, rooms);
  const publisher = new Publisher(
    setup.root,
    options.repository,
    rooms.coordinator,
    undefined,
    options.cleanup ? () => options.cleanup?.() ?? Promise.resolve({}) : undefined,
    undefined,
    undefined,
    rooms.persist,
    undefined,
    options.follow ? () => options.follow?.(runFollow) ?? runFollow() : runFollow,
  );
  const publish = context.mock.method(publisher, 'publish');
  const { server, url } = await leasedPublishServer(setup.root, publisher);
  context.after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await Promise.allSettled(publish.mock.calls.map(({ result }) => result));
    await rooms.resetWorkspace();
    rooms.sockets.close();
    await rm(setup.parent, { recursive: true, force: true });
  });
  const push = async (file: string, content: string) => {
    await writeFile(path.join(setup.remote, file), content);
    await setup.git('add', '.');
    await setup.git('commit', '--quiet', '-m', 'Remote ' + file);
    return setup.git('rev-parse', 'HEAD');
  };
  return { setup, rooms, publisher, url, push };
}

test('direct publish through HTTP follows incoming GitHub changes with a narrowly renewed lease', async (context) => {
  let commits = 0;
  let cleanupRuns = 0;
  const committedParents: string[] = [];
  const committedPages: Record<string, string>[] = [];
  let runCleanup = async (): Promise<{ readonly warning?: string }> => ({});
  const harness = await gitPublishHarness(context, {
    repository: {
      async commit(source, parent) {
        commits++;
        committedParents.push(parent);
        const pages: Record<string, string> = {};
        for (const file of ['src/pages/index.astro', 'src/pages/about.astro', 'src/pages/contact.astro', 'src/pages/faq.astro']) {
          const entry = source.files.find((item) => item.path === file);
          if (entry) {
            pages[file] = published(await publishGit(source.git, ['cat-file', 'blob', `${source.tree}:${file}`]));
          }
        }
        committedPages.push(pages);
        const sha = String(commits).repeat(40);
        return ok({ sha, url: `https://example.test/commit/${commits}` });
      },
      async incoming() {
        throw new Error('Unexpected sync');
      },
      async acceptBase() {},
    },
    cleanup: () => runCleanup(),
  });
  runCleanup = () =>
    harness.rooms.coordinator.run(async () => {
      cleanupRuns++;
      return {};
    });

  // First publish starts from the initial legacy workspace identity and rotates to a Git checkout identity during follow.
  const firstRemote = await harness.push('src/pages/contact.astro', '<h1>Contact</h1>');
  const initialIdentity = (await readWorkspaceId(harness.setup.root)) ?? '';
  const firstStartResponse = await fetch(harness.url, {
    method: 'POST',
    headers: { 'x-studio-workspace': initialIdentity },
  });
  assert.equal(firstStartResponse.status, 202);
  const firstStarted = parsePublishState(await firstStartResponse.json());
  assert.equal(firstStarted.kind, 'building');
  await waitForTerminalPublish(harness.publisher, firstStarted.id);
  const firstFinal = parsePublishState(await (await fetch(harness.url)).json());
  assert.equal(firstFinal.kind, 'committed');
  assert.equal(firstFinal.cleanupWarning, undefined);
  assert.equal(commits, 1);
  assert.equal(cleanupRuns, 1);
  assert.equal(committedParents[0], firstRemote);
  assert.deepEqual(committedPages[0], {
    'src/pages/index.astro': '<h1>Changed</h1>',
    'src/pages/about.astro': '<h1>Draft</h1>',
    'src/pages/contact.astro': '<h1>Contact</h1>',
  });
  const rotatedIdentity = (await readWorkspaceId(harness.setup.root)) ?? '';
  assert.match(rotatedIdentity, /^git-/);
  assert.notEqual(rotatedIdentity, initialIdentity);

  // A stale browser holding the pre-follow identity is rejected at the HTTP lease boundary.
  const staleResponse = await fetch(harness.url, {
    method: 'POST',
    headers: { 'x-studio-workspace': initialIdentity },
  });
  assert.equal(staleResponse.status, 400);
  assert.equal(commits, 1);

  // A second publish holding the updated identity also renews across another incoming GitHub change.
  const secondRemote = await harness.push('src/pages/faq.astro', '<h1>FAQ</h1>');
  const secondStartResponse = await fetch(harness.url, {
    method: 'POST',
    headers: { 'x-studio-workspace': rotatedIdentity },
  });
  assert.equal(secondStartResponse.status, 202);
  const secondStarted = parsePublishState(await secondStartResponse.json());
  assert.equal(secondStarted.kind, 'building');
  await waitForTerminalPublish(harness.publisher, secondStarted.id);
  const secondFinal = parsePublishState(await (await fetch(harness.url)).json());
  assert.equal(secondFinal.kind, 'committed');
  assert.equal(secondFinal.cleanupWarning, undefined);
  assert.equal(commits, 2);
  assert.equal(cleanupRuns, 2);
  assert.equal(committedParents[1], secondRemote);
  assert.equal(committedPages[1]?.['src/pages/faq.astro'], '<h1>FAQ</h1>');
  const secondIdentity = (await readWorkspaceId(harness.setup.root)) ?? '';
  assert.match(secondIdentity, /^git-/);
  assert.notEqual(secondIdentity, rotatedIdentity);
});

test('review publish through HTTP follows incoming GitHub changes without rejecting its snapshot lease', async (context) => {
  let reviews = 0;
  let reviewParent = '';
  let reviewBehind: 'allowed' | 'refused' | undefined;
  let capturedContact = '';
  let capturedIndex = '';
  const harness = await gitPublishHarness(context, {
    reviewWorkflow: true,
    repository: {
      async commit() {
        throw new Error('Review workflow must not commit directly');
      },
      async incoming() {
        throw new Error('Unexpected sync');
      },
      async acceptBase() {},
      async review(source, parent, options) {
        reviews++;
        reviewParent = parent;
        reviewBehind = options.behind;
        capturedContact = published(await publishGit(source.git, ['cat-file', 'blob', `${source.tree}:src/pages/contact.astro`]));
        capturedIndex = published(await publishGit(source.git, ['cat-file', 'blob', `${source.tree}:src/pages/index.astro`]));
        return ok({
          sha: 'c'.repeat(40),
          branch: reviewBranch(parent, source.tree),
          url: 'https://github.com/owner/site/pull/1',
        });
      },
    },
  });

  const incoming = await harness.push('src/pages/contact.astro', '<h1>Contact</h1>');
  const startResponse = await fetch(harness.url, { method: 'POST' });
  assert.equal(startResponse.status, 202);
  const started = parsePublishState(await startResponse.json());
  assert.equal(started.kind, 'building');
  await waitForTerminalPublish(harness.publisher, started.id);
  const final = parsePublishState(await (await fetch(harness.url)).json());
  assert.equal(final.kind, 'review-open');
  assert.equal(final.url, 'https://github.com/owner/site/pull/1');
  assert.equal(reviews, 1);
  assert.equal(reviewParent, incoming);
  assert.equal(reviewBehind, 'refused');
  assert.equal(capturedContact, '<h1>Contact</h1>');
  assert.equal(capturedIndex, '<h1>Changed</h1>');
  assert.match((await readWorkspaceId(harness.setup.root)) ?? '', /^git-/);
});

test('an unrelated workspace move after follow still rejects the publish snapshot cleanly', async (context) => {
  let commits = 0;
  let signalFollowed = () => {};
  const followedGate = new Promise<void>((resolve) => {
    signalFollowed = resolve;
  });
  let releaseAfterMove = () => {};
  const moveGate = new Promise<void>((resolve) => {
    releaseAfterMove = resolve;
  });
  const harness = await gitPublishHarness(context, {
    repository: {
      async commit() {
        commits++;
        return ok({ sha: 'd'.repeat(40), url: 'https://example.test/commit/d' });
      },
      async incoming() {
        throw new Error('Unexpected sync');
      },
      async acceptBase() {},
    },
    follow: async (runDefault) => {
      const result = await runDefault();
      signalFollowed();
      await moveGate;
      return result;
    },
  });

  await harness.push('src/pages/contact.astro', '<h1>Contact</h1>');
  try {
    const startResponse = await fetch(harness.url, { method: 'POST' });
    assert.equal(startResponse.status, 202);
    const started = parsePublishState(await startResponse.json());
    assert.equal(started.kind, 'building');

    // Wait until this publish's own follow finishes, then move the workspace from an unrelated context before snapshot capture.
    await waitForPublishCheckpoint(harness.publisher, started.id, followedGate, 'follow completion');
    const followIdentity = (await readWorkspaceId(harness.setup.root)) ?? '';
    assert.match(followIdentity, /^git-/);
    await lockedGitWorkspace(harness.setup.root, harness.setup.workspace, harness.rooms, async (state) =>
      applyGitWorkspaceChange(state, harness.rooms, await switchGitWorkspace(state, { branch: 'other', create: true })),
    );
    const unrelatedIdentity = (await readWorkspaceId(harness.setup.root)) ?? '';
    assert.notEqual(unrelatedIdentity, followIdentity);

    releaseAfterMove();
    await waitForTerminalPublish(harness.publisher, started.id);
    const final = parsePublishState(await (await fetch(harness.url)).json());
    assert.equal(final.kind, 'failed');
    assert.equal(final.messageRef?.key, 'git.studio.sharedBranchChangedSave');
    assert.equal(commits, 0);
  } finally {
    releaseAfterMove();
  }
});

test('an unrelated workspace move before review snapshot rejects cleanly without escaping PublishFailure', async (context) => {
  let reviews = 0;
  let signalFollowed = () => {};
  const followedGate = new Promise<void>((resolve) => {
    signalFollowed = resolve;
  });
  let releaseAfterMove = () => {};
  const moveGate = new Promise<void>((resolve) => {
    releaseAfterMove = resolve;
  });
  const harness = await gitPublishHarness(context, {
    reviewWorkflow: true,
    repository: {
      async commit() {
        throw new Error('Review workflow must not commit directly');
      },
      async incoming() {
        throw new Error('Unexpected sync');
      },
      async acceptBase() {},
      async review() {
        reviews++;
        return ok({
          sha: 'e'.repeat(40),
          branch: reviewBranch('e'.repeat(40), 'f'.repeat(40)),
          url: 'https://github.com/owner/site/pull/2',
        });
      },
    },
    follow: async (runDefault) => {
      const result = await runDefault();
      signalFollowed();
      await moveGate;
      return result;
    },
  });

  try {
    const startResponse = await fetch(harness.url, { method: 'POST' });
    assert.equal(startResponse.status, 202);
    const started = parsePublishState(await startResponse.json());
    assert.equal(started.kind, 'building');

    await waitForPublishCheckpoint(harness.publisher, started.id, followedGate, 'review follow completion');
    await lockedGitWorkspace(harness.setup.root, harness.setup.workspace, harness.rooms, async (state) =>
      applyGitWorkspaceChange(state, harness.rooms, await switchGitWorkspace(state, { branch: 'other', create: true })),
    );

    releaseAfterMove();
    await waitForTerminalPublish(harness.publisher, started.id);
    const final = parsePublishState(await (await fetch(harness.url)).json());
    assert.equal(final.kind, 'failed');
    assert.equal(final.messageRef?.key, 'git.studio.sharedBranchChangedSave');
    assert.equal(reviews, 0);
  } finally {
    releaseAfterMove();
  }
});

test('a single HTTP publish job renews its lease again across a github_changed retry', async (context) => {
  let attempts = 0;
  let cleanupRuns = 0;
  const committedParents: string[] = [];
  const committedPages: Record<string, string>[] = [];
  let firstFollowIdentity = '';
  let secondRemote = '';
  let advanceBetweenAttempts = async (): Promise<void> => {};
  let runCleanup = async (): Promise<{ readonly warning?: string }> => ({});
  const harness = await gitPublishHarness(context, {
    repository: {
      async commit(source, parent) {
        attempts++;
        committedParents.push(parent);
        const pages: Record<string, string> = {};
        for (const file of ['src/pages/index.astro', 'src/pages/about.astro', 'src/pages/contact.astro', 'src/pages/faq.astro']) {
          const entry = source.files.find((item) => item.path === file);
          if (entry) {
            pages[file] = published(await publishGit(source.git, ['cat-file', 'blob', `${source.tree}:${file}`]));
          }
        }
        committedPages.push(pages);
        if (attempts === 1) {
          await advanceBetweenAttempts();
          return err({ code: 'github_changed', message: 'GitHub changed during publish' });
        }
        return ok({ sha: 'f'.repeat(40), url: 'https://example.test/commit/retry' });
      },
      async incoming() {
        throw new Error('Unexpected sync');
      },
      async acceptBase() {},
    },
    cleanup: () => runCleanup(),
  });
  advanceBetweenAttempts = async () => {
    firstFollowIdentity = (await readWorkspaceId(harness.setup.root)) ?? '';
    secondRemote = await harness.push('src/pages/faq.astro', '<h1>FAQ</h1>');
  };
  runCleanup = () =>
    harness.rooms.coordinator.run(async () => {
      cleanupRuns++;
      return {};
    });

  const firstRemote = await harness.push('src/pages/contact.astro', '<h1>Contact</h1>');
  const initialIdentity = (await readWorkspaceId(harness.setup.root)) ?? '';
  const startResponse = await fetch(harness.url, {
    method: 'POST',
    headers: { 'x-studio-workspace': initialIdentity },
  });
  assert.equal(startResponse.status, 202);
  const started = parsePublishState(await startResponse.json());
  assert.equal(started.kind, 'building');
  await waitForTerminalPublish(harness.publisher, started.id);
  const final = parsePublishState(await (await fetch(harness.url)).json());
  assert.equal(final.kind, 'committed');
  assert.equal(final.id, started.id);
  assert.equal(final.cleanupWarning, undefined);
  assert.equal(attempts, 2);
  assert.equal(cleanupRuns, 1);
  assert.deepEqual(committedParents, [firstRemote, secondRemote]);
  assert.deepEqual(committedPages[0], {
    'src/pages/index.astro': '<h1>Changed</h1>',
    'src/pages/about.astro': '<h1>Draft</h1>',
    'src/pages/contact.astro': '<h1>Contact</h1>',
  });
  assert.deepEqual(committedPages[1], {
    'src/pages/index.astro': '<h1>Changed</h1>',
    'src/pages/about.astro': '<h1>Draft</h1>',
    'src/pages/contact.astro': '<h1>Contact</h1>',
    'src/pages/faq.astro': '<h1>FAQ</h1>',
  });
  const finalIdentity = (await readWorkspaceId(harness.setup.root)) ?? '';
  assert.match(firstFollowIdentity, /^git-/);
  assert.match(finalIdentity, /^git-/);
  assert.notEqual(firstFollowIdentity, initialIdentity);
  assert.notEqual(finalIdentity, firstFollowIdentity);

  // Both the pre-publish identity and the intermediate follow identity from attempt one are rejected at the HTTP boundary.
  for (const staleIdentity of [initialIdentity, firstFollowIdentity]) {
    const staleResponse = await fetch(harness.url, {
      method: 'POST',
      headers: { 'x-studio-workspace': staleIdentity },
    });
    assert.equal(staleResponse.status, 400);
  }
  assert.equal(attempts, 2);
});

test('an unrelated workspace move before a github_changed retry rejects cleanly', async (context) => {
  let attempts = 0;
  let cleanupRuns = 0;
  let signalCommitWaiting = () => {};
  const commitWaitingGate = new Promise<void>((resolve) => {
    signalCommitWaiting = resolve;
  });
  let releaseCommit = () => {};
  const commitReleaseGate = new Promise<void>((resolve) => {
    releaseCommit = resolve;
  });
  const harness = await gitPublishHarness(context, {
    repository: {
      async commit() {
        attempts++;
        signalCommitWaiting();
        await commitReleaseGate;
        return err({ code: 'github_changed', message: 'GitHub changed during publish' });
      },
      async incoming() {
        throw new Error('Unexpected sync');
      },
      async acceptBase() {},
    },
    cleanup: async () => {
      cleanupRuns++;
      return {};
    },
  });

  await harness.push('src/pages/contact.astro', '<h1>Contact</h1>');
  try {
    const startResponse = await fetch(harness.url, { method: 'POST' });
    assert.equal(startResponse.status, 202);
    const started = parsePublishState(await startResponse.json());
    assert.equal(started.kind, 'building');

    await waitForPublishCheckpoint(harness.publisher, started.id, commitWaitingGate, 'first commit attempt');
    await harness.push('src/pages/faq.astro', '<h1>FAQ</h1>');
    await lockedGitWorkspace(harness.setup.root, harness.setup.workspace, harness.rooms, async (state) =>
      applyGitWorkspaceChange(state, harness.rooms, await switchGitWorkspace(state, { branch: 'other', create: true })),
    );

    releaseCommit();
    await waitForTerminalPublish(harness.publisher, started.id);
    const final = parsePublishState(await (await fetch(harness.url)).json());
    assert.equal(final.kind, 'failed');
    assert.equal(final.messageRef?.key, 'git.studio.sharedBranchChangedSave');
    assert.equal(attempts, 1);
    assert.equal(cleanupRuns, 0);
  } finally {
    releaseCommit();
  }
});
