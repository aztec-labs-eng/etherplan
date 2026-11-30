import { hashJson } from '../identity.ts';
import { checkFactory, checkVerificationChain, jsonSafe } from './preflight.ts';
import { LIVE_PHASES, intentForSigned, latestRecord } from './journal.ts';
import {
  findBlock,
  findReceipt,
  receiptRetryOptions,
  retryRead,
  validateSignedTransaction,
} from './transactions.ts';
import type { ReceiptRetryOptions } from './transactions.ts';
import { ApplyError } from './errors.ts';
import { isRpcError } from './rpc-error.ts';
import { isRejected, pause, settleBounded } from './shared.ts';
import { recoveryProof, sameRecoveryProof } from '../recovery.ts';
import { STATEFUL_CONSTRUCTOR_LIMITATION_URL } from '../verification/limitations.ts';
import { assertPinnedAbsent, pinnedJournalCommitment } from '../verification/pinned-runtime.ts';
import { append, fail, report, summarizeVerification } from './report.ts';
import type { Client, Hash, ResourceId } from '../types.ts';
import { verificationInconclusive } from '../verification/index.ts';
import { shareReads } from '../verification/shared-reads.ts';
import type { VerificationResult, VerifyOptions } from '../verification/types.ts';
import type {
  ApplyContext,
  JournalRecord,
  PreparedAction,
  Receipt,
  ReceiptJson,
  SignedRecord,
  VerifiedFields,
} from './types.ts';

const lower = (value: string | null | undefined): string | null =>
  typeof value === 'string' ? value.toLowerCase() : (value ?? null);

/** A failed result that a retry or another RPC could still change. */
function providerVerificationFailure(verification: VerificationResult): boolean {
  return (
    verification.status !== 'verified' &&
    (verificationInconclusive(verification) ||
      (verification.reasons.length === 0 &&
        verification.evidence?.creation?.replayFailure === 'provider'))
  );
}

function creationReplayFailed(verification: VerificationResult): boolean {
  const creation = verification.evidence?.creation;
  return (
    verification.status === 'unverified' &&
    verification.reasons.length === 0 &&
    creation?.kind === 'create2' &&
    creation.matched &&
    (creation.replayFailure === 'execution' || creation.replayFailure === 'mismatch')
  );
}

export async function verify(
  ctx: ApplyContext,
  item: PreparedAction,
  options: import('../verification/types.ts').VerifyOptions = {},
  client: Client = ctx.client,
): Promise<VerificationResult> {
  const id = item.planned.id;
  const outcome = ctx.outcomes.get(id);
  let saved =
    options.creationProof ??
    (outcome && 'verification' in outcome ? outcome.verification.creationProof : undefined) ??
    ctx.stateSnapshot?.resources?.[id]?.creationProof ??
    (item.planned.action === 'reuse' ? item.planned.observation.creationProof : undefined);
  const transactionHash =
    options.transactionHash ??
    saved?.transactionHash ??
    ctx.stateSnapshot?.resources?.[id]?.provenance?.creationTransactionHash ??
    ctx.stateSnapshot?.resources?.[id]?.transactions?.at(-1);
  if (saved && options.creationProof === undefined && transactionHash) {
    const currentReceipt = ctx.journal
      .forAction(ctx.plan.planHash, id)
      .filter(
        (record): record is JournalRecord & import('./types.ts').ReceiptFields =>
          record.phase === 'receipt' &&
          record.transactionHash.toLowerCase() === transactionHash.toLowerCase(),
      )
      .at(-1)?.receipt;
    if (currentReceipt && currentReceipt.blockHash.toLowerCase() !== saved.blockHash.toLowerCase())
      saved = undefined;
  }
  // An explicit journal proof must be checked even if its hash disagrees with
  // the record. A proof from previous state may belong to a replaced address.
  const creationProof =
    options.creationProof ??
    (saved &&
    (!transactionHash || saved.transactionHash.toLowerCase() === transactionHash.toLowerCase())
      ? saved
      : undefined);
  return ctx.deps.verifyResource(item.resource, client, {
    ...options,
    chain: ctx.plan.chain,
    journalRecords: ctx.journal.records,
    ...(transactionHash ? { transactionHash } : {}),
    ...(creationProof ? { creationProof } : {}),
  });
}

/** The checks of one verification boundary that are in flight together, with their retries and fallbacks. */
const VERIFY_CONCURRENCY = 4;

/** Gives the view of a client that one verification boundary reads through. */
type ReadScope = (client: Client) => Client;
const direct: ReadScope = (client) => client;

/** One canonical block for a set of checks, and the reads that the checks share at that block. */
interface ReadSnapshot {
  number: bigint;
  hash: Hash;
  reads: ReadScope;
}

/**
 * Selects a latest block at or above the receipt floor. Each client gets one view that shares
 * its identical reads. The views end with the boundary, so a later boundary reads the chain again.
 */
