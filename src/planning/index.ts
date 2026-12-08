import { keccak256 } from 'viem';
import { isUserAddress } from '../address.ts';
import { hashJson } from '../identity.ts';
import {
  dependencyGraphs,
  dependencyMode,
  dependencyWarnings,
  executionOrder,
  graph,
  parseSpec,
  usesDependencyPlan,
} from '../spec/index.ts';
import { executionWaves } from '../scheduling/index.ts';
import { prepareResources, transactionFor } from './resources.ts';
import { createSchedule, normalizeNamedSigners } from '../scheduling/index.ts';
import {
  verificationInconclusive,
  verifyResource,
  verifyResourceTracked,
} from '../verification/index.ts';
import { recoveryProof } from '../recovery.ts';
import { validateState } from '../state/index.ts';
import { assertPinnedAbsent } from '../verification/pinned-runtime.ts';
import type { Block } from 'viem';
import type { ContractStateResource, StateFile } from '../state/types.ts';
import type {
  Address,
  ChainIdentity,
  Client,
  ContractId,
  DistributiveOmit,
  Hash,
  ResourceId,
} from '../types.ts';
import type {
  BindingObservation,
  VerificationResult,
  VerifyOptions,
} from '../verification/types.ts';
import type {
  ArtifactDrift,
  CreatePlanInput,
  CreatorChange,
  DeployableContract,
  Plan,
  PlanAction,
  PlanObservation,
  PlannedResource,
  PlannedRetirement,
  PreparedContract,
  PreparedResource,
  SaltChange,
  StateComparison,
} from './types.ts';
import type { SaltDerivation } from '../spec/types.ts';

export { prepareResources, transactionFor } from './resources.ts';

const HASH = /^0x[0-9a-fA-F]{64}$/;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** A map entry the caller inserted for every resource. */
function lookup<K, V>(map: Map<K, V>, key: K): V {
  const value = map.get(key);
  assert(value !== undefined, `Missing planning entry for ${String(key)}.`);
  return value;
}

// Copies the named fields that are present, so a plan entry never holds `undefined`, which canonical JSON rejects.
function copyDefined(target: Record<string, unknown>, source: object, keys: string[]): void {
  const fields = source as Record<string, unknown>;
  for (const key of keys) if (fields[key] !== undefined) target[key] = fields[key];
}

// The saved plan omits artifacts and initcode; copy only fields defined for each resource kind.
function planResource(
  resource: PreparedResource,
  observation: PlanObservation,
  action: PlanAction,
): PlannedResource {
  const result: Record<string, unknown> = {
    id: resource.id,
    kind: resource.kind,
    dependencies: resource.dependencies,
    address: resource.address,
  };
  copyDefined(result, resource, ['resolutionDependencies', 'executionEdges']);
  if (resource.kind === 'contract') {
    copyDefined(result, resource, [
      'createdBy',
      'artifactHash',
      'initcodeHash',
      'inputsHash',
      'salt',
      'saltDerivation',
      'factory',
      'checks',
      'libraries',
      'expectedCodeHash',
      'ignoreMetadata',
      'creationProofMode',
      'createdCode',
      'signerRole',
      'senderIndependent',
    ]);
  } else if (resource.kind === 'external') {
    copyDefined(result, resource, ['expectedCodeHash', 'checks']);
    result.signerRole = null;
  } else {
    copyDefined(result, resource, [
      'targetId',
      'method',
      'args',
      'check',
      'before',
      'after',
      'additionalChecks',
      'signerRole',
      'ownerOnly',
      'transfersOwnership',
    ]);
  }
  result.action = action;
  result.observation = observation;
  if (action === 'deploy' || action === 'call') result.tx = transactionFor(resource);
  return result as unknown as PlannedResource;
}

function bindingState(observation: VerificationResult): BindingObservation | null {
  return observation.bindingState ?? observation.bindingChecks?.[0]?.observed ?? null;
}

