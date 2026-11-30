# JSON spec shape

Part of [Project files](index.md).

`etherplan compile` turns an HCL project into a canonical Schema 2 JSON spec. A JSON spec has a positive numeric `chainId`, a `schema` of `1` or `2`, and a `contracts` array, which may be empty when the desired root has no contracts. It may also contain `values`, `externals`, `calls`, a CREATE2 `factory`, a dependency mode, execution assumptions, and versioned `modules` metadata. The module metadata records instance paths, public input/output bindings, readiness, and qualified resource maps. The planner uses the same resource graph and state as an ordinary project.

A contract names a compiled JSON artifact and has either an existing `address` or a CREATE2 `salt`. A deployable contract has constructor `args`. A call declares its target, method, arguments, allowed `before` getter value, and desired getter value in `check`. Derived salts record their `mixer` and optional `label` alongside the hash.

A call can declare `before.revert` instead of `before.equals`, or `check.revert` instead of `check.equals`. Each revert is `{ "error": "Missing", "args": [1] }` and uses a custom error from the call ABI. A call with several checks keeps its first `check` and `before` and adds `additionalChecks`, an array of `{ "check": { ... }, "before": { ... } }` entries. HCL check names select a stable order. This keeps the existing single-check shape and saved-plan identities. Every additional check participates in reference resolution, validation, planning, verification, recovery, and state identity. See [call checks](resources.md#calls-and-checks) for the complete-snapshot rules and limits.

The [neutral state fixture](../../test/fixtures/state-fixture.json) and [parallel fixture](../../test/fixtures/parallel-lab.json) show complete JSON inputs. They are test fixtures, not deployment recommendations. Keep signer secrets outside the spec.

For the meaning of `dependencyMode`, `requiresLive`, `after`, and `executionAssumptions`, follow [Dependencies and execution order](../dependencies/index.md).

[HCL projects](hcl.md) · [Resource types](resources.md) · [Validate and plan](../deploy/validate-and-plan.md)
