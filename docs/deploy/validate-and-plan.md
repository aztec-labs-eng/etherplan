# Validate and review a plan

Part of [Deploy contracts](index.md).

Run offline validation in CI without an RPC URL or signer keys:

```sh
etherplan graph
etherplan impact --value owner
etherplan validate
```

Run these commands from the project root containing `main.ethp`. Etherplan loads every root-level `.ethp` file together, in filename order, regardless of how many there are.

`validate` checks the complete spec, dependency graph, artifacts, declared source and contract names, ABI getters and expected values, constructor arguments, linked libraries, and every call method and argument. Declared `source` and `name` must exactly match identities present in the artifact; missing identities are errors. An external with checks must provide an ABI. Validation checks all declarations even when the desired chain state might already be satisfied.

Set `ETH_RPC_URL` to the target RPC endpoint for a live plan. Plan reads the chain and writes no transactions:

```sh
etherplan plan --deployers 0xYourDeployer --owner 0xYourOwner --max-spend-wei 100000000000000000 --out plan.json
```

`plan` prints a readable report with one line per resource, warnings, and reasons for conflicts or missing proof. It saves the full JSON to `plan.json` in the working directory by default. Use `--out path/to/plan.json` to choose a file, or `--out -` to skip the local file. Use `--json` to print the full JSON instead of the readable report; for example, `etherplan plan --json --out -` with the required signer and spend options. CI jobs that need the full plan in their logs must request `--json` or retain the saved file.

| Command | Structural checks | Artifact and ABI checks | Live-chain checks |
| --- | --- | --- | --- |
| `graph`, `impact`, `compile` | Yes | No | No |
| `validate`, `adapters` | Yes | Yes | No |
| `plan`, `schedule`, `verify`, `import`, `apply` | Yes | Yes | Yes |

`apply` repeats offline validation and checks the plan against current inputs before it signs or sends a transaction. `graph` reports structure and dependencies only; it does not load artifacts.

Review the plan before apply. Each resource has an action: `reuse`, `deploy`, `call`, `conflict`, or `unverified`. The plan includes exact transaction destinations and data for writes, plus spec and artifact hashes, chain identity, an observed block hash, signer addresses, and `maxSpendWei`. Supply `--owner` when the plan has owner actions. The ceiling is in wei per signer and covers the total maximum cost of its signed transactions across all waves and restarts. Apply checks live fees and gas against it before signing; `apply --plan --max-spend-wei` can lower it but never raise it. A plan with a conflict or missing proof cannot be applied.


## Resources removed from configuration

A normal plan compares the complete compiled root with the selected scope's state. Every recorded contract, call, or external absent from that root appears separately as a `retire` action. This includes removed modules, missing repetition keys, and disabled resources. Planning changes no state.

Retirement removes only Etherplan's state record. It sends no transaction, leaves contracts and previous call effects on chain, and preserves journals and signer history. Apply commits approved retirements only after the desired deployment and final verification succeed. Failed or interrupted deployment leaves those records in state until the plan completes.

Plans containing retirements use format 3 and pin the before-state snapshot, exact retired IDs, and prior-record hashes. Desired resources retain normal artifact, graph, signer, and spend checks. Existing format 1 and 2 plans never acquire retirement actions. A valid empty root can retire all remaining records; a missing entry point or invalid project remains an error.

Retirement-only plans need no signing keys or spend ceiling. Save one with `etherplan plan --out plan.json`, then use `etherplan apply --plan plan.json`. They still use normal chain checks and writer coordination. `verify` reports pending retirements without applying them. An explicit `destroy` command is not included in this feature.

[Next: Apply a plan](apply.md) · [Project files](../project/index.md)
