import type { Address, Hash } from '../types.ts';

export type CommandName = keyof typeof COMMANDS;
export type CliOptions = {
  value?: string;
  out?: string;
  plan?: string;
  state?: string;
  journal?: string;
  backend?: string;
  'signer-module'?: string;
  id?: string;
  'creation-tx'?: Hash;
  deployers?: string;
  owner?: Address;
  'named-signers'?: string;
  'max-spend-wei'?: string;
  'max-fee-per-gas'?: string;
  'priority-fee-per-gas'?: string;
  'gas-multiplier'?: string;
  'base-fee-multiplier'?: string;
  'replace-max-fee-per-gas'?: string;
  'replace-priority-fee-per-gas'?: string;
  'replace-max-cost-wei'?: string;
  parallel?: boolean;
  pipeline?: boolean;
  rebaseline?: boolean;
  reconfigure?: boolean;
  'receipt-timeout-ms'?: string;
  'verification-timeout-ms'?: string;
  quiet?: boolean;
  json?: boolean;
  in?: string;
  resources?: string;
  from?: string;
  to?: string;
  var?: string[];
  'var-file'?: string[];
  workspace?: string;
};
export function isCommand(value: string | undefined): value is CommandName {
  return value !== undefined && Object.hasOwn(COMMANDS, value);
}
// Options that choose the spec's variable values and state. Every command that reads a spec takes them.
const INPUTS = ['var', 'var-file', 'workspace'];
export const COMMANDS = {
  init: {
    description: 'Initialize and check the configured AWS state backend.',
    options: ['backend', 'state', 'journal', 'reconfigure', ...INPUTS],
  },
  validate: {
    description: 'Check the project and artifacts without an RPC connection.',
    options: [...INPUTS],
  },
  compile: { description: "Print the project's canonical JSON spec.", options: [...INPUTS] },
  graph: {
    description: 'Show resource dependencies without loading artifacts.',
    options: [...INPUTS],
  },
  impact: {
    description: 'Show resources affected by a named value.',
    options: ['value', ...INPUTS],
  },
  plan: {
    description: 'Inspect the chain and save a reviewable plan.',
    options: [
      'out',
      'json',
      'state',
      'journal',
      'backend',
      'signer-module',
      'pipeline',
      'deployers',
      'owner',
      'named-signers',
      'parallel',
      'max-spend-wei',
      ...INPUTS,
    ],
  },
  apply: {
    description: 'Create and approve a fresh plan, or apply one supplied with --plan.',
    options: [
      'plan',
      'state',
      'journal',
      'backend',
      'signer-module',
      'parallel',
      'pipeline',
      'quiet',
      'json',
      'max-spend-wei',
      'max-fee-per-gas',
      'priority-fee-per-gas',
      'gas-multiplier',
      'base-fee-multiplier',
      'replace-max-fee-per-gas',
      'replace-priority-fee-per-gas',
      'replace-max-cost-wei',
      'receipt-timeout-ms',
      'verification-timeout-ms',
      ...INPUTS,
    ],
  },
  verify: {
    description: 'Verify desired state against the chain.',
    options: ['state', 'backend', 'json', ...INPUTS],
  },
  schedule: {
    description: 'Preview signer assignments and execution waves.',
    options: [
      'plan',
      'state',
      'backend',
      'deployers',
      'owner',
      'named-signers',
      'parallel',
      'pipeline',
      ...INPUTS,
    ],
  },
  import: {
    description: 'Record a verified existing contract in local or backend state.',
    options: ['state', 'journal', 'backend', 'id', 'creation-tx', 'rebaseline', ...INPUTS],
  },
  'state rm': {
    description: 'Remove resources from state without touching the chain.',
    options: ['resources', 'state', 'journal', 'backend', ...INPUTS],
  },
  output: {
    description: 'Print recorded contract and external addresses as JSON.',
    options: ['state', 'backend', 'id', 'workspace'],
  },
  adapters: {
    description: 'Generate optional TypeScript artifact adapters.',
    options: ['out', ...INPUTS],
  },
  status: {
    description: 'Inspect a deployment in the production backend.',
    options: ['plan', 'backend'],
  },
  unfinished: {
    description: 'Find the saved plan that an interrupted apply must resume.',
    options: ['backend', 'out'],
  },
  'state pull': {
    description: 'Write a settled deployment scope of an AWS backend to a file.',
    options: ['backend', 'out'],
  },
  'state push': {
    description: 'Write a pulled deployment scope into an empty scope of an AWS backend.',
    options: ['backend', 'in', 'resources'],
  },
  'state mv': {
    description: 'Move a resource from one pulled scope file to another, under another ID.',
    options: ['in', 'out', 'from', 'to'],
  },
};
// Commands that read no project: they read a production backend or the files of state pull.
const BACKEND_COMMANDS = new Set(['status', 'unfinished', 'state pull', 'state push', 'state mv']);
const OPTION_HELP = {
  value: 'Value name for impact',
  out: 'Output path',
  plan: 'Saved plan file',
  state: 'State file (default: .etherplan/<workspace>/state.json in the project directory)',
  journal: 'Journal file (default: <state-file>.journal.jsonl)',
  backend: 'Production backend config file',
  'signer-module': 'Signer module for plan or apply',
  id: 'Resource ID, for example contract:registry',
  resources: 'Comma-separated resource IDs, for example contract:registry,call:setOwner',
  'creation-tx': 'Creation transaction hash used as import proof',
  rebaseline: 'Accept a rebuilt artifact for an existing imported contract',
  reconfigure: 'Accept a changed backend configuration for this project',
  deployers: 'Comma-separated deployer addresses',
  owner: 'Owner signer address for planning or scheduling',
  'named-signers': 'JSON object mapping named signer roles to addresses',
  'max-spend-wei': 'Reviewed maximum total cost in wei per signer for a write plan',
  'max-fee-per-gas':
    'Maximum fee per gas in wei for new transactions (default: --base-fee-multiplier times the base fee, plus the priority fee)',
  'priority-fee-per-gas':
    'Priority fee per gas in wei for new transactions (default: RPC estimate)',
  'gas-multiplier': 'Gas limit as a multiple of the RPC gas estimate, at least 1 (default: 1.2)',
  'base-fee-multiplier':
    'Maximum fee per gas as a multiple of the latest base fee, at least 1, when --max-fee-per-gas is not set (default: 2)',
  'replace-max-fee-per-gas': 'Replacement transaction maximum fee per gas in wei',
  'replace-priority-fee-per-gas': 'Replacement transaction priority fee per gas in wei',
  'replace-max-cost-wei': 'Maximum cost in wei for each replacement transaction',
  'receipt-timeout-ms':
    'Time to wait for each transaction receipt before stopping (default: 120000 ms)',
  'verification-timeout-ms':
    'Time to retry provider errors after a successful deployment (default: 300000 ms)',
  quiet:
    'Suppress live apply progress (the final report, approval prompts, and errors still appear)',
  json: 'Print the structured result as JSON for scripts',
  in: 'File written by state pull',
  from: 'Resource ID in the --in file, for example contract:registry',
  to: 'Resource ID that the resource gets in the --out file',
  parallel: 'Use eligible deployers concurrently (default: serial)',
  pipeline: 'Use a nonce-pinned pipeline plan',
  var: 'Set a declared variable, name=value; repeatable, and the last one wins',
  'var-file': 'Read variable values from an .ethpvars file; repeatable, later files win',
  workspace:
    'Workspace for separate state and main.<name>.ethpvars (default: ETHP_WORKSPACE or default)',
};
const VALUE_OPTIONS = new Set([
  'value',
  'out',
  'plan',
  'state',
  'journal',
  'backend',
  'signer-module',
  'id',
  'resources',
  'creation-tx',
  'deployers',
  'owner',
  'named-signers',
  'max-spend-wei',
  'max-fee-per-gas',
  'priority-fee-per-gas',
  'gas-multiplier',
  'base-fee-multiplier',
  'replace-max-fee-per-gas',
  'replace-priority-fee-per-gas',
  'replace-max-cost-wei',
  'receipt-timeout-ms',
  'verification-timeout-ms',
  'workspace',
  'in',
  'from',
  'to',
]);
const REPEATABLE_OPTIONS = new Set(['var', 'var-file']);
const BOOLEAN_OPTIONS = new Set([
  'parallel',
  'pipeline',
  'quiet',
  'json',
  'rebaseline',
  'reconfigure',
]);
export const SPEC_COMMANDS = Object.fromEntries(
  Object.entries(COMMANDS)
    .filter(([name]) => !BACKEND_COMMANDS.has(name))
    .map(([name, details]) => [name, details.options]),
);

