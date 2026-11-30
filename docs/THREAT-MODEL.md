# Setlora threat model

Scope: the browser application, the deployed V1 contract (`SetloraBatch`), the undeployed V2 contract (`SetloraBatchV2`) and signed invoices, on Portaldot V3 Testnet. The table directly below describes V1 and the shared application; V2 and signed invoices have their own sections. Testnet deployment and a three-recipient settlement have recorded evidence in the [settlement specification](SETTLEMENT-SPEC.md). No independent security audit or mainnet support is claimed.

The assets at risk are payer funds and allowances, payment intent, recipient correctness, invoice replay state and receipt integrity. Trust boundaries include the browser/frontend, injected wallet, EVM RPC, native RPC, token adapter and chain runtime. Local browser storage is not trusted proof of payment.

## Actual controls and remaining risks

| Threat | Implemented control | Remaining risk / user action |
| --- | --- | --- |
| Duplicate invoice attacks | Nonzero IDs, a 10-invoice cap and payer-scoped bitmap; all IDs checked and marked before token calls. Repeated IDs within or across batches revert. | A different ID, payer or contract can pay the same real obligation. Signed invoices authenticate the payout wallet, not the business behind it, and are optional. There is no organizational approval workflow. Verify invoice identity before signing. |
| Reentrancy | `entered` guard blocks nested `settle`; all invoice flags are marked before external calls. One local callback test exercises rejection. | This is bounded evidence, not an audit. Adapter/runtime behavior and other adversarial call patterns need further review. |
| Partial settlement | False-returning or reverting `transferFrom` causes EVM rollback of the batch, including new flags, earlier transfers and logs. | Assumes full token transfers and correct runtime rollback. A prior approval and transaction fees are outside settlement rollback. |
| Incorrect recipients or amounts | Input validation, review table, recipient simulations, full-batch estimation, explicit wallet signature and post-settlement event matching. | A valid address can belong to the wrong person. Simulations do not establish ownership or guarantee later success. The contract rejects zero addresses, not mistaken nonzero ones. No built-in reversal exists. |
| Wallet compromise | Payer signs through their own wallet; active account/network are rechecked before financial requests. Approval and settlement are separate requests. | Stolen keys or a compromised wallet can authorize valid harmful transactions. Replay prevention cannot protect a compromised payer. Protect signing credentials and review allowances. |
| Malicious frontend | Wallet confirmation is required; the honest frontend checks contract presence, token identity, decimals and payment evidence. | A compromised frontend can change transaction intent or falsify its display. Frontend checks cannot protect against that frontend itself being malicious. Check spender, destination and amounts through trusted wallet/chain views. |
| RPC outage or dishonest data | Failed checks block progression; unavailable receipts/flags leave verification unknown. Workspace verification can consult configured RPC and the connected wallet provider. Native checker reports unavailable reads. | Providers may be unavailable, stale or correlated. Current reads are not independent consensus verification. A timeout is not evidence of failure or an absent native account. |
| Unknown transaction and unsafe retry | Unresolved/mismatched settlement state blocks another settlement in the workspace. Recovery accepts transaction hashes and checks payer, contract, network and calldata; receipt verification checks events, total, canonical-block evidence, block finality and flags. No automatic resend. | Missing hash/calldata/receipt or lost browser state can prevent recovery. Check wallet activity and chain evidence before any retry. A settled bit alone does not prove which recipient or amount was paid. |
| Unsupported token behavior | Immutable token; frontend checks token identity and six decimals. Typed `transferFrom` requires bool-compatible return data and rejects `false`. | The contract assumes `true` means full delivery and correct rollback. It does not measure balance deltas. Fee-on-transfer, rebasing, missing/malformed returns and a dishonest token are not supported. Recorded pUSD success does not establish all adapter edge cases. |
| Public transaction privacy | No free-text invoice descriptions are stored by the contract. | Payer, recipients, invoice numbers, amounts, calldata and events are public and correlatable. Avoid publishing sensitive invoice details; JSON receipts can expose payment relationships. |
| Browser-local history loss or tampering | Draft/history keys are scoped to account/network (history also to contract); saved receipt evidence can be rechecked on-chain. | Storage can be edited, cleared or lost and does not automatically synchronize across devices. Clearing state can remove local retry safeguards. Preserve transaction hashes and reverify exports; a saved entry is not independent evidence. |
| Gas/storage exhaustion | Maximum 10 rows and compact invoice bitmap bound work per call. Full-batch estimation occurs before settlement. | New bitmap words still consume storage. Gas, deposits, fees and inclusion conditions can change; estimation is not a cost guarantee. |

## V2 contract (not deployed)