async function openSnapshot(ctx: ApplyContext, minimumBlock = 0n): Promise<ReadSnapshot> {
  const retry = receiptRetryOptions(ctx.config);
  let block = await retryRead(() => ctx.client.getBlock({ blockTag: 'latest' }), retry);
  while (block.number < minimumBlock) {
    if (Date.now() >= retry.deadline)
      throw new ApplyError(
        'dependency',
        `Verification block ${block.number} is behind dependency receipt block ${minimumBlock}.`,
        {
          retryable: true,
          evidence: {
            blockNumber: String(block.number),
            blockHash: block.hash,
            minimumBlockNumber: String(minimumBlock),
          },
        },
      );
    await pause(Math.min(retry.pollIntervalMs, Math.max(0, retry.deadline - Date.now())));
    block = await retryRead(() => ctx.client.getBlock({ blockTag: 'latest' }), retry);
  }
  const views = new Map<Client, Client>();
  return {
    number: block.number,
    hash: block.hash,
    reads(client) {
      const view = views.get(client) ?? shareReads(client);
      views.set(client, view);
      return view;
    },
  };
}

// The alternate RPC may answer only after it agrees on the chain and the anchor block.
async function verifyWithFallback(
  ctx: ApplyContext,
  item: PreparedAction,
  options: VerifyOptions,
  anchor: { blockNumber: bigint; blockHash: Hash },
  reads: ReadScope,
): Promise<VerificationResult | null> {
  let primary: VerificationResult | null = null;
  try {
    primary = await verify(ctx, item, options, reads(ctx.client));
  } catch (error) {
    if (!isRpcError(error)) throw error;
  }
  if (primary && !providerVerificationFailure(primary) && !creationReplayFailed(primary))
    return primary;
  if (ctx.verificationClient) {
    try {
      await checkVerificationChain(ctx.verificationClient, ctx.plan.chain, anchor);
      const alternate = await verify(ctx, item, options, reads(ctx.verificationClient));
      if (alternate.status === 'verified') return alternate;
      // An execution failure from one RPC cannot settle a provider failure from
      // the other. Keep retrying the canonical receipt until one verifies or
      // the bounded verification window expires.
      if ((!primary || providerVerificationFailure(primary)) && creationReplayFailed(alternate))
        return primary;
      if (providerVerificationFailure(alternate))
        return primary && creationReplayFailed(primary) ? alternate : primary;
      return alternate;
    } catch (error) {
      if (!(error instanceof ApplyError && error.code === 'reorg') && !isRpcError(error))
        throw error;
      if (primary && creationReplayFailed(primary)) return null;
    }
  }
  return primary;
}

/**
 * Verifies until a result is conclusive or the caller's deadline passes, rechecking the caller's
 * anchor between attempts. Returns null when no provider produced a result.
 */
async function verifyUntil(
  ctx: ApplyContext,
  item: PreparedAction,
  options: VerifyOptions,
  anchor: { blockNumber: bigint; blockHash: Hash },
  deadline: number,
  recheck: () => Promise<unknown>,
  reads: ReadScope = direct,
): Promise<VerificationResult | null> {
  let delay = 500;
  for (;;) {
    const attempt = await verifyWithFallback(ctx, item, options, anchor, reads);
    if ((attempt && !providerVerificationFailure(attempt)) || Date.now() >= deadline)
      return attempt;
    await recheck();
    await pause(Math.min(delay, Math.max(0, deadline - Date.now())));
    delay = Math.min(delay * 2, 10_000);
  }
}

/**
 * Verifies current state at one canonical block: the block of `shared`, or the latest block.
 * An outage stops resumably, never as drift.
 */
async function verifyCurrent(
  ctx: ApplyContext,
  item: PreparedAction,
  options: VerifyOptions = {},
  shared?: ReadSnapshot,
): Promise<VerificationResult> {
  const retry = receiptRetryOptions(ctx.config);
  const snapshot =
    shared ?? (await retryRead(() => ctx.client.getBlock({ blockTag: 'latest' }), retry));
  const verification = await verifyUntil(
    ctx,
    item,
    { ...options, blockNumber: snapshot.number },
    { blockNumber: snapshot.number, blockHash: snapshot.hash },
    Date.now() + ctx.config.verificationTimeoutMs,
    () => assertCanonicalSnapshot(ctx, snapshot, retry),
    shared?.reads,
  );
  if (verification && !providerVerificationFailure(verification)) return verification;
  throw new ApplyError('dependency', `Verification RPC failed for ${item.planned.id}.`, {
    actionId: item.planned.id,
    retryable: true,
  });
}