export class UsageError extends Error {}

export function usage(command?: CommandName): string {
  if (!command) {
    return `Usage: etherplan <command> [options]\n\nRun project commands from a directory containing main.ethp.\n\nCommands:\n${Object.entries(
      COMMANDS,
    )
      .map(([name, details]) => `  ${name.padEnd(10)} ${details.description}`)
      .join(
        '\n',
      )}\n\nRun etherplan <command> --help for options.\nRun etherplan --version for the installed version.`;
  }
  const details = COMMANDS[command];
  const describe = (name: keyof typeof OPTION_HELP) =>
    name === 'out' && command === 'plan'
      ? 'Local plan file (default: ./plan.json; - skips the local file)'
      : name === 'out' && command === 'unfinished'
        ? 'File for the unfinished saved plan; not written when no plan is unfinished'
        : name === 'out' && command === 'state pull'
          ? 'File for the pulled scope'
          : name === 'out' && command === 'state mv'
            ? 'Pulled scope file that receives the resource; created when absent'
            : name === 'in' && command === 'state mv'
              ? 'Pulled scope file that has the resource; written again without it'
              : name === 'resources' && command === 'state push'
                ? 'Comma-separated state resources to push (default: all; the whole journal is always pushed)'
                : name === 'out'
                  ? 'Adapter directory (default: ./generated)'
                  : name === 'plan' && command === 'apply'
                    ? 'Saved plan file; omit to create and approve a fresh plan'
                    : name === 'plan' && command === 'status'
                      ? 'Saved plan file (default: ./plan.json)'
                      : OPTION_HELP[name];
  const environment =
    command === 'apply'
      ? '\n\nRequires ETH_RPC_URL. ETH_VERIFICATION_RPC_URL optionally selects an independent deployment-verification RPC.'
      : [
            'init',
            'plan',
            'verify',
            'schedule',
            'import',
            'unfinished',
            'state pull',
            'state push',
          ].includes(command)
        ? '\n\nRequires ETH_RPC_URL.'
        : command === 'output' || command === 'state rm'
          ? '\n\n--backend requires ETH_RPC_URL.'
          : '';
  const signers =
    command === 'apply'
      ? ' Without --signer-module, local apply reads DEPLOYER_PRIVATE_KEY or DEPLOYER_PRIVATE_KEYS and, for owner calls, OWNER_PRIVATE_KEY.'
      : '';
  const project = BACKEND_COMMANDS.has(command)
    ? ''
    : '\nRun from a directory containing main.ethp; all root-level .ethp files form one project.';
  return `Usage: etherplan ${command} [options]\n\n${details.description}${project}\n\nOptions:\n${details.options.map((name) => `  --${name.padEnd(12)} ${describe(name as keyof typeof OPTION_HELP)}`).join('\n')}\n  --help         Show this help${environment}${signers}`;
}

