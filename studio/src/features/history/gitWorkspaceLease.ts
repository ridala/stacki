import { AsyncLocalStorage } from 'node:async_hooks';
import { assert } from '../../../vendor/stacki/shared/core/assert';
import { readWorkspaceId } from '../project/projectIdentity';
import { ReferencedError } from '../../shared/referencedError';

interface GitWorkspaceLease {
  readonly root: string;
  identity: string;
  readonly scoped: boolean;
  readonly renew?: (identity: string) => void;
}

const leases = new AsyncLocalStorage<GitWorkspaceLease>();
const operations = new Map<string, 'working' | 'recovery'>();
export function gitWorkspaceNeedsRecovery(root: string): boolean {
  return operations.get(root) === 'recovery';
}
export function gitWorkspaceBusy(root: string): boolean {
  return operations.has(root);
}
export function setGitWorkspaceBusy(root: string, state: 'working' | 'recovery' | 'idle') {
  if (state === 'idle') {
    operations.delete(root);
  } else {
    if (operations.size >= 100 && !operations.has(root)) {
      throw new ReferencedError('git.studio.tooManyWorkspaces');
    }
    operations.set(root, state);
  }
}
export async function withGitWorkspaceLease<T>(root: string, expected: string | undefined, work: () => Promise<T>): Promise<T> {
  if (gitWorkspaceNeedsRecovery(root)) {
    throw new ReferencedError('git.studio.storageNeedsRecovery');
  }
  const identity = (await readWorkspaceId(root)) ?? '';
  if (identity.startsWith('git-') && expected !== identity) {
    throw new ReferencedError('git.studio.sharedBranchChanged');
  }
  return leases.run({ root, identity, scoped: false }, work);
}
/** Isolate a background job's copy of the active request lease so narrow renewals never alter the caller's lease. */
export function withGitWorkspaceLeaseScope<T>(root: string, work: () => Promise<T>): Promise<T> {
  const current = leases.getStore();
  if (current?.root !== root) {
    return work();
  }
  return leases.run({ root: current.root, identity: current.identity, scoped: true }, work);
}
/** Permit a single workspace checkout produced by `work` to advance the surrounding job lease to that checkout. */
export async function allowGitWorkspaceLeaseRenewal<T>(root: string, work: () => Promise<T>): Promise<T> {
  const current = leases.getStore();
  if (current?.root !== root) {
    return work();
  }
  assert(current.scoped, 'Lease renewal runs inside an isolated job lease scope');
  let renewed: string | undefined;
  const result = await leases.run(
    {
      root: current.root,
      identity: current.identity,
      scoped: false,
      renew: (next) => {
        assert(renewed === undefined, 'A lease renewal advances at most one checkout');
        assert(next.startsWith('git-'), 'A renewed Git workspace lease names a Git checkout');
        renewed = next;
      },
    },
    work,
  );
  if (renewed !== undefined) {
    current.identity = renewed;
  }
  return result;
}
/** Record the checkout identity produced inside an explicit lease-renewal scope; ignored for all other callers. */
export function renewGitWorkspaceLease(root: string, identity: string): void {
  const current = leases.getStore();
  if (current?.root === root && current.renew !== undefined) {
    current.renew(identity);
  }
}
export async function verifyGitWorkspaceLease(root: string): Promise<void> {
  if (gitWorkspaceNeedsRecovery(root)) {
    throw new ReferencedError('git.studio.storageNeedsRecovery');
  }
  const lease = leases.getStore();
  if (lease?.root === root && lease.identity !== ((await readWorkspaceId(root)) ?? '')) {
    throw new ReferencedError('git.studio.sharedBranchChangedSave');
  }
}

export function isGitWorkspaceRead(pathname: string): boolean {
  return ['/studio/api/git/info', '/studio/api/git/status', '/studio/api/git/incoming'].includes(pathname);
}
