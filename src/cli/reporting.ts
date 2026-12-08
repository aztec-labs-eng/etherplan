import type { ApplyResult } from '../execution/types.ts';
import type { Plan, PlannedResource } from '../planning/types.ts';
import { moduleResourceLabel } from '../spec/modules.ts';

function countText(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function applyCounts(result: ApplyResult): string {
  const applied = (action: string) =>
    result.resources.filter(
      (resource) =>
        resource.outcome === 'applied' &&
        resource.action === action &&
        !('resumed' in resource && resource.resumed),
    ).length;
  const counts = [
    [applied('deploy'), 'deployed', 'deployed'],
    [applied('call'), 'call executed', 'calls executed'],
    [result.retirements?.length ?? 0, 'retired', 'retired'],
    [
      result.resources.filter((resource) => resource.outcome === 'reused').length,
      'reused',
      'reused',
    ],
    [
      result.resources.filter((resource) => resource.outcome === 'already-satisfied').length,
      'already satisfied',
      'already satisfied',
    ],
    [
      result.resources.filter(
        (resource) => resource.outcome === 'applied' && 'resumed' in resource && resource.resumed,
      ).length,
      'previously completed',
      'previously completed',
    ],
  ] as const;
  const actions = counts
    .filter(([count]) => count > 0)
    .map(([count, singular, plural]) => countText(count, singular, plural));
  const verified = result.resources.filter(
    (resource) => 'verification' in resource && resource.verification?.status === 'verified',
  ).length;
  const failed = result.resources.filter((resource) => resource.outcome === 'failed').length;
  const pending = result.resources.filter((resource) => resource.outcome === 'pending').length;
  return `${actions.join(', ') || '0 actions'}; ${countText(verified, 'verified', 'verified')}${result.status === 'stopped' ? `, ${countText(failed, 'failed', 'failed')}, ${countText(pending, 'pending', 'pending')}` : ''}`;
}

export function formatApplyReport(result: ApplyResult): string {
  const lines = [`Transactions signed this run: ${result.transactionsSigned}`];
  for (const transaction of result.transactions) {
    const resource = result.resources.find((entry) => entry.id === transaction.actionId);
    lines.push(
      '',
      `  ${transaction.actionId} (${resource?.action ?? 'transaction'})`,
      `    hash     ${transaction.transactionHash}`,
      `    signer   ${transaction.signer}`,
      `    nonce    ${transaction.nonce}`,
    );
    if (transaction.wave !== undefined) lines.push(`    wave     ${transaction.wave}`);
    if (transaction.actionId.startsWith('contract:') && resource && 'address' in resource)
      lines.push(`    address  ${resource.address}`);
  }
  for (const resource of result.retirements ?? [])
    lines.push(
      `  ${resource.id}: RETIRED at ${resource.address} (state only; on-chain resource remains).`,
    );
  const reason = result.stoppedAt?.message ?? 'Execution did not complete';
  lines.push(
    '',
    result.status === 'applied'
      ? `Apply complete! ${applyCounts(result)}.`
      : `Apply stopped${result.stoppedAt?.code ? ` (${result.stoppedAt.code})` : ''}: ${/[.!?]$/.test(reason) ? reason : `${reason}.`} ${applyCounts(result)}.`,
  );
  return `${lines.join('\n')}\n`;
}

type VerifyStatus = 'verified' | 'unverified' | 'conflict';

function verifyStatus(resource: PlannedResource): VerifyStatus {
  if (resource.observation.status === 'conflict' || resource.action === 'conflict')
    return 'conflict';
  if (resource.observation.status === 'verified' && resource.action === 'reuse') return 'verified';
  return 'unverified';
}

export function formatVerifyReport(plan: Plan): string {
  const counts: Record<VerifyStatus, number> = { verified: 0, unverified: 0, conflict: 0 };
  const lines: string[] = [];
  for (const resource of plan.resources) {
    const status = verifyStatus(resource);
    counts[status]++;
    lines.push(
      `  ${moduleResourceLabel(plan.modules, resource.id)}: ${status}${resource.address ? ` at ${resource.address}` : ''}`,
    );
    if (status !== 'verified') {
      const reasons = [
        ...new Set([...resource.observation.reasons, ...resource.observation.missingProofs]),
      ];
      if (reasons.length === 0 && resource.action !== 'reuse')
        reasons.push(`Planned action: ${resource.action}.`);
      for (const reason of reasons) lines.push(`    ${reason}`);
    }
  }
  const retirements = plan.formatVersion === 3 ? plan.retirements : [];
  if (retirements.length)
    lines.push(
      `Pending state retirements: ${retirements.length}. Apply an approved plan to retire them.`,
    );
  lines.push(
    '',
    `${counts.unverified || counts.conflict || retirements.length ? 'Verification incomplete' : 'Verification complete'}: ${countText(counts.verified, 'verified', 'verified')}, ${countText(counts.unverified, 'unverified', 'unverified')}, ${countText(counts.conflict, 'conflict')}.`,
  );
  return `${lines.join('\n')}\n`;
}

export function formatPlanReport(plan: Plan, project: string, workspace: string): string {
  const lines = [
    `Plan for ${project} / ${workspace} (chain ${plan.chain.id})`,
    `Plan hash: ${plan.planHash}`,
  ];
  const signers = plan.signers ?? plan.pipeline;
  if (signers)
    lines.push(
      `Signers: deployer ${signers.deployers.join(', ')}${signers.owner ? `; owner ${signers.owner}` : ''}`,
    );
  if (plan.maxSpendWei) lines.push(`Spend ceiling per signer: ${plan.maxSpendWei} wei`);
  const counts = { deploy: 0, call: 0, verify: 0, reuse: 0, conflict: 0, unverified: 0 };
  lines.push('');
  for (const resource of plan.resources) {
    counts[resource.action]++;
    const call =
      resource.kind === 'call'
        ? `; ${resource.method}(${resource.args.map((arg) => JSON.stringify(arg)).join(', ')})${resource.action === 'reuse' ? ' already satisfied' : ''}`
        : '';
    lines.push(
      `  ${moduleResourceLabel(plan.modules, resource.id)}: ${resource.action.toUpperCase()} at ${resource.address}${call}`,
    );
    const comparison = resource.observation?.stateComparison;
    if (comparison?.replacement) {
      lines.push(`    Replaces ${comparison.previousAddress}.`);
      if (comparison.saltChange) lines.push(`    ${comparison.saltChange.reason}`);
      if (comparison.creatorChange) lines.push(`    ${comparison.creatorChange.reason}`);
    }
    if (resource.action === 'conflict' || resource.action === 'unverified') {
      const reasons = new Set([
        ...resource.observation.reasons,
        ...resource.observation.missingProofs,
      ]);
      for (const reason of reasons) lines.push(`    ${reason}`);
    }
  }
  const retirements = plan.formatVersion === 3 ? plan.retirements : [];
  for (const resource of retirements)
    lines.push(
      `  ${resource.id}: RETIRE at ${resource.address} (state retirement only; on-chain resource remains).`,
      `    ${resource.reason}.`,
    );
  const warnings = plan.formatVersion !== 1 ? plan.warnings : [];
  for (const warning of warnings) lines.push(`Warning: ${warning}`);
  const totals = [
    [counts.deploy, 'deployment'],
    [counts.call, 'call'],
    [retirements.length, 'retirement'],
    [counts.verify, 'verification'],
    [counts.reuse, 'reuse'],
    [counts.conflict, 'conflict'],
    [counts.unverified, 'unverified resource'],
  ] as const;
  const summary = totals
    .filter(([count]) => count > 0)
    .map(([count, label]) => countText(count, label))
    .join(', ');
  const blocked = counts.conflict + counts.unverified > 0;
  lines.push(
    '',
    `${blocked ? 'Plan blocked' : 'Plan complete'}: ${!blocked && counts.deploy + counts.call + counts.verify + retirements.length === 0 ? `no changes; ${countText(counts.reuse, 'resource')} reused` : summary}${warnings.length ? `; ${countText(warnings.length, 'warning')}` : ''}.`,
  );
  return `${lines.join('\n')}\n`;
}
