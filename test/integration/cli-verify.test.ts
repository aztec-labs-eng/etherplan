import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { runCli } from '../cli.ts';
import { accounts, startAnvil } from '../execution/chain.ts';

const predictedAddress = '0x9b4d20e8136d023abd3f1e51ffb5f33002b30500';
const signer = accounts[0].address.toLowerCase();
let anvil;

function runVerify() {
  return runCli(['verify', '--fixture', 'test/fixtures/minimal-create2.json'], {
    rpcUrl: anvil.url,
  });
}

before(async () => {
  anvil = await startAnvil();
});

after(async () => {
  await anvil?.stop();
});

test('verify fails on absent, wrong, or unproven CREATE2 runtime without a write', async () => {
  const blockBefore = await anvil.rpc('eth_blockNumber');
  const nonceBefore = await anvil.rpc('eth_getTransactionCount', [signer, 'latest']);

  const absent = runVerify();
  assert.equal(absent.status, 1);
  assert.match(`${absent.stdout}\n${absent.stderr}`, /contract:minimal/);
  assert.match(`${absent.stdout}\n${absent.stderr}`, /absent|no code|deploy|conflict/i);

  await anvil.rpc('anvil_setCode', [predictedAddress, '0x6001']);
  const wrong = runVerify();
  assert.equal(wrong.status, 1);
  assert.match(`${wrong.stdout}\n${wrong.stderr}`, /contract:minimal/);
  assert.match(`${wrong.stdout}\n${wrong.stderr}`, /runtime|conflict|mismatch|differs/i);

  await anvil.rpc('anvil_setCode', [predictedAddress, '0x6000']);
  const exact = runVerify();
  assert.equal(exact.status, 1, exact.stderr);
  assert.match(exact.stdout, /contract:minimal/);
  assert.match(exact.stdout, /unverified|creation|import/i);

  assert.equal(await anvil.rpc('eth_blockNumber'), blockBefore);
  assert.equal(await anvil.rpc('eth_getTransactionCount', [signer, 'latest']), nonceBefore);
});