| Threat | Control | Remaining risk |
| --- | --- | --- |
| Settlement with a worthless token | Events carry the token; the app, recovery and verifier accept only the configured address, on both invoice and batch events. | The contract accepts any token. A third-party verifier that ignores the token field can be fooled. |
| Replay across assets | Flags are keyed by payer, series and number, independent of token. | V1 and V2 do not share flags. |
| ID spelling tricks | The app uppercases IDs and drops leading zeros; non-canonical on-chain IDs are refused when displayed. | The contract compares raw bytes, so another client can settle `acme-7` and `ACME-7` separately. Only that payer is affected. |
| Reentrancy through native payments | A guard, plus all flags written before any external call. Tested with a re-entering recipient. | Covers `settle` only; V2 has no other state-changing function. |
| A recipient that rejects POT | The whole batch reverts. | One recipient can block a native batch until removed. Recipient simulation normally reveals this first. |
| Native rounding | Amounts finer than the 14-decimal ledger are refused. | Assumes the runtime keeps its 10,000:1 ratio. Recheck on the target network. |
| Stuck or trapped value | Exact `msg.value` required; plain transfers rejected; no balance is kept. | Value forced in by other means cannot be recovered. There is no withdrawal function, by design. |
| Privileged misuse | No owner, pause, upgrade or fee. | A defect cannot be paused or patched. Replacement means a new contract and separate replay state. |

## Signed invoices

| Threat | Control | Remaining risk |
| --- | --- | --- |
| Altered amount, recipient, ID or token | EIP-712 signature over every field, verified before display and again when read from storage. | A compromised frontend can display anything. |
| Reuse on another network or contract | Chain ID and contract address are in the signing domain. | Links stop working when either changes. |
| Impersonation | The name is labelled as not verified; the payer must confirm they checked the address. | **Anyone can sign as any business.** A payer who ticks the box without checking is not protected. |
| Editing a signed row | A changed amount, recipient or ID blocks review while the signed invoice is unpaid. | Changing two fields at once looks like a different bill. Other browsers and cleared storage have no signed copy. |
| Billing twice under different IDs | None beyond the ID. | Supplier fraud or error must be caught by the payer. |
| Revocation | None. | A signed invoice stays valid. The due date is informational. |
| Disguised text | Control, zero-width and bidirectional characters are refused; text is never rendered as HTML. | Look-alike letters from other alphabets are allowed in names. |
| Disclosure | Contents stay in the URL fragment and the page sends no referrer. | Anyone holding the link, and the payer's browser history, can read it. |

## Network and launch limits

- **Finality.** Neither success nor failure is reported until the block is finalized, so a replaced block cannot unlock a retry.
- **Launch limit.** `VITE_MAX_BATCH_TOTAL` is required for live builds and malformed values stop payments. It is an application guard: calling the contract directly bypasses it.
- **Network trust.** When checked on November 30, 2026, Portaldot V3 Live had two validators and a sudo key. Its operators could halt or change the chain, and Setlora cannot protect against that.
- **RPC trust.** Verification relies on the configured RPC's answers about finality, receipts and state. It is not a light client.

## Unknown transaction recovery

1. Preserve any known transaction hash and the intended payer, contract, invoice IDs, recipients and amounts. Do not interpret a timeout as a failed transaction.
2. Check wallet activity for a broadcast hash. Use the payment workspace's payer-scoped recovery, or the public wallet-free verifier for a recorded hash.
3. Require a successful matching receipt, invoice events, batch total and settled flags before declaring payment confirmed. Investigate mismatches; do not treat a flag alone as full receipt evidence.
4. If evidence remains unavailable, keep the result unknown. Do not blindly resend, including from a different browser or with new invoice IDs.

Approval uncertainty should also be investigated through wallet activity and allowance reads. Approval alone is not settlement, and a settlement failure does not automatically revoke a pre-existing allowance.

## Additional work required before mainnet

- Independent security review of contract, frontend, wallet flows, dependencies and chain/token adapter assumptions; resolve findings before production consideration.
- Extend the fuzz tests to stateful invariants across sequences of calls. V2 has 15 tests, 5 of them fuzzed; V1 has nine named tests. Neither is exhaustive.
- Expand adversarial token tests: malformed/missing returns, token reverts, dishonest success, callbacks and rollback behavior on the actual runtime.
- Broaden browser-wallet tests for rejection, account/network changes, replacement/dropped transactions, missing hashes, reload/storage loss and compromised or unavailable providers.
- Validate finality handling against real reorganizations, provider disagreement, event/calldata inconsistencies, runtime storage deposits and actual costs under realistic failure conditions.
- Review frontend delivery integrity, dependency supply chain, allowance exposure, privacy, recovery guidance and incident response. Define and verify any proposed mainnet configuration separately.

Native SS58 payouts, sponsored onboarding and cross-chain settlement are not implemented. The native checker is read-only; its responses are not payout authorization or proof that an EVM transfer will succeed. These future features would need their own threat analysis.
