# Import an existing contract

Part of [Verify contracts](index.md).

Declare the contract in `main.ethp` with its compiled artifact and existing `address`. Add getter checks for constructor-initialized or mutable values that must hold. Set `ETH_RPC_URL` to the intended chain. Validate the project, review the address, bytecode, artifact, and checks, then record the verified contract in local state:

```sh
etherplan validate
etherplan import --id contract:registry
etherplan verify
```

`import` sends no transaction. For a direct CREATE deployment with a private immutable, provide `--creation-tx 0x…` when creation transaction evidence is needed to prove its value. An imported contract carries import provenance; see [creation proof](creation-proof.md) for the distinction.

After rebuilding an artifact, use [`--rebaseline`](artifact-changes.md) deliberately. If an Etherplan CREATE2 transaction succeeded but replay verification stopped, follow the separate [review and import recovery path](../recovery/review-and-import.md). For an initialized AWS scope, use `etherplan import --backend backend.json --id contract:registry`; `--creation-tx` and `--rebaseline` work with either storage mode.

Backend import merges only the verified contract, preserves unrelated state and journal history, and writes under deployment/signer leases with a conditional state update. Unresolved transactions must first resume with `apply`. It needs no signing keys, plan bucket, or journal decryption; backend initialization still applies. Backend configuration takes precedence over local path defaults. Create a fresh plan afterward.

[Previous: Verify live contracts](existing-contracts.md) · [Next: Creation proof](creation-proof.md)
