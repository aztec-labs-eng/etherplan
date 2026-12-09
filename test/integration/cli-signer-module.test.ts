import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectDirectory as project, runCli, succeeded } from '../cli.ts';
import { accounts, startAnvil, TEST_KEYS } from '../execution/chain.ts';

const spec = path.join(project, 'test/fixtures/parallel-lab.json');
const moduleFile = path.join(project, 'test/fixtures/multi-signer-module.ts');
const keys = TEST_KEYS.slice(0, 2);
const addresses = accounts.slice(0, 2).map((account) => account.address.toLowerCase());

test('CLI plans and applies parallel deployers through a signer module with local recovery', async () => {
  const anvil = await startAnvil();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'etherplan-signer-module-'));
  const planFile = path.join(directory, 'plan.json');
  const stateFile = path.join(directory, 'state.json');
  const journalFile = path.join(directory, 'journal.jsonl');
  function cli(...args) {
    return runCli(args, { rpcUrl: anvil.url, env: { TEST_DEPLOYER_KEYS: keys.join(',') } });
  }
  try {
    const planned = cli(
      'plan',
      '--json',
      '--fixture',
      spec,
      '--out',
      planFile,
      '--state',
      stateFile,
      '--signer-module',
      moduleFile,
      '--parallel',
      '--max-spend-wei',
      '100000000000000000000',
    );
    assert.deepEqual(succeeded(planned).signers.deployers, addresses);
    const applied = cli(
      'apply',
      '--json',
      '--fixture',
      spec,
      '--plan',
      planFile,
      '--state',
      stateFile,
      '--journal',
      journalFile,
      '--signer-module',
      moduleFile,
      '--parallel',
    );
    assert.equal(succeeded(applied).transactionsSigned, 3);
    assert.equal(BigInt(await anvil.rpc('eth_getTransactionCount', [addresses[0], 'latest'])), 2n);
    assert.equal(BigInt(await anvil.rpc('eth_getTransactionCount', [addresses[1], 'latest'])), 1n);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await anvil?.stop();
  }
});

test('owner-role deployment with no calls works through a signer module in plan and fresh apply', async () => {
  const anvil = await startAnvil();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'etherplan-owner-deploy-'));
  try {
    const specFile = path.join(directory, 'spec.json');
    const planFile = path.join(directory, 'plan.json');
    const stateFile = path.join(directory, 'state.json');
    const source = JSON.parse(await readFile(spec, 'utf8'));
    source.contracts[0].signerRole = 'owner';
    for (const contract of source.contracts)
      contract.artifact = path.join(project, 'test/fixtures/StateFixture.json');
    await writeFile(specFile, JSON.stringify(source));
    const cli = (args, input) =>
      runCli(args, {
        rpcUrl: anvil.url,
        input,
        env: { TEST_DEPLOYER_KEYS: keys[0], TEST_OWNER_KEY: keys[1] },
      });
    const planned = cli([
      'plan',
      '--json',
      '--fixture',
      specFile,
      '--out',
      planFile,
      '--state',
      stateFile,
      '--signer-module',
      moduleFile,
      '--max-spend-wei',
      '100000000000000000000',
    ]);
    assert.equal(succeeded(planned).signers.owner, addresses[1]);
    const applied = cli(
      [
        'apply',
        '--fixture',
        specFile,
        '--state',
        stateFile,
        '--signer-module',
        moduleFile,
        '--max-spend-wei',
        '100000000000000000000',
      ],
      'yes\n',
    );
    assert.equal(applied.status, 0, `${applied.stderr}\n${applied.stdout}`);
    assert.equal(BigInt(await anvil.rpc('eth_getTransactionCount', [addresses[1], 'latest'])), 1n);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await anvil?.stop();
  }
});
