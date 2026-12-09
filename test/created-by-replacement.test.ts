import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { keccak256 } from 'viem';
import { formatPlanReport } from '../src/cli/reporting.ts';
import { createPlan, prepareResources } from '../src/planning/index.ts';
import { recordResource } from '../src/state/index.ts';
import { holderArtifact } from './execution/contracts.ts';
import { startAnvil } from './execution/chain.ts';
import { findResource } from './harness.ts';

const FACTORY_V1 = '0x00000000000000000000000000000000000000f1';
const FACTORY_V2 = '0x00000000000000000000000000000000000000f2';
const PORTAL_V1 = '0x00000000000000000000000000000000000000c1';
const PORTAL_V2 = '0x00000000000000000000000000000000000000c2';
const UPSTREAM = '0x00000000000000000000000000000000000000aa';
const PORTAL_CODE_HASH = keccak256(
  holderArtifact.deployedBytecode.object.replace(
    '00'.repeat(32),
    UPSTREAM.slice(2).padStart(64, '0'),
  ) as `0x${string}`,
);

const factoryAbi = [
  {
    type: 'function',
    name: 'deployPortal',
    stateMutability: 'nonpayable',
    inputs: [],
    outputs: [],
  },
  {
    type: 'function',
    name: 'UPSTREAM',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
];
const artifacts = new Map([['portal', holderArtifact]]);

let chain;
before(async () => {
  chain = await startAnvil();
  for (const factory of [FACTORY_V1, FACTORY_V2])
    await chain.rpc('anvil_setCode', [factory, '0x6000']);
});
after(async () => chain?.stop());

// A factory call creates the Portal at a predicted address; the Portal has no salt or initcode of its own.
function spec(factory: string, portal: string) {
  return {
    schema: 2,
    chainId: 31337,
    externals: {
      portalFactory: { address: factory, codeHash: keccak256('0x6000'), abi: factoryAbi },
    },
    contracts: [
      {
        id: 'portal',
        artifact: 'Portal.json',
        address: portal,
        codeHash: PORTAL_CODE_HASH,
        createdBy: 'call:deployPortal',
      },
    ],
    calls: [
      {
        id: 'deployPortal',
        target: 'external:portalFactory',
        method: 'deployPortal',
        args: [],
        check: { address: portal, function: 'UPSTREAM', args: [], equals: UPSTREAM },
        before: { absent: true },
      },
    ],
  };
}

// The state that applying spec(FACTORY_V1, PORTAL_V1) leaves behind.
async function recordedState() {
  const identity = {
    id: 31337,
    genesisHash: (await chain.client.getBlock({ blockNumber: 0n })).hash,
  };
  const { resources } = prepareResources(spec(FACTORY_V1, PORTAL_V1), undefined, artifacts);
  let state = null;
  for (const resource of resources) {
    state = recordResource({
      resource,
      verification: {
        id: resource.id,
        address: resource.address,
        codeHash: resource.kind === 'contract' ? PORTAL_CODE_HASH : keccak256('0x6000'),
        codeComparison: { mode: 'exact', matched: true },
        proofs: [],
        missingProofs: [],
        bindingChecks: resource.kind === 'call' ? [{ observed: 'after' }] : [],
        status: 'verified',
      },
      state,
      chain: identity,
    });
  }
  return state;
}

const plan = async (factory: string, portal: string) =>
  createPlan({
    spec: spec(factory, portal),
    artifacts,
    client: chain.client,
    state: await recordedState(),
  });

test('a call-created contract whose creating call moved to a new target is a replacement', async () => {
  const moved = await plan(FACTORY_V2, PORTAL_V2);
  const actions = Object.fromEntries(moved.resources.map(({ id, action }) => [id, action]));
  assert.deepEqual(actions, {
    'external:portalFactory': 'reuse',
    'call:deployPortal': 'call',
    'contract:portal': 'verify',
  });
  const portal = findResource(moved, 'contract:portal');
  const comparison = portal.observation.stateComparison;
  assert.equal(comparison.previousAddress, PORTAL_V1);
  assert.equal(comparison.identityMatches, true);
  assert.equal(comparison.replacement, true);
  assert.equal(comparison.conflict, false);
  assert.equal(comparison.saltChange, undefined);
  assert.deepEqual(comparison.creatorChange, {
    callId: 'call:deployPortal',
    previousTarget: FACTORY_V1,
    target: FACTORY_V2,
    reason: `The creating call call:deployPortal moved from ${FACTORY_V1} to ${FACTORY_V2}.`,
  });
  assert.match(
    formatPlanReport(moved, 'bridge', 'local'),
    new RegExp(
      `VERIFY at ${PORTAL_V2}\\n    Replaces ${PORTAL_V1}\\.\\n    The creating call call:deployPortal moved from ${FACTORY_V1} to ${FACTORY_V2}\\.`,
    ),
  );
});

test('a call-created contract that moves while its creating call keeps its target stays a conflict', async () => {
  const unexplained = await plan(FACTORY_V1, PORTAL_V2);
  const portal = findResource(unexplained, 'contract:portal');
  assert.equal(portal.action, 'conflict');
  assert.equal(portal.observation.stateComparison.replacement, false);
  assert.equal(portal.observation.stateComparison.creatorChange, undefined);
});