export async function markVerified(
  ctx: ApplyContext,
  item: PreparedAction,
  verification: VerificationResult,
  fields: Pick<VerifiedFields, 'outcome'> &
    Partial<
      Pick<
        VerifiedFields,
        'transactionHash' | 'blockNumber' | 'revertedTransaction' | 'unsentTransaction'
      >
    >,
): Promise<void> {
  const { planned } = item;
  await append(ctx, planned.id, {
    phase: 'verified',
    address: planned.address,
    codeHash: verification.codeHash,
    proofHash: hashJson(jsonSafe(verification)),
    verification: summarizeVerification(verification),
    ...(verification.creationProof ? { creationProof: verification.creationProof } : {}),
    ...fields,
  });
  ctx.outcomes.set(planned.id, {
    id: planned.id,
    action: planned.action,
    outcome: fields.outcome,
    address: planned.address,
    ...(fields.transactionHash ? { transactionHash: fields.transactionHash } : {}),
    verification,
  });
}

// Reads the chain before a write: a satisfied postcondition needs no transaction, a failed precondition is a conflict.

export async function precondition(
  ctx: ApplyContext,
  item: PreparedAction,
): Promise<{ satisfied: boolean; verification?: VerificationResult }> {
  const { planned } = item;
  if (planned.action === 'deploy' && planned.kind === 'contract') {
    if (!planned.factory)
      throw new ApplyError('plan-format', `Action ${planned.id} has no CREATE2 factory.`, {
        actionId: planned.id,
      });
    await checkFactory(ctx.client, planned.factory);
    const code = await ctx.client.getCode({ address: planned.address });
    if (!code || code === '0x') {
      await assertPinnedAbsent(
        ctx.client,
        item.resource as import('../planning/types.ts').PreparedContract,
      );
      return { satisfied: false };
    }
    return fail(
      ctx,
      item,
      'conflict',
      'The planned CREATE2 address acquired code without this plan settling a successful deployment transaction. Review and import it explicitly if it is intended.',
      { evidence: { status: 'conflict', address: planned.address } },
    );
  }
  const verification = await verifyCurrent(ctx, item);
  const observed = (verification.bindingChecks ?? []).map((check) => check.observed);
  if (
    verification.status === 'verified' &&
    observed.length > 0 &&
    observed.every((state) => state === 'after')
  )
    return { satisfied: true, verification };
  if (
    verification.bindingState === 'before' ||
    (!verification.bindingState &&
      observed.length > 0 &&
      observed.every((state) => state === 'before'))
  )
    return { satisfied: false, verification };
  return fail(
    ctx,
    item,
    'conflict',
    'The binding has neither its allowed before value nor its desired value.',
    { evidence: summarizeVerification(verification) },
  );
}

export async function stableReceipt(
  ctx: ApplyContext,
  transactionHash: Hash,
  receipt: Receipt | ReceiptJson,
  actionId: ResourceId,
  wait = false,
  retry: ReceiptRetryOptions = receiptRetryOptions(ctx.config),
  confirmations = 1,
): Promise<Receipt> {
  const receipts = (ctx.validatedReceipts ??= new Map());
  const deadline = retry.deadline;
  const anchor = { number: BigInt(receipt.blockNumber), hash: receipt.blockHash.toLowerCase() };
  for (;;) {
    const current =
      receipts.get(transactionHash) ?? (await findReceipt(ctx.client, transactionHash, retry));
    const block = await findBlock(ctx.client, anchor.number, retry);
    // Only a receipt or block that disagrees with the anchor proves a reorg; a lagging node
    // can lack either one while the recorded block is still canonical.
    if (
      (block && block.hash.toLowerCase() !== anchor.hash) ||
      (current &&
        (current.blockHash.toLowerCase() !== anchor.hash || current.blockNumber !== anchor.number))
    ) {
      receipts.clear();
      throw new ApplyError(
        'reorg',
        `Receipt for ${transactionHash} is no longer in its canonical block.`,
        { actionId, retryable: true },
      );
    }
    if (current && block) {
      receipts.set(transactionHash, current);
      const depth =
        confirmations === 1
          ? 1n
          : (await retryRead(() => ctx.client.getBlock({ blockTag: 'latest' }), retry)).number -
            current.blockNumber +
            1n;
      if (depth >= BigInt(confirmations)) return current;
      if (!wait || Date.now() >= deadline)
        throw new ApplyError(
          'finality',
          `Transaction ${transactionHash} has fewer than ${confirmations} confirmations.`,
          { actionId, retryable: true },
        );
    } else if (Date.now() >= deadline) {
      throw new ApplyError(
        'receipt-timeout',
        `Receipt for ${transactionHash} is unavailable at its recorded block ${anchor.number}. Rerun to resume the same transaction.`,
        { actionId, retryable: true },
      );
    }
    await pause(ctx.config.pollIntervalMs);
  }
}

