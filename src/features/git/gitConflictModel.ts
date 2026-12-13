import type { WireMergeClash, WireConflictPart, WireMergeOutcome } from '../../../shared/ipc/ipcResults';
import type { MergeResolution } from '../../../shared/ipc/mergeResolution';
import { assert } from '../../../shared/core/assert';
import { BOUNDARY_LIMITS } from '../../../shared/core/boundary';

export type Conflict = Extract<WireMergeOutcome, { readonly conflicted: true }>;
export type Clash = Extract<WireConflictPart, { readonly kind: 'clash' }>;
export type ConflictChoice = 'ours' | 'theirs' | 'both' | 'merged';
export type ConflictPicks = Readonly<Record<string, readonly ConflictChoice[]>>;
export type ConflictChoices = Readonly<Record<string, MergeResolution>>;
export interface ConflictHunk {
  readonly clash: Clash;
  readonly index: number;
  readonly before: string | undefined;
  readonly after: string | undefined;
}

export function clashesOf(file: WireMergeClash): readonly Clash[] {
  const parts = file.parts ?? [];
  assert(parts.length <= BOUNDARY_LIMITS.itemsMax, 'Merge conflict: part limit exceeded');
  return parts.filter((part): part is Clash => part.kind === 'clash');
}
export function defaultChoice(clash: Clash): ConflictChoice {
  return clash.merged !== undefined ? 'merged' : clash.changedBy === 'theirs' ? 'theirs' : 'ours';
}
