// The test suites that need something unusual, keyed by repository path. Every
// other `*.test.js` and `*.test.ts` under test/ runs as `node <file>` in the
// shared pool (testDiscovery.ts finds them). A key that names no test file is
// an error, so this list cannot go stale; the move tool rewrites its keys when
// a test moves.

export interface SuiteOptions {
  // `alone`: after the pool, one at a time, with nothing else running. For
  // suites that measure timing or drive a real window.
  readonly phase?: 'alone';
  // Why a failure is tolerated: the gate reports it and passes. Every entry
  // says what makes it flaky, so it can be fixed rather than forgotten.
  readonly flaky?: string;
  // `electron`: run under the Electron binary rather than Node.
  readonly runner?: 'electron';
  // Flags for Node before the file.
  readonly nodeArguments?: readonly string[];
  // `renderer`: reads the renderer bundle (dist/renderer), so a run that names
  // this suite builds it. The full gate always builds it (gatePlan.ts).
  readonly build?: 'renderer';
  // `nightly`: an endurance suite that proves the app survives a long session,
  // not that one change is right. It leaves the full gate, the CI shards and
  // the pre-push gate, and runs in its own tier (`npm test -- --tier=nightly`):
  // every night on all three platforms (nightly.yml) and on every release
  // candidate, whose final job needs it, so a release cannot ship past a red
  // one (candidate.yml). Every suite is in exactly one tier (testTiers.test.ts).
  readonly tier?: 'nightly';
}

export const TEST_SUITES: Readonly<Record<string, SuiteOptions>> = {
  // Drives a real Design mode window through timed waits (a copy drawn within 100 ms, panels within 30 s).
  // Long endurance session, so it runs in the nightly tier rather than the every-run gate.
  'test/renderer/app/designMode/designModePagesSoak.test.js': { phase: 'alone', tier: 'nightly' },
};
