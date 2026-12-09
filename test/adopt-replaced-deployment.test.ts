import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { keccak256 } from 'viem';
import { formatPlanReport } from '../src/cli/reporting.ts';
import { applyPlan } from '../src/execution/index.ts';
import { readLocalJournal } from '../src/execution/journal.ts';
import { createPlan } from '../src/planning/index.ts';
import { readState } from '../src/state/index.ts';
import { holderArtifact, registryArtifact } from './execution/contracts.ts';
import { deployerA, owner, startAnvil, ZERO } from './execution/chain.ts';

const UPSTREAM = '0x00000000000000000000000000000000000000aa';
const FIRST_SALT = `0x${'a1'.repeat(32)}`;
const SECOND_SALT = `0x${'a2'.repeat(32)}`;
const REGISTRY_SALT = `0x${'c1'.repeat(32)}`;
const artifacts = new Map([
  ['holder', holderArtifact],
  ['registry', registryArtifact],
]);

let chain;
let snapshot;
let directory;
before(async () => {
  chain = await startAnvil();
});
after(async () => chain?.stop());
beforeEach(async () => {
  snapshot = await chain.rpc('evm_snapshot');
  directory = await mkdtemp(path.join(os.tmpdir(), 'etherplan-adopt-replaced-'));
});
afterEach(async () => {
  await chain.rpc('evm_revert', [snapshot]);
  await rm(directory, { recursive: true, force: true });
});

// `holder` is deployed with a salt or adopted by address; null leaves it out of the root. `bind` adds an owner call
// that points the registry at the holder, so the plan shows what a call that depends on the holder gets.
function spec(holder: Record<string, unknown> | null, { bind = false } = {}) {
  return {
    schema: 1,
    chainId: 31337,
    values: {},
    contracts: [
      {
        id: 'registry',
        artifact: 'Registry.json',
        salt: REGISTRY_SALT,
        args: [owner.address],
        senderIndependent: true,
      },
      ...(holder
        ? [
            {
              id: 'holder',
              artifact: 'Holder.json',
              args: [UPSTREAM],
              checks: { UPSTREAM },
              ...holder,
            },
          ]
        : []),
    ],
    calls: bind
      ? [
          {
            id: 'bindHolder',
            target: 'registry',
            method: 'setBinding',
            args: [{ ref: 'contracts.holder.address' }],
            check: { function: 'binding', equals: { ref: 'contracts.holder.address' } },
            before: { equals: ZERO },
          },
        ]
      : [],
  };
}

const deployed = (salt: string) => ({ salt, senderIndependent: true });
// An adoption by address and runtime code hash, without a salt or initcode.
const adopted = (address: string, codeHash: string) => ({
  address,
  codeHash,
  ignoreMetadata: true,
});

const stateFile = () => path.join(directory, 'state.json');
const journalFile = () => path.join(directory, 'journal.jsonl');