function decide(
  resource: PreparedResource,
  observation: VerificationResult,
  plannedById: Map<ResourceId, PlannedResource>,
): PlanAction {
  if (resource.kind === 'contract' && observation.codeComparison?.mode === 'absent') {
    if (resource.createdBy && plannedById.get(resource.createdBy)?.action === 'call')
      return 'verify';
    return resource.initcode === undefined ? 'conflict' : 'deploy';
  }
  if (resource.kind === 'call') {
    const state = bindingState(observation);
    if (state === 'after') return 'reuse';
    if (state === 'before') return 'call';
    if (
      state === 'read-failed' &&
      observation.bindingChecks.length > 0 &&
      observation.bindingChecks.every((check) => check.targetAbsent === true) &&
      ['deploy', 'verify'].includes(plannedById.get(resource.targetId)?.action ?? '')
    )
      return 'call';
    if (state === 'other' || state === 'read-failed') return 'conflict';
  }
  if (observation.status === 'verified') return 'reuse';
  if (observation.status === 'unverified') return 'unverified';
  return 'conflict';
}

function lower(value: string | null | undefined): string | null {
  return typeof value === 'string' ? value.toLowerCase() : (value ?? null);
}

// A rebuilt artifact for an unchanged deployment is reused only when the saved and live code agree and the new artifact
// verifies the live contract. For a CREATE2 deployment, prepareResources derives the address from the current factory,
// salt, and initcode. A contract that the spec adopts by address has no initcode; each plan verifies it again, so it
// takes the same path. An explicit import keeps its import proof, so it needs an explicit rebaseline.
// Only an observed record counts as adopted: a record without provenance may be an import from an older version.
function artifactDrift(
  resource: PreparedContract,
  record: ContractStateResource,
  verification: VerificationResult,
): ArtifactDrift {
  const reasons: string[] = [];
  const adopted =
    resource.initcodeHash === undefined &&
    record.initcodeHash === null &&
    record.provenance?.kind === 'observed';
  if (!adopted) {
    if (resource.initcodeHash === undefined || record.initcodeHash === null) {
      reasons.push(
        `An imported contract needs an explicit rebaseline: etherplan import --id ${resource.id} --rebaseline.`,
      );
    } else if (lower(record.salt) !== lower(resource.salt)) {
      reasons.push('The saved salt differs from the spec salt.');
    }
  }
  if (!record.codeHash) reasons.push('State has no code hash for this deployment.');
  else if (lower(record.codeHash) !== lower(verification.codeHash))
    reasons.push(
      `Live code hash ${verification.codeHash ?? 'null'} differs from the saved code hash ${record.codeHash}.`,
    );
  if (verification.status !== 'verified')
    reasons.push(`The new artifact leaves the live contract ${verification.status}.`);
  return {
    accepted: reasons.length === 0,
    previousArtifactHash: record.artifactHash,
    artifactHash: resource.artifactHash,
    previousSourceHash: record.sourceHash ?? null,
    sourceHash: resource.artifact.buildIdentity?.sourceHash ?? null,
    baseline: {
      address: record.address,
      initcodeHash: record.initcodeHash,
      inputsHash: record.inputsHash,
      salt: record.salt,
      codeHash: record.codeHash,
    },
    reasons,
  };
}

function generationOf(derivation: SaltDerivation | null | undefined): number {
  return derivation?.generation ?? 0;
}

function describeLabel(label: string | undefined): string {
  return label === undefined ? 'no label' : `label "${label}"`;
}

// Explains a salt that differs from the record: a rotated mixer, a changed label, or a switch between derived and explicit.
function saltChange(
  resource: PreparedContract,
  record: ContractStateResource,
): SaltChange | undefined {
  const previousSalt = record.salt ?? null;
  const salt = resource.salt ?? null;
  if (lower(previousSalt) === lower(salt)) return undefined;
  const previous = record.saltDerivation ?? null;
  const current = resource.saltDerivation ?? null;
  let reason: string;
  if (salt === null)
    reason = 'The contract now adopts an address instead of deploying with the saved salt.';
  else if (previousSalt === null)
    reason = 'The saved record has no salt; the contract was imported by address.';
  else if (previous && current) {
    reason =
      previous.mixer !== current.mixer
        ? `The mixer changed from "${previous.mixer}" to "${current.mixer}".`
        : previous.label !== current.label
          ? `The derive label changed from ${describeLabel(previous.label)} to ${describeLabel(current.label)}.`
          : generationOf(current) < generationOf(previous)
            ? `The generation fell from ${generationOf(previous)} to ${generationOf(current)}; a generation can only rise, because an earlier address may already hold code.`
            : `The generation rose from ${generationOf(previous)} to ${generationOf(current)}.`;
  } else if (previous)
    reason = `The salt is now explicit; the saved salt was derived from mixer "${previous.mixer}".`;
  else if (current)
    reason = `The salt is now derived from mixer "${current.mixer}"; the saved salt was explicit.`;
  else reason = 'The saved salt differs from the spec salt.';
  return { previousSalt, salt, previousDerivation: previous, derivation: current, reason };
}

