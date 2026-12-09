import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectDirectory, runCli, succeeded } from '../cli.ts';

function cli(...arguments_) {
  return runCli(arguments_);
}

function parseSuccess(result) {
  const value = succeeded(result);
  assert.equal(result.stderr, '');
  return value;
}

test('graph reports the deployment and binding order', () => {
  const result = cli('graph', '--fixture', 'test/fixtures/state-fixture.json');

  const graph = parseSuccess(result);
  assert.deepEqual(
    graph.resolution.map((node) => [node.id, node.needs.map((edge) => edge.id)]),
    [
      ['contract:stateFixture', []],
      ['call:bind', ['contract:stateFixture']],
    ],
  );
});

test('schema 2 graph and validate show both graphs with edge reasons and creation warnings', () => {
  const warning =
    'contract:gamma constructor references contracts.alpha.address without an execution dependency; confirm its constructor does not call the referenced contract.';
  const graph = parseSuccess(cli('graph', '--fixture', 'test/fixtures/split-lab.json'));
  assert.deepEqual(graph.resolution.find((node) => node.id === 'contract:gamma').needs, [
    {
      id: 'contract:alpha',
      reasons: [
        'args[0] needs contracts.alpha.address',
        'checks.BENEFICIARY needs contracts.alpha.address',
      ],
    },
  ]);
  assert.deepEqual(
    graph.execution,
    ['alpha', 'beta', 'gamma'].map((name) => ({ id: `contract:${name}`, after: [] })),
  );
  assert.deepEqual(graph.warnings, [warning]);

  const validation = parseSuccess(cli('validate', '--fixture', 'test/fixtures/split-lab.json'));
  assert.deepEqual(validation.warnings, [warning]);
  assert.deepEqual(
    parseSuccess(cli('validate', '--fixture', 'test/fixtures/parallel-lab.json')).warnings,
    [],
  );
});

test('commands require main.ethp and bundle other .ethp files in the working directory', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'etherplan-cli-spec-'));
  const run = (...args) => runCli(args, { cwd: directory });
  try {
    const missing = run('graph');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /main\.ethp/);

    await copyFile(
      path.join(projectDirectory, 'test/fixtures/state-fixture.json'),
      path.join(directory, 'spec.json'),
    );
    assert.match(runCli(['graph'], { cwd: directory, raw: true }).stderr, /main\.ethp/);
    await rm(path.join(directory, 'spec.json'));
    await writeFile(
      path.join(directory, 'main.ethp'),
      'chain_id = 31337\nresource "contract" "alpha" {\n artifact = "Minimal.json"\n salt = "0x1111111111111111111111111111111111111111111111111111111111111111"\n args = []\n}\n',
    );
    await writeFile(
      path.join(directory, 'other.ethp'),
      'resource "external" "registry" {\n address = "0x0000000000000000000000000000000000000001"\n}\n',
    );
    assert.deepEqual(
      parseSuccess(run('graph')).resolution.map((node) => node.id),
      ['external:registry', 'contract:alpha'],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('impact reports constructor-value replacements in dependency order', () => {
  const first = cli(
    'impact',
    '--fixture',
    'test/fixtures/parallel-lab.json',
    '--value',
    'upstream',
  );
  const second = cli(
    'impact',
    '--fixture',
    'test/fixtures/parallel-lab.json',
    '--value',
    'upstream',
  );

  assert.deepEqual(parseSuccess(first), ['contract:alpha', 'contract:gamma']);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stderr, first.stderr);
  assert.equal(second.stdout, first.stdout);
});

test('graph rejects a missing resource reference before it reads a chain', () => {
  const result = cli('graph', '--fixture', 'test/fixtures/missing-reference.json');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /references unknown contracts\.missing/);
  assert.equal(result.stdout, '');
});

test('graph rejects a dependency cycle before it reads a chain', () => {
  const result = cli('graph', '--fixture', 'test/fixtures/cycle.json');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /dependency cycle/i);
  assert.equal(result.stdout, '');
});

test('the specification rejects signer secrets and unknown fields', () => {
  const result = cli('graph', '--fixture', 'test/fixtures/secret-in-spec.json');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown field privateKey|privateKey/i);
  assert.equal(result.stdout, '');
});