async function journal() {
  try {
    return await readLocalJournal(journalFile());
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// Plans as `etherplan plan` does: from the saved state and the whole local journal.
async function plan(holder: Record<string, unknown> | null, options = {}) {
  return createPlan({
    spec: spec(holder, options),
    artifacts,
    client: chain.client,
    state: await readState(stateFile()),
    journalRecords: await journal(),
    signers: { deployers: [deployerA.address], owner: owner.address },
    maxSpendWei: '1000000000000000000',
  });
}

async function apply(holder: Record<string, unknown> | null, options = {}) {
  const planned = await plan(holder, options);
  const result = await applyPlan({
    plan: planned,
    spec: spec(holder, options),
    artifacts,
    client: chain.client,
    signers: { deployer: [deployerA], owner },
    stateFile: stateFile(),
    journalFile: journalFile(),
    pollIntervalMs: 20,
  });
  assert.equal(result.status, 'applied');
  return planned;
}

const entry = (planned, id: string) => planned.resources.find((resource) => resource.id === id);
const holderAddress = (planned) => entry(planned, 'contract:holder').address;

async function codeHash(address: string) {
  return keccak256(await chain.client.getCode({ address }));
}

// Deploys the holder at a first address, then replaces it under the same ID with a deployment at a second address.
async function deployThenReplace() {
  const first = holderAddress(await apply(deployed(FIRST_SALT)));
  const second = holderAddress(await apply(deployed(SECOND_SALT)));
  assert.notEqual(first.toLowerCase(), second.toLowerCase());
  const record = (await readState(stateFile())).resources['contract:holder'];
  assert.equal(record.address.toLowerCase(), second.toLowerCase());
  assert.equal(record.creationProof.address, second.toLowerCase());
  return { first, second };
}

test('a contract adopted at the address that a replaced deployment held verifies by its code hash', async () => {
  const { first, second } = await deployThenReplace();
  const adoption = adopted(first, await codeHash(first));

  const planned = await plan(adoption, { bind: true });
  const holder = entry(planned, 'contract:holder');
  assert.deepEqual(
    { action: holder.action, missingProofs: holder.observation.missingProofs },
    { action: 'reuse', missingProofs: [] },
  );
  assert.equal(holder.observation.status, 'verified');
  assert.deepEqual(
    holder.observation.proofs.map(({ name, method, matched }) => [name, method, matched]),
    [
      ['runtime-skeleton', 'masked-runtime', true],
      ['runtime', 'expected-code-hash', true],
      ['UPSTREAM', 'getter', true],
    ],
  );
  assert.equal(holder.observation.creationProof, undefined);
  const comparison = holder.observation.stateComparison;
  assert.equal(comparison.previousAddress.toLowerCase(), second.toLowerCase());
  assert.equal(comparison.replacement, true);
  assert.equal(comparison.conflict, false);
  assert.equal(
    comparison.saltChange.reason,
    'The contract now adopts an address instead of deploying with the saved salt.',
  );
  // The call depending on the holder is planned, not held back by an unverified dependency.
  const bind = entry(planned, 'call:bindHolder');
  assert.equal(bind.action, 'call');
  assert.equal(bind.observation.dependencyConflicts, undefined);
  assert.match(
    formatPlanReport(planned, 'adopt', 'local'),
    new RegExp(
      `holder: REUSE at ${first}\\n    Replaces ${second}\\.\\n    The contract now adopts an address instead of deploying with the saved salt\\.`,
      'i',
    ),
  );

  await apply(adoption, { bind: true });
  const record = (await readState(stateFile())).resources['contract:holder'];
  assert.equal(record.address.toLowerCase(), first.toLowerCase());
  assert.equal(record.priorAddress.toLowerCase(), second.toLowerCase());
  assert.equal(record.initcodeHash, null);
  assert.equal(record.creationProof, undefined);
  assert.deepEqual(record.provenance, { kind: 'observed' });

  // The next plan reads the adopted record. It must not take the replaced deployment's transaction as this
  // contract's creation.
  const again = await plan(adoption, { bind: true });
  assert.deepEqual(
    again.resources.map(({ id, action }) => [id, action]),
    [
      ['contract:registry', 'reuse'],
      ['contract:holder', 'reuse'],
      ['call:bindHolder', 'reuse'],
    ],
  );
  assert.equal(entry(again, 'contract:holder').observation.stateComparison.replacement, false);
});

// Retirement removes the record, so this path worked before the fix. The first test reaches the same result
// with the replacing deployment's record still in state.
test('an adoption at the address of a retired contract, with no saved record, verifies by its code hash', async () => {
  const first = holderAddress(await apply(deployed(FIRST_SALT)));
  await apply(null);
  assert.equal((await readState(stateFile())).resources['contract:holder'], undefined);

  const adoption = adopted(first, await codeHash(first));
  const holder = entry(await plan(adoption), 'contract:holder');
  assert.equal(holder.action, 'reuse');
  assert.equal(holder.observation.stateComparison, undefined);
  await apply(adoption);
  assert.equal(entry(await plan(adoption), 'contract:holder').action, 'reuse');
});

test('an adoption at the replaced address with a different code hash is a conflict', async () => {
  const { first } = await deployThenReplace();
  const wrong = `0x${'ee'.repeat(32)}`;
  const holder = entry(await plan(adopted(first, wrong)), 'contract:holder');
  assert.equal(holder.action, 'conflict');
  assert.deepEqual(holder.observation.reasons, [
    `Live runtime hash ${(await codeHash(first)).toLowerCase()} differs from the expected code hash ${wrong}.`,
  ]);
});

test('a CREATE2 contract moved back to its earlier address still needs its own creation proof', async () => {
  const { first, second } = await deployThenReplace();
  // The saved record proves the second deployment only, and planning reads the journal for a creation proof only when
  // the ID has no saved record. The first address has code, but this plan has no creation proof for it.
  const holder = entry(await plan(deployed(FIRST_SALT)), 'contract:holder');
  assert.equal(holder.address.toLowerCase(), first.toLowerCase());
  assert.equal(
    holder.observation.stateComparison.previousAddress.toLowerCase(),
    second.toLowerCase(),
  );
  assert.equal(holder.action, 'unverified');
  assert.equal(holder.observation.creationProof, undefined);
  assert.deepEqual(holder.observation.missingProofs, [
    'The CREATE2 address has code but no verified creation transaction or explicit import. Resume its deployment or import it deliberately.',
  ]);
});