async function reopenVerified(ctx: ApplyContext): Promise<void> {
  for (const item of ctx.prepared.values()) {
    const records = ctx.journal.forAction(ctx.plan.planHash, item.planned.id);
    const latest = records.at(-1);
    if (latest?.phase !== 'verified') continue;
    const hash = latest.transactionHash ?? latest.revertedTransaction;
    if (!hash) continue;
    const signed = records
      .filter(
        (record): record is SignedRecord =>
          record.phase === 'signed' && record.transactionHash.toLowerCase() === hash.toLowerCase(),
      )
      .at(-1);
    if (!signed)
      throw new ApplyError(
        'journal',
        `Reorganized action ${item.planned.id} has no signed bytes.`,
        { actionId: item.planned.id },
      );
    // Reopen this action for its saved-signature recovery path. Never allocate another nonce here.
    await append(ctx, item.planned.id, {
      phase: 'broadcast-attempt',
      reorgRecovery: true,
      signer: signed.signer,
      nonce: signed.nonce,
      transactionHash: signed.transactionHash,
      rebroadcast: true,
      ...(signed.reservationId ? { reservationId: signed.reservationId } : {}),
    });
    ctx.outcomes.delete(item.planned.id);
  }
}

export async function revalidateVerified(
  ctx: ApplyContext,
  wait = false,
  confirmations = 1,
): Promise<void> {
  const retry = receiptRetryOptions(ctx.config);
  const checks = new Map<string, () => Promise<Receipt>>();
  for (const item of ctx.prepared.values()) {
    const records = ctx.journal.forAction(ctx.plan.planHash, item.planned.id);
    const latest = records.at(-1);
    if (latest?.phase !== 'verified') continue;
    const hash = latest.transactionHash ?? latest.revertedTransaction;
    if (!hash) continue;
    const receipt = records
      .filter(
        (record): record is JournalRecord & import('./types.ts').ReceiptFields =>
          record.phase === 'receipt' && record.transactionHash === hash,
      )
      .at(-1)?.receipt;
    if (!receipt)
      throw new ApplyError('journal', `Verified action ${item.planned.id} has no receipt.`, {
        actionId: item.planned.id,
      });
    const known = ctx.validatedReceipts?.get(hash);
    const key =
      known?.blockNumber === BigInt(receipt.blockNumber) &&
      lower(known.blockHash) === lower(receipt.blockHash)
        ? `${receipt.blockNumber}:${lower(receipt.blockHash)}`
        : hash;
    if (!checks.has(key))
      checks.set(key, () =>
        stableReceipt(ctx, hash, receipt, item.planned.id, wait, retry, confirmations),
      );
  }
  const results = await Promise.allSettled([...checks.values()].map((check) => check()));
  const failure =
    results.find(
      (result) =>
        result.status === 'rejected' &&
        result.reason instanceof ApplyError &&
        result.reason.code === 'reorg',
    ) ?? results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') {
    if (failure.reason instanceof ApplyError && failure.reason.code === 'reorg')
      await reopenVerified(ctx);
    throw failure.reason;
  }
}

/** Read every completed resource at one canonical block before persisting or reporting success. */
export async function revalidateDesiredState(
  ctx: ApplyContext,
): Promise<{ number: bigint; hash: Hash }> {
  const snapshot = await openSnapshot(ctx);
  // A failure is reported in plan order: each resource before the first that has no completed verification.
  const completed: PreparedAction[] = [];
  let incomplete: ResourceId | undefined;
  for (const resource of ctx.plan.resources) {
    const item = ctx.prepared.get(resource.id);
    const outcome = ctx.outcomes.get(resource.id);
    if (!item || !outcome || !('verification' in outcome)) {
      incomplete = resource.id;
      break;
    }
    completed.push(item);
  }
  const started = Date.now();
  const results = await settleBounded(completed, VERIFY_CONCURRENCY, async (item) => {
    const { id } = item.planned;
    const retry = receiptRetryOptions(ctx.config);
    const verification = await verifyUntil(
      ctx,
      item,
      { blockNumber: snapshot.number },
      { blockNumber: snapshot.number, blockHash: snapshot.hash },
      Date.now() + ctx.config.verificationTimeoutMs,
      () => assertCanonicalSnapshot(ctx, snapshot, retry),
      snapshot.reads,
    );
    if (!verification || providerVerificationFailure(verification)) {
      throw new ApplyError('postcondition', `Final verification RPC failed for ${id}.`, {
        actionId: id,
        retryable: true,
      });
    }
    if (verification.status !== 'verified') {
      throw new ApplyError(
        'postcondition',
        `The final desired condition is ${verification.status}.`,
        {
          actionId: id,
          evidence: {
            blockNumber: String(snapshot.number),
            blockHash: snapshot.hash,
            verification: summarizeVerification(verification),
          },
        },
      );
    }
    return verification;
  });
  // The checks overlap, so the phase is timed one time and not per resource.
  ctx.timings.verificationMs += Date.now() - started;
  const failure = results.find(isRejected);
  if (failure) throw failure.reason;
  if (incomplete)
    throw new ApplyError('postcondition', `Resource ${incomplete} has no completed verification.`, {
      actionId: incomplete,
    });
  await assertCanonicalSnapshot(ctx, snapshot);
  for (const [index, item] of completed.entries()) {
    const outcome = ctx.outcomes.get(item.planned.id)!;
    const result = results[index];
    if ('verification' in outcome && result?.status === 'fulfilled')
      ctx.outcomes.set(item.planned.id, { ...outcome, verification: result.value });
  }
  return { number: snapshot.number, hash: snapshot.hash };
}

