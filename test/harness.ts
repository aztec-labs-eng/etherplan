// Shared defaults and plumbing for tests that plan and apply on a local Anvil. Calls to createPlan and
// applyPlan vary too much for one wrapper, so each test spreads these defaults and overrides what it needs.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach } from 'node:test';
import { readLocalJournal } from '../src/execution/journal.ts';
import { readState } from '../src/state/index.ts';
import { deployerA, owner } from './execution/chain.ts';

export const MAX_SPEND_WEI = '100000000000000000000';

export interface Workspace {
  dir: string;
  stateFile: string;
  journalFile: string;
  planFile: string;
  cleanup: () => Promise<void>;
}

// A temporary folder and the paths of the files a local apply writes there. The files are not created.
export async function workspace(prefix = 'etherplan-test-'): Promise<Workspace> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    dir,
    stateFile: path.join(dir, 'state.json'),
    journalFile: path.join(dir, 'journal.jsonl'),
    planFile: path.join(dir, 'plan.json'),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

// createPlan options for deployerA deploying. With `owner`, owner also makes the owner calls.
export function planDefaults(client: unknown, { owner: withOwner = false } = {}) {
  return {
    client,
    signers: { deployers: [deployerA.address], ...(withOwner ? { owner: owner.address } : {}) },
    maxSpendWei: MAX_SPEND_WEI,
  };
}

// applyPlan options that sign as deployerA, and as owner with `owner`, and keep state and journal in a workspace.
export function applyDefaults(
  client: unknown,
  files: Pick<Workspace, 'stateFile' | 'journalFile'>,
  { owner: withOwner = false } = {},
) {
  return {
    client,
    signers: { deployer: [deployerA], ...(withOwner ? { owner } : {}) },
    stateFile: files.stateFile,
    journalFile: files.journalFile,
    pollIntervalMs: 20,
  };
}

// The records of a local journal, or none if apply has not written it yet.
export async function readJournal(file: string) {
  try {
    return await readLocalJournal(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

// The saved state and local journal that `etherplan plan` gives createPlan.
export async function savedProgress(files: Pick<Workspace, 'stateFile' | 'journalFile'>) {
  return {
    state: await readState(files.stateFile),
    journalRecords: await readJournal(files.journalFile),
  };
}

export function findResource<T extends { id: string }>(plan: { resources: T[] }, id: string) {
  return plan.resources.find((resource) => resource.id === id);
}

// Snapshots the chain before each test and reverts after it. `chain` is read when the hooks run, so it can name a
// chain that a `before` hook starts.
export function snapshotEachTest(
  chain: () => { rpc: (method: string, params?: unknown[]) => Promise<unknown> },
) {
  let snapshot: unknown;
  beforeEach(async () => {
    snapshot = await chain().rpc('evm_snapshot');
  });
  afterEach(async () => {
    await chain().rpc('evm_revert', [snapshot]);
  });
}
