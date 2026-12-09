import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { projectDirectory, runCli, succeeded } from '../cli.ts';
import { accounts, startAnvil, TEST_KEYS } from '../execution/chain.ts';

const specFile = path.join(projectDirectory, 'test/fixtures/parallel-lab.json');
const [primaryKey, secondaryKey] = TEST_KEYS;
const [primary, secondary] = accounts.map((account) => account.address.toLowerCase());

const SIGNED = { deployerKeys: [primaryKey, secondaryKey], ownerKey: primaryKey };

const cli = (arguments_, rpcUrl, signed = false) =>
  runCli(arguments_, { rpcUrl, ...(signed ? SIGNED : {}) });

async function runScenario(parallel) {
  const anvil = await startAnvil(['--block-time', '1']);
  const directory = await mkdtemp(
    path.join(os.tmpdir(), `etherplan-cli-${parallel ? 'parallel' : 'sequential'}-`),
  );
  const planFile = path.join(directory, 'plan.json');
  const stateFile = path.join(directory, 'state.json');
  const journalFile = path.join(directory, 'journal.jsonl');
  try {
    const planned = cli(
      [
        'plan',
        '--json',
        '--fixture',
        specFile,
        '--out',
        planFile,
        '--state',
        stateFile,
        '--deployers',
        [primary, secondary].join(','),
        '--max-spend-wei',
        '100000000000000000000',
        ...(parallel ? ['--parallel'] : []),
      ],
      anvil.url,
    );
    assert.equal(planned.status, 0, `${planned.stderr}\n${planned.stdout}`);
    const scheduled = cli(
      [
        'schedule',
        '--fixture',
        specFile,
        '--plan',
        planFile,
        '--deployers',
        parallel ? [primary, secondary].join(',') : primary,
        ...(parallel ? ['--parallel'] : []),
      ],
      anvil.url,
    );
    assert.equal(scheduled.status, 0, `${scheduled.stderr}\n${scheduled.stdout}`);
    const started = performance.now();
    const applied = cli(
      [
        'apply',
        '--json',
        '--fixture',
        specFile,
        '--plan',
        planFile,
        '--state',
        stateFile,
        '--journal',
        journalFile,
        ...(parallel ? ['--parallel'] : []),
      ],
      anvil.url,
      true,
    );
    const elapsedMs = performance.now() - started;
    const result = succeeded(applied);
    const journal = (await readFile(journalFile, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map(JSON.parse);
    const receiptBlocks = Object.fromEntries(
      journal
        .filter((record) => record.phase === 'receipt')
        .map((record) => [record.actionId, BigInt(record.receipt.blockNumber)]),
    );
    return {
      elapsedMs,
      plan: JSON.parse(planned.stdout),
      schedule: JSON.parse(scheduled.stdout),
      result,
      receiptBlocks,
      primaryNonce: BigInt(await anvil.rpc('eth_getTransactionCount', [primary, 'latest'])),
      secondaryNonce: BigInt(await anvil.rpc('eth_getTransactionCount', [secondary, 'latest'])),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
    await anvil?.stop();
  }
}

test('parallel CLI apply shares an independent timed block and preserves predicted addresses', async (t) => {
  const sequential = await runScenario(false);
  const parallel = await runScenario(true);

  const addresses = (plan) =>
    Object.fromEntries(
      plan.resources
        .filter((resource) => resource.kind === 'contract')
        .map((resource) => [resource.id, resource.address]),
    );
  assert.deepEqual(addresses(parallel.plan), addresses(sequential.plan));
  assert.equal(sequential.result.transactionsSigned, 3);
  assert.equal(parallel.result.transactionsSigned, 3);
  assert.equal(sequential.primaryNonce, 3n);
  assert.equal(sequential.secondaryNonce, 0n);
  assert.equal(parallel.primaryNonce, 2n);
  assert.equal(parallel.secondaryNonce, 1n);
  assert.equal(sequential.schedule.parallel, false);
  assert.equal(parallel.schedule.parallel, true);
  assert.deepEqual(
    sequential.schedule.waves[0].batches.flat().map((action) => action.signer),
    [primary, primary],
  );
  assert.deepEqual(
    parallel.schedule.waves[0].batches.flat().map((action) => action.signer),
    [primary, secondary],
  );
  assert.equal(parallel.receiptBlocks['contract:alpha'], parallel.receiptBlocks['contract:beta']);
  assert.ok(parallel.receiptBlocks['contract:gamma'] > parallel.receiptBlocks['contract:alpha']);

  const speedup = sequential.elapsedMs / parallel.elapsedMs;
  t.diagnostic(
    JSON.stringify({
      sequentialMs: Math.round(sequential.elapsedMs),
      parallelMs: Math.round(parallel.elapsedMs),
      sequentialTransactions: sequential.result.transactionsSigned,
      parallelTransactions: parallel.result.transactionsSigned,
      speedup: Number(speedup.toFixed(2)),
    }),
  );
});