export async function assertCanonicalSnapshot(
  ctx: ApplyContext,
  snapshot: { number: bigint; hash: Hash },
  retry: ReceiptRetryOptions = receiptRetryOptions(ctx.config),
): Promise<void> {
  const block = await retryRead(() => ctx.client.getBlock({ blockNumber: snapshot.number }), retry);
  if (block.hash.toLowerCase() !== snapshot.hash.toLowerCase()) {
    throw new ApplyError('reorg', `Verification block ${snapshot.number} is no longer canonical.`, {
      retryable: true,
      evidence: { expected: snapshot.hash, actual: block.hash },
    });
  }
}

// A receipt does not complete an action. Verify the postcondition at its canonical block.
export async function finish(
  ctx: ApplyContext,
  item: PreparedAction,
  signed: SignedRecord,
  receipt: Receipt,
): Promise<void> {
  const transactionHash = signed.transactionHash;
  await stableReceipt(ctx, transactionHash, receipt, item.planned.id, true);
  if (receipt.status !== 'success' && item.planned.action === 'deploy') {
    return fail(
      ctx,
      item,
      'reverted',
      `Deployment transaction ${transactionHash} reverted; matching code at the target cannot establish this plan's creator.`,
      { transactionHash },
    );
  }
  const verificationStart = Date.now();
  const options = {
    blockNumber: receipt.blockNumber,
    transactionHash,
    account: signed.signer,
    ...(item.planned.action === 'deploy' ? { expectedCreator: signed.signer } : {}),
  };
  const retry = receiptRetryOptions(ctx.config);
  const verification = await verifyUntil(
    ctx,
    item,
    options,
    receipt,
    verificationStart + ctx.config.verificationTimeoutMs,
    () => stableReceipt(ctx, transactionHash, receipt, item.planned.id, false, retry),
  );
  ctx.timings.verificationMs += Date.now() - verificationStart;
  if (receipt.status !== 'success') {
    await stableReceipt(ctx, transactionHash, receipt, item.planned.id);
    if (verification?.status === 'verified')
      return markVerified(ctx, item, verification, {
        outcome: 'already-satisfied',
        revertedTransaction: transactionHash,
      });
    // The revert is certain; whether its desired state already holds is not. Journal nothing,
    // so a rerun checks this transaction again instead of signing another.
    if (!verification || providerVerificationFailure(verification))
      throw new ApplyError(
        'postcondition',
        `Transaction ${transactionHash} reverted, and verification RPC failed. Rerun to check its desired state again.`,
        { actionId: item.planned.id, retryable: true },
      );
    return fail(
      ctx,
      item,
      'reverted',
      `Transaction ${transactionHash} reverted in block ${receipt.blockNumber}.`,
      { transactionHash, evidence: summarizeVerification(verification) },
    );
  }
  if (!verification)
    return fail(
      ctx,
      item,
      'postcondition',
      `Transaction ${transactionHash} succeeded, but verification RPC failed.`,
      { transactionHash, retryable: true },
    );
  await stableReceipt(ctx, transactionHash, receipt, item.planned.id);
  if (verification.status !== 'verified') {
    const retryable = providerVerificationFailure(verification);
    const replayHelp = retryable
      ? verification.evidence?.creation?.replayFailure === 'provider'
        ? ' Retry this saved plan with an RPC endpoint that supports historical state overrides.'
        : ' Rerun this saved plan once the RPC endpoint recovers.'
      : item.planned.action === 'deploy' &&
          verification.missingProofs.some((reason) =>
            reason.includes(STATEFUL_CONSTRUCTOR_LIMITATION_URL),
          )
        ? ` See the stateful constructor limitation and recovery steps: ${STATEFUL_CONSTRUCTOR_LIMITATION_URL}`
        : '';
    await fail(
      ctx,
      item,
      'postcondition',
      `Transaction ${transactionHash} succeeded, but the result is ${verification.status}.${replayHelp}`,
      {
        transactionHash,
        retryable,
        evidence: summarizeVerification(verification),
      },
    );
  }
  if (
    item.planned.action === 'deploy' &&
    (verification.creationProof?.kind !== 'create2' ||
      verification.creationProof.transactionHash.toLowerCase() !== transactionHash.toLowerCase() ||
      verification.creationProof.creator.toLowerCase() !== signed.signer.toLowerCase() ||
      verification.creationProof.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
      verification.creationProof.blockNumber !== receipt.blockNumber.toString())
  ) {
    return fail(
      ctx,
      item,
      'postcondition',
      'Deployment verification has no creation proof from the planned signer.',
      { transactionHash, evidence: summarizeVerification(verification) },
    );
  }
  if (item.resource.kind === 'contract' && item.resource.creationProofMode === 'pinned-runtime') {
    const proof = verification.creationProof;
    const commitment = pinnedJournalCommitment(
      ctx.journal.records,
      item.resource,
      transactionHash,
      ctx.plan.planHash,
      signed.signer,
      { blockHash: receipt.blockHash, blockNumber: receipt.blockNumber },
      ctx.plan.chain,
    );
    if (
      proof?.kind !== 'create2' ||
      proof.method !== 'pinned-runtime' ||
      !commitment ||
      lower(proof.originPlanHash) !== lower(ctx.plan.planHash) ||
      lower(proof.intentCommitment) !== lower(commitment.commitment)
    ) {
      return fail(
        ctx,
        item,
        'postcondition',
        'Deployment verification lacks this plan’s pre-sign pinned-runtime commitment.',
        { transactionHash, evidence: summarizeVerification(verification) },
      );
    }
  }
  await markVerified(ctx, item, verification, {
    outcome: 'applied',
    transactionHash,
    blockNumber: String(receipt.blockNumber),
  });
}

