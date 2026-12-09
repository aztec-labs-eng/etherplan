// Runs the built CLI, dist/cli.js, for the CLI tests. By default a JSON fixture named by --fixture, or a spec.json in
// the working folder, becomes a main.ethp project first (see project-cli.mjs); `raw` runs the CLI on the folder as is.
import assert from 'node:assert/strict';
import {
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
  type SpawnSyncReturns,
} from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from './project-cli.mjs';

export const projectDirectory = fileURLToPath(new URL('..', import.meta.url));
export const cliFile = path.join(projectDirectory, 'dist/cli.js');

export interface CliOptions {
  // The working folder. Defaults to the project folder.
  cwd?: string;
  // ETH_RPC_URL. Empty leaves the CLI without an RPC.
  rpcUrl?: string;
  // DEPLOYER_PRIVATE_KEYS and OWNER_PRIVATE_KEY. Signer keys from the test's own environment are never passed on.
  deployerKeys?: string[];
  ownerKey?: string;
  // More environment variables, applied last.
  env?: Record<string, string>;
  input?: string;
  raw?: boolean;
}

function environment({ rpcUrl = '', deployerKeys = [], ownerKey = '', env = {} }: CliOptions) {
  return {
    ...process.env,
    ETH_RPC_URL: rpcUrl,
    DEPLOYER_PRIVATE_KEY: '',
    DEPLOYER_PRIVATE_KEYS: deployerKeys.join(','),
    OWNER_PRIVATE_KEY: ownerKey,
    ...env,
  };
}

export function runCli(args: string[], options: CliOptions = {}): SpawnSyncReturns<string> {
  return (options.raw ? nodeSpawnSync : spawnSync)(process.execPath, [cliFile, ...args], {
    cwd: options.cwd ?? projectDirectory,
    encoding: 'utf8',
    input: options.input,
    env: environment(options),
  });
}

// Starts the CLI without waiting for it, writing `input` to its stdin if given. `output` returns what it has
// printed so far.
export function startCli(args: string[], options: CliOptions = {}) {
  const child = (options.raw ? nodeSpawn : spawn)(process.execPath, [cliFile, ...args], {
    cwd: options.cwd ?? projectDirectory,
    env: environment(options),
    stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (options.input !== undefined) child.stdin.end(options.input);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  return { child, output: () => ({ stdout, stderr }) };
}

// Asserts that the CLI exited 0 and returns its JSON output.
export function succeeded(result: SpawnSyncReturns<string>) {
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

// Asserts that the CLI exited 1 with an error matching `pattern`.
export function failed(result: SpawnSyncReturns<string>, pattern: RegExp) {
  assert.equal(result.status, 1, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stderr, pattern);
}