export function parseOptions(args: string[]): CliOptions {
  const options: CliOptions = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!flag?.startsWith('--')) throw new UsageError(`Invalid option ${flag}.`);
    const name = flag.slice(2);
    if (REPEATABLE_OPTIONS.has(name)) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new UsageError(`Option ${flag} needs a value.`);
      ((options as Record<string, string[]>)[name] ??= []).push(value);
      continue;
    }
    if (Object.hasOwn(options, name)) throw new UsageError(`Duplicate option ${flag}.`);
    if (BOOLEAN_OPTIONS.has(name)) {
      (options as Record<string, string | boolean>)[name] = true;
      continue;
    }
    if (!VALUE_OPTIONS.has(name)) throw new UsageError(`Unknown option ${flag}.`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new UsageError(`Option ${flag} needs a value.`);
    (options as Record<string, string | boolean>)[name] = value;
  }
  return options;
}

export function validateOptions(command: CommandName, options: CliOptions): void {
  const allowed = new Set(COMMANDS[command].options);
  for (const name of Object.keys(options)) {
    if (!allowed.has(name)) throw new UsageError(`--${name} is not an option for ${command}.`);
  }
  if (command === 'impact' && !options.value) throw new UsageError('impact needs --value <name>.');
  if (command === 'state pull' && (!options.backend || !options.out))
    throw new UsageError('state pull needs --backend file.json and --out file.json.');
  if (command === 'state push' && (!options.backend || !options.in))
    throw new UsageError('state push needs --backend file.json and --in file.json.');
  if (command === 'state mv' && !(options.in && options.out && options.from && options.to))
    throw new UsageError(
      'state mv needs --in file.json, --out file.json, --from <resource> and --to <resource>.',
    );
  for (const assignment of options.var ?? []) {
    if (!/^[a-z][a-zA-Z0-9_]*=/.test(assignment))
      throw new UsageError(`--var ${assignment} must be name=value, for example --var owner=0x….`);
  }
  if (command === 'import' && !/^contract:[a-z][a-zA-Z0-9_]*$/.test(options.id ?? '')) {
    throw new UsageError('import needs --id contract:<name>.');
  }
  if (
    command === 'state rm' &&
    !options.resources
      ?.split(',')
      .every((id) => /^(contract|external|call):[a-z][a-zA-Z0-9_]*$/.test(id.trim()))
  ) {
    throw new UsageError(
      'state rm needs --resources with IDs such as contract:<name>, call:<name> or external:<name>.',
    );
  }
  if (
    command === 'output' &&
    options.id &&
    !/^(contract|external):[a-z][a-zA-Z0-9_]*$/.test(options.id)
  ) {
    throw new UsageError('output --id needs contract:<name> or external:<name>.');
  }
}