// A call-created contract has no salt or initcode of its own: its creating call decides its address. A creating call
// whose recorded target differs from its current target explains a moved address, as a changed salt does.
function creatorChange(
  resource: PreparedContract,
  state: StateFile | null,
  creator: PreparedResource | undefined,
): CreatorChange | undefined {
  if (!resource.createdBy || creator?.kind !== 'call') return undefined;
  const record = state?.resources[resource.createdBy];
  if (!record || lower(record.address) === lower(creator.address)) return undefined;
  return {
    callId: resource.createdBy,
    previousTarget: record.address,
    target: creator.address,
    reason: `The creating call ${resource.createdBy} moved from ${record.address} to ${creator.address}.`,
  };
}

// Deployment identity is the address, initcode, constructor inputs, and generation; the artifact hash is provenance.
// A changed address is a replacement when the deployment identity, the salt, or a call-created contract's creating
// call target changed with it; any other one-sided change is a conflict. An artifact-only change is drift. A raised
// generation moves the derived salt, so it replaces an unchanged contract on purpose; a lowered one is a conflict,
// because its earlier address may already hold code.
function compareState(
  resource: PreparedResource,
  state: StateFile | null,
  verification: VerificationResult,
  creator: PreparedResource | undefined,
): StateComparison | null {
  if (resource.kind !== 'contract') return null;
  const record = state?.resources[resource.id];
  if (!record) return null;
  const addressMatches = lower(record.address) === lower(resource.address);
  const previousGeneration = generationOf(record.saltDerivation);
  const generation = generationOf(resource.saltDerivation);
  const identityMatches =
    lower(record.initcodeHash) === lower(resource.initcodeHash) &&
    lower(record.inputsHash) === lower(resource.inputsHash) &&
    previousGeneration === generation;
  const artifactMatches = lower(record.artifactHash) === lower(resource.artifactHash);
  const change = saltChange(resource, record);
  // An adopted contract has no salt, so its changed address stays a conflict unless a moved creating call explains it.
  const resalted = Boolean(change?.previousSalt && change.salt);
  const moved = creatorChange(resource, state, creator);
  const replacement =
    !addressMatches &&
    (!identityMatches || resalted || moved !== undefined) &&
    generation >= previousGeneration;
  const comparison: StateComparison = {
    previousAddress: record.address,
    previousIdentity: {
      artifactHash: record.artifactHash,
      initcodeHash: record.initcodeHash ?? null,
      inputsHash: record.inputsHash,
      generation: previousGeneration,
    },
    addressMatches,
    identityMatches,
    artifactMatches,
    replacement,
    conflict: addressMatches ? !identityMatches : !replacement,
    liveCodeMatchesState:
      record.codeHash === null ||
      record.codeHash === undefined ||
      lower(record.codeHash) === lower(verification.codeHash),
  };
  if (addressMatches && identityMatches && !artifactMatches) {
    comparison.artifactDrift = artifactDrift(resource, record, verification);
    comparison.conflict = !comparison.artifactDrift.accepted;
  }
  if (change) comparison.saltChange = change;
  if (moved) comparison.creatorChange = moved;
  return comparison;
}

function assertBlock(block: Block, location: string): void {
  assert(
    block && typeof block.hash === 'string' && HASH.test(block.hash),
    `${location} block needs a hash.`,
  );
  assert(
    typeof block.number === 'bigint' ||
      (typeof block.number === 'number' && Number.isSafeInteger(block.number)),
    `${location} block needs a number.`,
  );
}