function checkArtifactDrift(
  ctx: ApplyContext,
  item: PreparedAction,
  verification: VerificationResult,
): { previousArtifactHash: Hash; artifactHash: Hash } | null {
  const drift = item.planned.observation?.stateComparison?.artifactDrift;
  if (!drift) return null;
  const { id } = item.planned;
  if (
    item.planned.kind !== 'contract' ||
    drift.accepted !== true ||
    lower(drift.artifactHash) !== lower(item.planned.artifactHash)
  ) {
    throw new ApplyError(
      'plan-not-applicable',
      `${id} is reused without an accepted artifact drift for its planned artifact.`,
      { actionId: id },
    );
  }
  const record = ctx.stateSnapshot?.resources?.[id];
  const saved = record
    ? {
        address: record.address,
        initcodeHash: record.initcodeHash ?? null,
        inputsHash: record.inputsHash,
        salt: record.salt ?? null,
        codeHash: record.codeHash ?? null,
      }
    : null;
  if (
    !saved ||
    !record ||
    hashJson(jsonSafe(saved)) !== hashJson(jsonSafe(drift.baseline)) ||
    ![lower(drift.previousArtifactHash), lower(drift.artifactHash)].includes(
      lower(record.artifactHash),
    )
  ) {
    throw new ApplyError(
      'stale-state',
      `The saved state for ${id} changed after the plan accepted its artifact drift. Create a new plan.`,
      {
        actionId: id,
        evidence: {
          expected: { ...drift.baseline, artifactHash: drift.previousArtifactHash },
          actual: saved && { ...saved, artifactHash: record?.artifactHash },
        },
      },
    );
  }
  if (lower(verification.codeHash) !== lower(drift.baseline.codeHash)) {
    throw new ApplyError(
      'drift',
      `The live code for ${id} changed after the plan accepted its artifact drift. Create a new plan.`,
      { actionId: id, evidence: summarizeVerification(verification) },
    );
  }
  return { previousArtifactHash: drift.previousArtifactHash, artifactHash: drift.artifactHash };
}

/** Reject a saved recovered proof before settling or sending any transaction. */
export function assertRecoveryEvidence(ctx: ApplyContext): void {
  for (const item of ctx.prepared.values()) {
    if (item.planned.action !== 'reuse') continue;
    if (
      item.resource.kind === 'contract' &&
      item.resource.initcode &&
      !ctx.stateSnapshot?.resources?.[item.planned.id]
    ) {
      const recovered = recoveryProof(ctx.journal.records, item.resource, ctx.plan.chain);
      if (!sameRecoveryProof(recovered, item.planned.observation.creationProof)) {
        throw new ApplyError(
          'journal',
          `The recovered creation proof for ${item.planned.id} is absent or differs from the saved plan.`,
          { actionId: item.planned.id },
        );
      }
    }
  }
}

