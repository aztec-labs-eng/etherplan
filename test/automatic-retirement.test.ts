import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { keccak256, zeroAddress } from 'viem';
import { applyPlan } from '../src/execution/index.ts';
import { acquireLeases, deploymentScope, readStoredJournal } from '../src/execution/backends.ts';
import { hashJson } from '../src/identity.ts';
import { createPlan } from '../src/planning/index.ts';
import { state as exampleState } from './interface-fixtures.ts';
import { deployerA, fixture, startAnvil } from './execution/chain.ts';
import { memoryBackend } from './execution/memory-backend.ts';

const keptAddress = '0x00000000000000000000000000000000000000a1';
const oldController = '0x00000000000000000000000000000000000000a2';
const oldIds = [
  'contract:module2_8_nameCore_k4_main_addPasskeySIPA',
  'contract:module2_8_nameCore_k4_main_depositSIPA',
  'contract:module2_8_nameCore_k4_main_registrationSIPA',
  'contract:module2_8_nameCore_k4_main_sipaFactory',
  ...['Deposit', 'Registration', 'AddPasskey', 'Resolver'].map((name) => `call:bless${name}`),
  'call:module2_8_nameCore_k4_main_addFeeTokenBeneficiary',
].sort();
let chain;
let nextScope = 0;
before(async () => {
  chain = await startAnvil();
  await chain.rpc('anvil_setCode', [keptAddress, '0x6000']);
  await chain.rpc('anvil_setCode', [oldController, '0x6000']);
});
after(async () => chain?.stop());

function rehash(plan) {
  const { planHash: _, ...fields } = plan;
  return { ...fields, planHash: hashJson(fields) };
}

async function setup() {
  const identity = {
    id: 31337,
    genesisHash: (await chain.client.getBlock({ blockNumber: 0n })).hash,
  };
  const scope = deploymentScope(
    { project: 'retirement', environment: 'dev', label: String(++nextScope) },
    identity,
  );
  const backend = memoryBackend(scope);
  const spec = {
    schema: 2,
    chainId: 31337,
    contracts: [],
    externals: { kept: { address: keptAddress, codeHash: keccak256('0x6000') } },
  };
  const artifacts = new Map();
  const state = {
    formatVersion: 1,
    moduleRoot: true,
    journalSequence: 0,
    chain: identity,
    resources: {
      'external:kept': { address: keptAddress, transactions: [] },
      ...Object.fromEntries(
        oldIds.map((id) => [
          id,
          id.startsWith('contract:')
            ? structuredClone(exampleState.resources['contract:example'])
            : {
                address: id.endsWith('addFeeTokenBeneficiary') ? oldController : keptAddress,
                transactions: [],
              },
        ]),
      ),
    },
  };
  const seed = async (value) => {
    const leases = await acquireLeases({
      lockProvider: backend.lockProvider,
      scope,
      addresses: [zeroAddress],
    });
    try {
      await backend.stateStore.compareAndSwap(
        scope,
        (await backend.stateStore.read(scope))?.version ?? null,
        value,
        { fence: leases.fence },
      );
    } finally {
      await leases.release();
    }
  };
  await seed(state);
  const plan = (input = { spec, artifacts }, extra = {}) =>
    createPlan({ ...input, client: chain.client, state, ...extra });
  const apply = (plan, extra = {}) =>
    applyPlan({
      plan,
      spec,
      artifacts,
      client: chain.client,
      ...backend,
      scope,
      confirmations: 1,
      pollIntervalMs: 20,
      ...extra,
    });
  return { backend, scope, spec, artifacts, state, seed, plan, apply };
}