function assertStateChain(state: StateFile | null, chain: ChainIdentity): void {
  if (!state) return;
  assert(state.formatVersion === 1 && state.chain, 'State has an unsupported format.');
  assert(
    Number.isSafeInteger(state.chain.id) &&
      typeof state.chain.genesisHash === 'string' &&
      HASH.test(state.chain.genesisHash),
    'State has an invalid chain identity.',
  );
  assert(
    state.chain.id === chain.id &&
      state.chain.genesisHash.toLowerCase() === chain.genesisHash.toLowerCase(),
    'State belongs to a different chain.',
  );
}

/** Internal, not exported publicly: apply's automatic planning retries inconclusive reads. */
export const RETRY_INCONCLUSIVE_READS = Symbol('retry inconclusive planning reads');

// The plan still confirms its observed block at the end, so retries cannot hide a reorg.
async function verifyRetrying(
  resource: PreparedResource,
  client: Client,
  options: VerifyOptions,
  deadline: number,
): Promise<VerificationResult> {
  let delay = 500;
  for (;;) {
    const result = await verifyResourceTracked(resource, client, options);
    if (!verificationInconclusive(result) || Date.now() >= deadline) return result;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))),
    );
    delay = Math.min(delay * 2, 10_000);
  }
}

/** The complete state/configuration difference, independent of addresses and dependency graphs. */
export function planRetirements(
  state: StateFile | null,
  declared: ReadonlySet<string>,
): PlannedRetirement[] {
  if (!state) return [];
  return Object.keys(state.resources)
    .filter((id) => !declared.has(id))
    .sort()
    .map((id) => ({
      id: id as ResourceId,
      kind: id.split(':')[0] as PlannedRetirement['kind'],
      address: state.resources[id as ResourceId]!.address,
      action: 'retire',
      reason: 'absent from current configuration',
      recordHash: hashJson(state.resources[id as ResourceId]),
    }));
}

/**
 * Builds a plan from one observed chain block. Resolves values in resolution order,
 * evaluates unsafe dependents in execution order, and confirms the
 * observed block is still canonical before hashing the plan. Sends no transactions.
 */