export async function recheckReused(
  ctx: ApplyContext,
  verifications?: ResourceId[],
): Promise<void> {
  for (const item of ctx.prepared.values()) {
    if (verifications ? !verifications.includes(item.planned.id) : item.planned.action !== 'reuse')
      continue;
    if (verifications) await checkExecutionDependencies(ctx, [{ item }]);
    const verification = await verifyCurrent(ctx, item);
    if (verification.status !== 'verified') {
      throw new ApplyError(
        'drift',
        `A resource that the plan reuses is now ${verification.status}. Create a new plan.`,
        { actionId: item.planned.id, evidence: summarizeVerification(verification) },
      );
    }
    if (
      item.resource.kind === 'contract' &&
      item.resource.initcode !== undefined &&
      !verification.creationProof
    ) {
      const imported = ctx.stateSnapshot?.resources[item.planned.id];
      if (
        imported?.provenance?.kind !== 'import' ||
        imported.address.toLowerCase() !== item.resource.address.toLowerCase() ||
        imported.initcodeHash?.toLowerCase() !== item.resource.initcodeHash?.toLowerCase() ||
        imported.inputsHash !== item.resource.inputsHash
      ) {
        throw new ApplyError(
          'unverified',
          'A reused CREATE2 deployment has no verified creation transaction or explicit import.',
          { actionId: item.planned.id },
        );
      }
    }
    const artifactDrift = checkArtifactDrift(ctx, item, verification);
    ctx.outcomes.set(item.planned.id, {
      id: item.planned.id,
      action: 'reuse',
      outcome: 'reused',
      address: item.planned.address,
      verification,
      ...(artifactDrift ? { artifactDrift } : {}),
    });
    await report(ctx, 'resource-reused', { actionId: item.planned.id });
  }
}

// Returns the item if it needs a new transaction.

export async function decide(
  ctx: ApplyContext,
  item: PreparedAction,
): Promise<PreparedAction | null> {
  const records = ctx.journal.forAction(ctx.plan.planHash, item.planned.id);
  const latest = latestRecord(records);
  if (latest?.phase === 'verified') {
    const signed =
      item.planned.action === 'deploy' && latest.transactionHash
        ? records.find(
            (record) =>
              record.phase === 'signed' &&
              record.transactionHash.toLowerCase() === latest.transactionHash?.toLowerCase(),
          )
        : undefined;
    const expectedCreator = signed?.phase === 'signed' ? signed.signer : null;
    if (item.planned.action === 'deploy' && (!latest.transactionHash || !expectedCreator)) {
      throw new ApplyError('journal', 'A verified deployment has no matching signed transaction.', {
        actionId: item.planned.id,
      });
    }
    const verification = await verifyCurrent(ctx, item, {
      ...(latest.transactionHash ? { transactionHash: latest.transactionHash } : {}),
      ...(latest.creationProof ? { creationProof: latest.creationProof } : {}),
      ...(expectedCreator ? { expectedCreator } : {}),
    });
    if (verification.status !== 'verified') {
      await fail(
        ctx,
        item,
        'drift',
        `The action verified earlier but is now ${verification.status}.`,
        { evidence: summarizeVerification(verification) },
      );
    }
    if (
      item.planned.action === 'deploy' &&
      (verification.creationProof?.kind !== 'create2' ||
        verification.creationProof.transactionHash.toLowerCase() !==
          latest.transactionHash?.toLowerCase() ||
        verification.creationProof.creator.toLowerCase() !== expectedCreator?.toLowerCase())
    ) {
      throw new ApplyError(
        'journal',
        'A verified deployment has no valid creation proof from its signed transaction.',
        { actionId: item.planned.id },
      );
    }
    ctx.outcomes.set(item.planned.id, {
      id: item.planned.id,
      action: item.planned.action,
      outcome: latest.outcome,
      address: item.planned.address,
      ...(latest.transactionHash ? { transactionHash: latest.transactionHash } : {}),
      verification,
      resumed: true,
    });
    await report(ctx, 'resource-resumed', { actionId: item.planned.id });
    return null;
  }
  if (latest?.phase === 'failed' && !latest.retryable) {
    if (latest.code !== 'postcondition' || item.planned.action !== 'deploy') {
      throw new ApplyError(
        'previous-failure',
        `This plan already failed here (${latest.code}: ${latest.reason}). Create a new plan to retry.`,
        { actionId: item.planned.id, evidence: latest },
      );
    }
  }
  if (
    latest?.phase === 'failed' &&
    latest.code === 'postcondition' &&
    item.planned.action === 'deploy'
  ) {
    const hash = latest.transactionHash;
    const signed = hash
      ? records
          .filter(
            (record): record is SignedRecord =>
              record.phase === 'signed' && lower(record.transactionHash) === lower(hash),
          )
          .at(-1)
      : null;
    const receipt = hash
      ? records
          .filter(
            (record) => record.phase === 'receipt' && lower(record.transactionHash) === lower(hash),
          )
          .at(-1)
      : null;
    if (
      !hash ||
      !signed ||
      !receipt ||
      receipt.phase !== 'receipt' ||
      receipt.receipt.status !== 'success' ||
      lower(receipt.receipt.transactionHash) !== lower(hash) ||
      receipt.sequence <= signed.sequence ||
      lower(receipt.signer) !== lower(signed.signer) ||
      receipt.nonce !== signed.nonce
    ) {
      throw new ApplyError(
        'journal',
        `A failed deployment ${item.planned.id} has no matching signed transaction and successful receipt.`,
        { actionId: item.planned.id },
      );
    }
    try {
      await validateSignedTransaction(
        signed,
        intentForSigned(records, signed),
        item.planned,
        ctx.plan.chain.id,
      );
    } catch (error) {
      throw new ApplyError(
        'journal',
        `A failed deployment ${item.planned.id} has invalid signed evidence: ${error instanceof Error ? error.message : String(error)}`,
        { actionId: item.planned.id },
      );
    }
    const canonical = await stableReceipt(ctx, hash, receipt.receipt, item.planned.id);
    await finish(ctx, item, signed, canonical);
    return null;
  }
  if (latest && LIVE_PHASES.has(latest.phase))
    throw new ApplyError('journal', `Action has an unsettled ${latest.phase} record.`, {
      actionId: item.planned.id,
    });
  const observed = await precondition(ctx, item);
  if (observed.satisfied) {
    if (!observed.verification)
      throw new ApplyError('unverified', `Action ${item.planned.id} has no verification.`, {
        actionId: item.planned.id,
      });
    await markVerified(ctx, item, observed.verification, { outcome: 'already-satisfied' });
    return null;
  }
  return item;
}

