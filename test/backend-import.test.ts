import assert from 'node:assert/strict';
import test from 'node:test';
import { importOne } from '../src/cli/commands/import.ts';
import {
  acquireLeases,
  deploymentScope,
  openStoredJournal,
  readStoredJournal,
} from '../src/execution/backends.ts';
import { graph, parseSpec } from '../src/spec/index.ts';
import { journalEntry, normalizedArtifact, preparedResource, state } from './interface-fixtures.ts';
import { memoryBackend } from './execution/memory-backend.ts';

async function setup(pending = false) {
  const scope = deploymentScope(
    { project: 'import', environment: 'dev', label: 'test' },
    state.chain,
  );
  const backend = { ...memoryBackend(scope), scope };
  const initial = {
    ...state,
    moduleRoot: true,
    journalSequence: 0,
    lastPlanHash: journalEntry.planHash,
    resources: { 'external:kept': { address: preparedResource.address, transactions: [] } },
  };
  const leases = await acquireLeases({
    lockProvider: backend.lockProvider,
    scope,
    addresses: [journalEntry.signer],
  });
  try {
    const journal = await openStoredJournal({
      ...backend,
      fence: leases.fence,
      assertHeld: () => leases.assertHeld(),
    });
    const { formatVersion: _, sequence: __, ...signed } = journalEntry;
    await journal.append({ ...signed, principal: 'test' });
    const { rawTransaction: ___, ...settled } = signed;
    if (!pending)
      await journal.append({
        ...settled,
        phase: 'verified',
        outcome: 'applied',
        principal: 'test',
      });
    await journal.close();
    await backend.stateStore.compareAndSwap(scope, null, initial, { fence: leases.fence });
  } finally {
    await leases.release();
  }
  const spec = parseSpec({
    schema: 1,
    chainId: state.chain.id,
    contracts: [{ id: 'example', artifact: 'Example.json', address: preparedResource.address }],
  });
  const context = {
    spec,
    ordered: graph(spec),
    artifacts: new Map([['example', normalizedArtifact]]),
    options: { id: 'contract:example' },
    stateFile: '/unused/local-state.json',
    client: {
      getChainId: async () => state.chain.id,
      getCode: async () => '0x6000',
      getBlock: async ({ blockNumber }) => ({
        number: blockNumber ?? 1n,
        hash: state.chain.genesisHash,
      }),
    },
  };
  return { backend, context, initial };
}

test('backend import merges one record without changing unrelated state or encrypted journal history', async (t) => {
  const output = t.mock.method(console, 'log', () => {});
  const { backend, context, initial } = await setup();
  const journal = await readStoredJournal(backend.journalStore, backend.scope);
  await importOne({ ...context, backend });
  const after = (await backend.stateStore.read(backend.scope)).value;
  assert.deepEqual(after.resources['external:kept'], initial.resources['external:kept']);
  assert.equal(after.resources['contract:example'].provenance.kind, 'import');
  assert.equal(after.moduleRoot, initial.moduleRoot);
  assert.equal(after.journalSequence, initial.journalSequence);
  assert.equal(after.lastPlanHash, undefined);
  assert.deepEqual(await readStoredJournal(backend.journalStore, backend.scope), journal);
  assert.deepEqual(JSON.parse(output.mock.calls[0].arguments[0]).scope, backend.scope);
});

test('an unrelated unfinished transaction blocks backend import without changing state or journal', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { backend, context } = await setup(true);
  const before = await backend.stateStore.read(backend.scope);
  const journal = await readStoredJournal(backend.journalStore, backend.scope);
  await assert.rejects(importOne({ ...context, backend }), /unresolved transaction.*apply/i);
  assert.deepEqual(await backend.stateStore.read(backend.scope), before);
  assert.deepEqual(await readStoredJournal(backend.journalStore, backend.scope), journal);
});

test('lease or conditional-write failure leaves backend state intact and releases import locks', async (t) => {
  t.mock.method(console, 'log', () => {});
  for (const failure of ['lease', 'version']) {
    const { backend, context } = await setup();
    const before = await backend.stateStore.read(backend.scope);
    const failing = { ...backend };
    if (failure === 'version')
      failing.stateStore = {
        ...backend.stateStore,
        compareAndSwap: async () => {
          throw new Error('version mismatch');
        },
      };
    else
      failing.lockProvider = {
        acquire: async (...args) => ({
          ...(await backend.lockProvider.acquire(...args)),
          assertHeld: async () => {
            throw new Error('lease lost');
          },
        }),
      };
    await assert.rejects(
      importOne({ ...context, backend: failing }),
      /lease lost|version mismatch/,
    );
    assert.deepEqual(await backend.stateStore.read(backend.scope), before);
    await importOne({ ...context, backend });
  }
});