// Checks option combinations after .ethpconfig options are merged in.
export function validateCombination(command: CommandName, options: CliOptions): void {
  if (command === 'plan') {
    if (
      options['signer-module'] &&
      (options.deployers || options.owner || options['named-signers'])
    )
      throw new UsageError(
        'plan --signer-module supplies signer addresses; omit --deployers, --owner, and --named-signers.',
      );
    if (options.pipeline && !options.deployers && !options['signer-module'])
      throw new UsageError(
        'A pipeline plan needs --deployers <address,address> or --signer-module.',
      );
    if (options.parallel && !options.deployers && !options['signer-module'])
      throw new UsageError(
        'plan --parallel needs --deployers <address,address> or --signer-module.',
      );
    if (options.owner && !options.deployers)
      throw new UsageError('plan --owner needs --deployers <address,address>.');
  }
  if (command === 'apply' && options.pipeline && options.parallel) {
    throw new UsageError(
      'A pipeline apply reads the parallel setting from its saved plan; omit --parallel.',
    );
  }
  if (command === 'apply') validateApplyValues(options);
}

const WHOLE = /^[0-9]+$/;

// Config can supply these, so the checks run on the merged options.
function validateApplyValues(options: CliOptions): void {
  for (const name of [
    'max-spend-wei',
    'max-fee-per-gas',
    'priority-fee-per-gas',
    'receipt-timeout-ms',
    'verification-timeout-ms',
  ] as const) {
    const value = options[name];
    if (
      value !== undefined &&
      (!WHOLE.test(value) || (name.endsWith('-ms') && !Number.isSafeInteger(Number(value))))
    ) {
      throw new UsageError(
        `--${name} must be a whole number of ${name.endsWith('-ms') ? 'milliseconds' : 'wei'}.`,
      );
    }
  }
  if (options['max-spend-wei'] !== undefined && BigInt(options['max-spend-wei']) === 0n)
    throw new UsageError('--max-spend-wei must be positive.');
  const maxFee = options['max-fee-per-gas'];
  const priorityFee = options['priority-fee-per-gas'];
  if ((maxFee === undefined) !== (priorityFee === undefined))
    throw new UsageError(
      '--max-fee-per-gas and --priority-fee-per-gas go together; give both or neither.',
    );
  if (maxFee !== undefined && BigInt(maxFee) === 0n)
    throw new UsageError('--max-fee-per-gas must be positive.');
  if (maxFee !== undefined && BigInt(priorityFee!) > BigInt(maxFee))
    throw new UsageError('--priority-fee-per-gas cannot exceed --max-fee-per-gas.');
  for (const name of ['gas-multiplier', 'base-fee-multiplier'] as const) {
    const multiplier = options[name];
    if (
      multiplier !== undefined &&
      (!/^[0-9]+(?:\.[0-9]+)?$/.test(multiplier) || Number(multiplier) < 1)
    ) {
      throw new UsageError(`--${name} must be a decimal number no less than 1, such as 1.5.`);
    }
  }
}