export async function checkExecutionDependencies(
  ctx: ApplyContext,
  work: { item: PreparedAction }[],
  requireCompleted = true,
): Promise<void> {
  // List each distinct dependency with the first action that needs it, in plan order, up to the
  // first dependency that is not complete. A failure is reported in this order.
  const required = new Map<
    ResourceId,
    { item: PreparedAction; dependency: PreparedAction; options: VerifyOptions }
  >();
  let minimumBlock = 0n;
  let incomplete: { item: PreparedAction; id: ResourceId } | undefined;
  list: for (const { item } of work) {
    for (const id of item.planned.dependencies) {
      const dependency = ctx.prepared.get(id);
      const outcome = ctx.outcomes.get(id);
      if (!dependency || (requireCompleted && !(outcome && 'verification' in outcome))) {
        incomplete = { item, id };
        break list;
      }
      if (required.has(id)) continue;
      const records = ctx.journal.forAction(ctx.plan.planHash, id);
      const evidence = records
        .filter(
          (
            record,
          ): record is JournalRecord & (import('./types.ts').ReceiptFields | VerifiedFields) =>
            (record.phase === 'receipt' || record.phase === 'verified') &&
            Boolean(record.transactionHash),
        )
        .at(-1);
      const transactionHash =
        outcome && 'transactionHash' in outcome
          ? outcome.transactionHash
          : evidence?.transactionHash;
      // Recovery can check a dependency before its wave is revisited. Reuse the
      // creation proof this plan journaled instead of replaying the creation.
      const creationProof =
        !outcome && evidence?.phase === 'verified' ? evidence.creationProof : undefined;
      const receipt = records
        .filter(
          (record): record is JournalRecord & import('./types.ts').ReceiptFields =>
            record.phase === 'receipt' && lower(record.transactionHash) === lower(transactionHash),
        )
        .at(-1)?.receipt;
      if (receipt && BigInt(receipt.blockNumber) > minimumBlock)
        minimumBlock = BigInt(receipt.blockNumber);
      required.set(id, {
        item,
        dependency,
        options: {
          ...(transactionHash ? { transactionHash } : {}),
          ...(creationProof ? { creationProof } : {}),
        },
      });
    }
  }
  // The checks of one call read at one block, share their identical reads and overlap.
  const snapshot = required.size ? await openSnapshot(ctx, minimumBlock) : undefined;
  const results = await settleBounded(
    [...required],
    VERIFY_CONCURRENCY,
    async ([id, { item, dependency, options }]) => {
      const verification = await verifyCurrent(ctx, dependency, options, snapshot);
      if (verification.status !== 'verified') {
        throw new ApplyError(
          'dependency',
          `${item.planned.id} needs verified dependency ${id}; it is now ${verification.status}.`,
          {
            actionId: item.planned.id,
            evidence: {
              dependency: id,
              blockNumber: String(snapshot!.number),
              blockHash: snapshot!.hash,
              minimumBlockNumber: String(minimumBlock),
              verification: summarizeVerification(verification),
            },
          },
        );
      }
    },
  );
  const failure = results.find(isRejected);
  if (failure) throw failure.reason;
  if (incomplete)
    throw new ApplyError(
      'dependency',
      `${incomplete.item.planned.id} needs completed dependency ${incomplete.id} before signing.`,
      { actionId: incomplete.item.planned.id },
    );
  // The dependents sign next. Their prerequisites hold only if the block that showed them is still canonical.
  if (snapshot) await assertCanonicalSnapshot(ctx, snapshot);
}
