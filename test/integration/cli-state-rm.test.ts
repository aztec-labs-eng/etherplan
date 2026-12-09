import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { failed, projectDirectory as root, runCli, succeeded } from '../cli.ts';
import { accounts, startAnvil, TEST_KEYS } from '../execution/chain.ts';

const owner = accounts[0].address;
const maxSpend = '100000000000000000000';
const kept = 'contract:module1_4_kept_item';
const moved = 'contract:module1_5_moved_item';
let anvil;
let directory;

const file = (name) => path.join(directory, name);
const stateFile = () => file('.etherplan/default/state.json');

const cli = (args, signed = false) =>
  runCli(args, {
    cwd: directory,
    rpcUrl: anvil.url,
    ...(signed ? { deployerKeys: [TEST_KEYS[0]] } : {}),
  });

// A root that calls one module twice, as a deployment root calls the modules it owns.
async function writeRoot(calls) {
  await writeFile(
    file('main.ethp'),
    [
      'chain_id = 31337',
      ...calls.map(
        (name) =>
          `variable "${name}" {}\nmodule "${name}" {\n  source = "./item"\n  config = var.${name}\n}`,
      ),
    ].join('\n\n'),
  );
  await writeFile(
    file('main.ethpvars'),
    calls.map((name) => `${name} = { mixer = "state-rm/${name}" }`).join('\n'),
  );
}

before(async () => {
  anvil = await startAnvil();
  directory = await mkdtemp(path.join(os.tmpdir(), 'etherplan-cli-state-rm-'));
  await mkdir(file('item'));
  await writeFile(
    file('item/main.ethp'),
    `variable "config" {}
mixer = var.config.mixer

resource "contract" "item" {
  artifact           = "Minimal.json"
  salt               = derive
  args               = []
  sender_independent = true
}`,
  );
  await copyFile(path.join(root, 'test/fixtures/Minimal.json'), file('item/Minimal.json'));
  await writeRoot(['kept', 'moved']);
});

after(async () => {
  await rm(directory, { recursive: true, force: true });
  await anvil?.stop();
});

test('state rm lets a module root drop a module it no longer calls, and the root then plans reuse', async () => {
  const planArgs = ['plan', '--deployers', owner, '--max-spend-wei', maxSpend];
  succeeded(cli([...planArgs, '--json', '--out', 'plan.json']));
  assert.equal(succeeded(cli(['apply', '--json', '--plan', 'plan.json'], true)).status, 'applied');
  const applied = JSON.parse(await readFile(stateFile(), 'utf8'));
  assert.deepEqual(Object.keys(applied.resources).sort(), [kept, moved]);
  const journal = await readFile(`${stateFile()}.journal.jsonl`, 'utf8');
  const nonce = await anvil.rpc('eth_getTransactionCount', [owner, 'latest']);

  await writeRoot(['kept']);
  const retirement = succeeded(cli([...planArgs, '--json', '--out', '-']));
  assert.equal(retirement.formatVersion, 3);
  assert.deepEqual(
    retirement.retirements.map(({ id }) => id),
    [moved],
  );
  failed(
    cli(['state', 'rm', '--resources', `${moved},${kept}`]),
    new RegExp(`The project still declares ${kept}\\.`),
  );
  failed(
    cli(['state', 'rm', '--resources', 'contract:module1_5_other_item']),
    /State has no contract:module1_5_other_item\./,
  );
  assert.deepEqual(JSON.parse(await readFile(stateFile(), 'utf8')), applied);

  assert.deepEqual(succeeded(cli(['state', 'rm', '--resources', moved])), {
    status: 'removed',
    removed: [moved],
    stateFile: stateFile(),
  });
  const removed = JSON.parse(await readFile(stateFile(), 'utf8'));
  assert.deepEqual(Object.keys(removed.resources), [kept]);
  assert.deepEqual(removed.resources[kept], applied.resources[kept]);
  assert.equal(removed.moduleRoot, true);
  assert.equal(removed.lastPlanHash, undefined);
  assert.equal(await readFile(`${stateFile()}.journal.jsonl`, 'utf8'), journal);
  assert.equal(await anvil.rpc('eth_getTransactionCount', [owner, 'latest']), nonce);

  const plan = succeeded(cli([...planArgs, '--json', '--out', '-']));
  assert.deepEqual(
    plan.resources.map((resource) => [resource.id, resource.action]),
    [[kept, 'reuse']],
  );
});

test('state rm needs resource ids and explains itself', () => {
  const missing = cli(['state', 'rm']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /state rm needs --resources/);
  const help = cli(['state', 'rm', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: etherplan state rm \[options\]/);
  assert.match(help.stdout, /Remove resources from state without touching the chain\./);
});

test('disabled resources retire through normal CLI apply without keys or spend options', async () => {
  const moduleFile = file('item/main.ethp');
  await writeFile(
    moduleFile,
    (await readFile(moduleFile, 'utf8')).replace(
      'artifact           =',
      'enabled            = false\n  artifact           =',
    ),
  );
  const before = await readFile(stateFile(), 'utf8');
  const journal = await readFile(`${stateFile()}.journal.jsonl`, 'utf8');
  const plan = succeeded(cli(['plan', '--json', '--out', 'retirement.json']));
  assert.deepEqual(plan.resources, []);
  assert.deepEqual(
    plan.retirements.map(({ id }) => id),
    [kept],
  );
  assert.equal(await readFile(stateFile(), 'utf8'), before);
  const result = succeeded(cli(['apply', '--json', '--plan', 'retirement.json']));
  assert.equal(result.status, 'applied');
  assert.equal(result.transactionsSigned, 0);
  assert.deepEqual(JSON.parse(await readFile(stateFile(), 'utf8')).resources, {});
  assert.equal(await readFile(`${stateFile()}.journal.jsonl`, 'utf8'), journal);
});
