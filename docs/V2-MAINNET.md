# Setlora V2 and Portaldot V3 Live

**Status: not deployed on any network and not independently audited.** `SetloraBatch` (V1) remains
the live testnet contract. Figures below were measured by simulation on testnet, 30 November 2026.

## What V2 changes

| | V1 | V2 |
| --- | --- | --- |
| Invoices per batch | 10 | 50 |
| Invoice ID | number | `ACME-2026-001` (series + number) |
| Assets | one fixed token | native POT or any ERC-20, chosen per batch |
| Confirmation | block included | block finalized |
| Replay scope | payer, per token contract | payer, across all assets |

- **Why a bitmap instead of an invoice hash.** Each new storage slot costs about 3.9 tPOT on testnet.
  One slot per invoice would add about 195 tPOT to a 50-invoice batch. V2 packs 256 consecutive
  numbers of one payer and series into one slot.
- **ID canonicalization.** The app ignores letter case and leading zeros, so `acme-007` and `ACME-7`
  are one invoice. The contract compares raw bytes and does not enforce this for other clients.
- **Supplier clashes.** IDs are the payer's. Prefix them per supplier (`ACME-1001`, `ZEN-1001`).
- **Trusted tokens.** V2 accepts any token, so an event alone proves nothing. The app and verifier
  accept only the configured token; other verifiers must do the same.
- **POT precision.** The ledger has 14 decimals and the EVM 18; finer amounts are refused.

## Evidence

- 24 Foundry tests, including 5 fuzz tests at 1,000 runs each, and browser tests of V2 on a local chain in CI.
- Twelve protections were removed one at a time to check the tests. Eleven removals were caught; the twelfth exposed a gap in the verifier's token test, which now covers it.
- Real testnet runtime via `eth_call`: 50 pUSD payments using genuine existing allowances, and 50
  native payments, succeeded. 51 and sub-precision amounts reverted. 50 native payments used about
  2% of the transaction compute limit.
- `foundry.toml` rebuilds the deployed V1 runtime code, apart from its token address and metadata hash.

## Known limits

- V1 and V2 do not share replay state: an invoice paid through V1 can be paid again through V2.
- The same bill under a different ID can still be paid twice. Signed invoices make this harder by blocking a changed ID on a signed row, but they are optional and enforced by the app, not the contract.
- One native recipient that rejects POT reverts the whole batch (by design: all or nothing).
- V2 compatibility with the official mainnet asset is unproven until that asset exists.

## Deploying

V2 deployment was estimated at about 165 tPOT; the real charge may be lower, but the account must
hold the estimate. Use an encrypted keystore, never a key on the command line:

```sh
cd contracts && forge test
cast wallet import setlora-deployer --interactive
forge create src/SetloraBatchV2.sol:SetloraBatchV2 --rpc-url "$RPC_URL" --account setlora-deployer --broadcast
cast call <address> "VERSION()(uint256)" --rpc-url "$RPC_URL"
```

Order: testnet deployment, real 10- and 50-invoice payments, independent review, then Live
(EVM chain ID `780780777`) with small amounts. `VITE_SETLORA_NETWORK=live npm run build` refuses to
build while settings are missing (including the `VITE_MAX_BATCH_TOTAL` launch limit) or pages still carry testnet wording.

## Open before Live

Public EVM RPC, official payment asset, POT for deployment, confirmation that V3 Live is the intended
mainnet, independent review, and mainnet copy for the pages the build gate lists.