test('ordinary plans retire all omitted IDs, retain declared records, and leave chain and journal intact', async () => {
  const ws = await setup();
  const before = await ws.backend.stateStore.read(ws.scope);
  const nonce = await chain.client.getTransactionCount({ address: deployerA.address });
  const plan = await ws.plan();
  assert.equal(plan.formatVersion, 3);
  assert.deepEqual(
    plan.retirements.map(({ id }) => id),
    oldIds,
  );
  assert.deepEqual(
    plan.resources.map(({ id, action }) => [id, action]),
    [['external:kept', 'reuse']],
  );
  assert.deepEqual(await ws.backend.stateStore.read(ws.scope), before);
  const journal = await readStoredJournal(ws.backend.journalStore, ws.scope);
  const result = await ws.apply(plan, {
    signerProvider: {
      address() {
        throw new Error('must not load a signer');
      },
    },
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.transactionsSigned, 0);
  assert.deepEqual(
    result.retirements.map(({ id }) => id),
    oldIds,
  );
  const after = (await ws.backend.stateStore.read(ws.scope)).value;
  assert.deepEqual(Object.keys(after.resources), ['external:kept']);
  assert.equal(after.moduleRoot, true);
  assert.equal(after.lastPlanHash, plan.planHash);
  assert.deepEqual(await readStoredJournal(ws.backend.journalStore, ws.scope), journal);
  assert.equal(await chain.client.getCode({ address: oldController }), '0x6000');
  assert.equal(await chain.client.getTransactionCount({ address: deployerA.address }), nonce);
  assert.equal((await ws.apply(plan)).status, 'applied');
});

test('an intentionally empty root commits retirement without a desired resource or signer', async () => {
  const ws = await setup();
  const input = { spec: { schema: 1, chainId: 31337, contracts: [] }, artifacts: new Map() };
  const plan = await ws.plan(input);
  assert.equal(plan.retirements.length, 10);
  assert.deepEqual(plan.resources, []);
  assert.equal((await ws.apply(plan, input)).status, 'applied');
  assert.deepEqual((await ws.backend.stateStore.read(ws.scope)).value.resources, {});
});

test('saved retirements reject changed state and rehashed changes to the removal set or snapshot', async () => {
  const ws = await setup();
  const plan = await ws.plan();
  const before = await ws.backend.stateStore.read(ws.scope);
  for (const changed of [
    { ...plan, retirements: plan.retirements.slice(1) },
    {
      ...plan,
      retirements: [...plan.retirements, { ...plan.retirements[0], id: 'external:kept' }],
    },
    { ...plan, stateSnapshot: { ...plan.stateSnapshot, journalSequence: 99 } },
    { ...plan, graphs: { ...plan.graphs, execution: [] } },
  ]) {
    await assert.rejects(ws.apply(rehash(changed)));
    assert.deepEqual(await ws.backend.stateStore.read(ws.scope), before);
  }
  await ws.seed({ ...ws.state, journalSequence: 1 });
  await assert.rejects(ws.apply(plan), { code: 'stale-state' });
});

test('legacy plans do not acquire retirements when applied by the new executor', async () => {
  const ws = await setup();
  const { retirements: _, stateSnapshot: __, mode: ___, ...fields } = await ws.plan();
  const plan = rehash({ ...fields, formatVersion: 2 });
  assert.equal((await ws.apply(plan, { signers: { deployer: [deployerA] } })).status, 'applied');
  assert.deepEqual(
    Object.keys((await ws.backend.stateStore.read(ws.scope)).value.resources).sort(),
    ['external:kept', ...oldIds].sort(),
  );
});

test('mixed execution preserves retired records on failure, then removes them only at successful commit', async () => {
  const ws = await setup();
  const input = fixture({ withCall: false });
  input.spec.contracts = input.spec.contracts.filter(({ id }) => id === 'alpha');
  input.spec.externals = ws.spec.externals;
  const plan = await ws.plan(input, {
    signers: { deployers: [deployerA.address] },
    maxSpendWei: '100000000000000000000',
  });
  const options = { ...input, signers: { deployer: [deployerA] } };
  const before = await ws.backend.stateStore.read(ws.scope);
  await assert.rejects(
    ws.apply(plan, {
      ...options,
      hooks: {
        afterRecord(record) {
          if (record.phase === 'verified') throw new Error('runner stopped before state commit');
        },
      },
    }),
    /runner stopped before state commit/,
  );
  assert.deepEqual(await ws.backend.stateStore.read(ws.scope), before);
  const journal = await readStoredJournal(ws.backend.journalStore, ws.scope);
  assert.equal((await ws.apply(plan, options)).status, 'applied');
  const after = (await ws.backend.stateStore.read(ws.scope)).value;
  assert.deepEqual(Object.keys(after.resources).sort(), ['contract:alpha', 'external:kept']);
  assert.deepEqual(
    (await readStoredJournal(ws.backend.journalStore, ws.scope)).slice(0, journal.length),
    journal,
  );
});

test('an unresolved transaction from another plan blocks retirement without editing state or journal', async () => {
  const ws = await setup();
  const input = fixture({ withCall: false });
  input.spec.contracts = input.spec.contracts.filter(({ id }) => id === 'beta');
  const plan = await ws.plan(input, {
    signers: { deployers: [deployerA.address] },
    maxSpendWei: '100000000000000000000',
  });
  await assert.rejects(
    ws.apply(plan, {
      ...input,
      signers: { deployer: [deployerA] },
      hooks: {
        afterRecord(record) {
          if (record.phase === 'signed') throw new Error('runner stopped after signing');
        },
      },
    }),
    /runner stopped after signing/,
  );
  const before = await ws.backend.stateStore.read(ws.scope);
  const journal = await readStoredJournal(ws.backend.journalStore, ws.scope);
  await assert.rejects(ws.apply(await ws.plan()), { code: 'plan-mismatch' });
  assert.deepEqual(await ws.backend.stateStore.read(ws.scope), before);
  assert.deepEqual(await readStoredJournal(ws.backend.journalStore, ws.scope), journal);
  // Resolve the signature before the shared test chain reuses this signer.
  await ws.apply(plan, { ...input, signers: { deployer: [deployerA] } });
});