export async function createPlan({
  spec: specInput,
  artifacts,
  client,
  state = null,
  journalRecords = [],
  onResourceCheck,
  pipeline = null,
  signers = null,
  maxSpendWei = null,
  ...internal
}: CreatePlanInput): Promise<Plan> {
  const retry = (internal as { [RETRY_INCONCLUSIVE_READS]?: { timeoutMs: number } })[
    RETRY_INCONCLUSIVE_READS
  ];
  assert(
    client && typeof client.getChainId === 'function' && typeof client.getBlock === 'function',
    'Plan needs a read-only chain client.',
  );
  const spec = parseSpec(specInput);
  const described = usesDependencyPlan(spec);
  const ordered = graph(spec);
  const { resources } = prepareResources(spec, ordered, artifacts);
  const retirements = planRetirements(state, new Set(resources.map(({ id }) => id)));
  const chainId = await client.getChainId();
  assert(chainId === spec.chainId, `Connected to chain ${chainId}; spec requires ${spec.chainId}.`);
  const genesis = await client.getBlock({ blockNumber: 0n });
  const observed = await client.getBlock({ blockTag: 'latest' });
  assertBlock(genesis, 'Genesis');
  assertBlock(observed, 'Observed');
  const chain: ChainIdentity = { id: chainId, genesisHash: genesis.hash };
  assertStateChain(state, chain);

  const deployable = resources.filter(
    (resource): resource is DeployableContract =>
      resource.kind === 'contract' && resource.initcode !== undefined,
  );
  const [first] = deployable;
  if (first) {
    const factory = first.factory;
    assert(
      deployable.every(
        (resource) =>
          resource.factory.address.toLowerCase() === factory.address.toLowerCase() &&
          resource.factory.codeHash.toLowerCase() === factory.codeHash.toLowerCase(),
      ),
      'Plan has inconsistent CREATE2 factories.',
    );
    const code = await client.getCode({ address: factory.address, blockNumber: observed.number });
    assert(
      code && code !== '0x' && keccak256(code).toLowerCase() === factory.codeHash.toLowerCase(),
      'CREATE2 factory code differs or is absent.',
    );
  }

  const observations = new Map<
    ResourceId,
    {
      observation: PlanObservation;
      verification: VerificationResult;
      stateComparison: StateComparison | null;
    }
  >();
  const resourceById = new Map(
    resources.map((resource): [ResourceId, PreparedResource] => [resource.id, resource]),
  );
  const plannedById = new Map<ResourceId, PlannedResource>();
  for (const resource of resources) {
    const options: VerifyOptions = { blockNumber: observed.number };
    const saved = state?.resources[resource.id];
    const recovered =
      resource.kind === 'contract' && !saved
        ? recoveryProof(journalRecords, resource, chain)
        : null;
    const transactionHash =
      saved?.creationProof?.transactionHash ??
      saved?.provenance?.creationTransactionHash ??
      saved?.transactions?.at(-1) ??
      recovered?.transactionHash;
    if (transactionHash) options.transactionHash = transactionHash;
    if (saved?.creationProof || recovered)
      options.creationProof = saved?.creationProof ?? recovered!;
    options.chain = chain;
    options.journalRecords = journalRecords;
    onResourceCheck?.(resource.id);
    const verification = retry
      ? await verifyRetrying(resource, client, options, Date.now() + retry.timeoutMs)
      : await verifyResource(resource, client, options);
    const creator =
      resource.kind === 'contract' && resource.createdBy
        ? resourceById.get(resource.createdBy)
        : undefined;
    const stateComparison = compareState(resource, state, verification, creator);
    const observation: PlanObservation = stateComparison
      ? { ...verification, stateComparison }
      : verification;
    observations.set(resource.id, { observation, verification, stateComparison });
  }
  for (const node of executionOrder(ordered)) {
    const resource = lookup(resourceById, node.id);
    const observedEntry = lookup(observations, node.id);
    const { verification, stateComparison } = observedEntry;
    let { observation } = observedEntry;
    let action: PlanAction = stateComparison?.conflict
      ? 'conflict'
      : decide(resource, verification, plannedById);
    if (resource.kind === 'contract' && action === 'deploy')
      await assertPinnedAbsent(client, resource, observed.number);
    // A predicted CREATE2 address is not an adopted deployment merely because
    // its runtime matches. Another account can submit the same factory calldata
    // while giving constructor-dependent storage a different value.
    const imported =
      state?.resources[resource.id]?.provenance?.kind === 'import' &&
      stateComparison?.addressMatches &&
      stateComparison.identityMatches;
    if (
      resource.kind === 'contract' &&
      resource.initcode !== undefined &&
      action === 'reuse' &&
      !verification.creationProof &&
      !imported
    ) {
      action = 'unverified';
      observation = {
        ...observation,
        status: 'unverified',
        missingProofs: [
          ...observation.missingProofs,
          'The CREATE2 address has code but no verified creation transaction or explicit import. Resume its deployment or import it deliberately.',
        ],
      };
    }
    if (
      (spec.modules || state?.moduleRoot) &&
      action === 'reuse' &&
      state?.resources[resource.id]
    ) {
      const unmet = resource.dependencies.filter((id) =>
        ['deploy', 'call', 'verify'].includes(plannedById.get(id)?.action ?? ''),
      );
      assert(
        unmet.length === 0,
        `Completed ${resource.id} cannot acquire unmet readiness prerequisites: ${unmet.join(', ')}. Its prior execution does not prove this ordering.`,
      );
    }
    const unsafeDependencies = resource.dependencies.filter((dependency) => {
      const planned = plannedById.get(dependency)?.action;
      return planned === 'conflict' || planned === 'unverified';
    });
    if (unsafeDependencies.length > 0) {
      action = 'conflict';
      observation = { ...observation, dependencyConflicts: unsafeDependencies };
    } else if (
      resource.kind === 'call' &&
      action === 'call' &&
      bindingState(verification) === 'read-failed'
    ) {
      observation = {
        ...observation,
        pending: {
          reason: 'Target contract is deployed earlier in this plan.',
          targetId: resource.targetId,
        },
      };
    }
    const entry = planResource(resource, observation, action);
    plannedById.set(entry.id, entry);
  }
  const planned = resources.map((resource) => lookup(plannedById, resource.id));

  const confirmed = await client.getBlock({ blockNumber: observed.number });
  assertBlock(confirmed, 'Confirmed observation');
  assert(
    confirmed.hash.toLowerCase() === observed.hash.toLowerCase(),
    `Observed block ${observed.number} changed while the plan was created.`,
  );

  const artifactHashes = Object.fromEntries(
    resources
      .filter((resource): resource is PreparedContract => resource.kind === 'contract')
      .map((resource): [ContractId, Hash] => [resource.id, resource.artifactHash]),
  );
  const base = {
    ...(spec.modules ? { modules: spec.modules } : {}),
    chain,
    observed: { blockNumber: observed.number.toString(), blockHash: observed.hash },
    stateHash: hashJson(state),
    specHash: hashJson(spec),
    artifactHashes,
    resources: planned,
  };
  const fields: DistributiveOmit<Plan, 'planHash'> =
    described || retirements.length > 0
      ? {
          formatVersion: 2,
          ...base,
          dependencyMode: dependencyMode(spec),
          graphs: dependencyGraphs(ordered),
          executionWaves: executionWaves(planned),
          executionAssumptions: spec.executionAssumptions ?? [],
          warnings: dependencyWarnings(spec, ordered),
        }
      : { formatVersion: 1, ...base };
  if (maxSpendWei !== null) {
    assert(
      (typeof maxSpendWei === 'string' || typeof maxSpendWei === 'bigint') &&
        /^[0-9]+$/.test(String(maxSpendWei)) &&
        BigInt(maxSpendWei) > 0n,
      'Plan maxSpendWei must be a positive decimal wei amount.',
    );
    fields.maxSpendWei = String(maxSpendWei);
  }
  if (signers && pipeline)
    throw new Error('Supply signer addresses through either signers or pipeline.');
  if (signers) {
    const deployers = (signers.parallel ? signers.deployers : signers.deployers?.slice(0, 1))?.map(
      (address) => address.toLowerCase() as Address,
    );
    assert(
      deployers?.length &&
        deployers.every(isUserAddress) &&
        new Set(deployers).size === deployers.length,
      'Plan needs distinct deployer addresses with valid mixed-case checksums.',
    );
    assert(
      signers.owner == null || isUserAddress(signers.owner),
      'Plan owner must be an Ethereum address with a valid mixed-case checksum.',
    );
    const needsOwner = planned.some(
      (resource) => ['deploy', 'call'].includes(resource.action) && resource.signerRole === 'owner',
    );
    assert(!needsOwner || signers.owner, 'Plan with owner actions needs --owner <address>.');
    const named = normalizeNamedSigners(signers.named);
    for (const resource of planned) {
      if (
        ['deploy', 'call'].includes(resource.action) &&
        'signerRole' in resource &&
        resource.signerRole &&
        !['deployer', 'owner'].includes(resource.signerRole)
      )
        assert(
          Object.hasOwn(named, resource.signerRole),
          `No named signer for ${resource.signerRole}.`,
        );
    }
    fields.signers = {
      ...(Object.keys(named).length ? { named } : {}),
      deployers,
      owner: needsOwner && signers.owner ? (signers.owner.toLowerCase() as Address) : null,
      parallel: signers.parallel ?? false,
    };
  }
  if (pipeline) {
    const deployers = (pipeline.parallel ? pipeline.deployers : pipeline.deployers.slice(0, 1)).map(
      (address) => address.toLowerCase() as Address,
    );
    const schedule = createSchedule(fields, deployers, {
      owner: pipeline.owner ?? null,
      named: pipeline.named ?? {},
      parallel: pipeline.parallel ?? false,
      pipeline: true,
    });
    if (schedule.ownerActions.length && !pipeline.owner)
      throw new Error('A pipeline plan with owner actions needs --owner <address>.');
    if (schedule.deferred.length)
      throw new Error(
        `Cannot pipeline unschedulable actions: ${schedule.deferred.map((entry) => entry.id).join(', ')}.`,
      );
    const named = normalizeNamedSigners(pipeline.named);
    fields.pipeline = {
      ...(Object.keys(named).length ? { named } : {}),
      deployers,
      owner: pipeline.owner ? (pipeline.owner.toLowerCase() as Address) : null,
      parallel: pipeline.parallel ?? false,
      waves: schedule.waves,
    };
  }
  const result =
    fields.formatVersion === 2 && retirements.length > 0
      ? {
          ...fields,
          formatVersion: 3 as const,
          mode: 'normal' as const,
          stateSnapshot: validateState(state),
          retirements,
        }
      : fields;
  return { ...result, planHash: hashJson(result) };
}
