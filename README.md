# Setlora

[![CI](https://github.com/Alike001/setlora/actions/workflows/ci.yml/badge.svg)](https://github.com/Alike001/setlora/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

**Pay many invoices in one transaction on Portaldot, and let anyone verify that they were paid.**

Setlora is for teams that pay freelancers, suppliers and contributors on-chain. Suppliers send signed invoices, the payer settles a batch in one all-or-nothing transaction, and the contract refuses to settle the same invoice ID twice for that payer. The result is a receipt anyone can check without a wallet.

> **Testnet software. Not independently audited. Do not use real funds.**

**[Open the app](https://setlora.pages.dev/app)** · [Create an invoice](https://setlora.pages.dev/invoice) · [Verify a payment](https://setlora.pages.dev/proof) · [Documentation](https://setlora.pages.dev/docs/) · [Demo video (hackathon version)](https://youtu.be/w2XcGtL8P_s)

## Why Setlora

| Paying by hand | With Setlora |
| --- | --- |
| One wallet transfer per person | One transaction for the whole batch |
| Some transfers succeed, others fail | All payments settle, or none do |
| Addresses copied from chat messages | Amounts and addresses signed by the payout wallet |
| The same invoice ID paid twice by mistake | Blocked by the contract, not just the interface |
| Screenshots as proof of payment | Receipt checked against on-chain evidence |

## How it works

```mermaid
flowchart LR
    S["Supplier signs invoice"] -->|payment link| P["Payer reviews batch"]
    P -->|wallet signature| C["Setlora contract"]
    C -->|all or nothing| R["Recipients paid"]
    C -->|events and flags| V["Anyone verifies"]
```

1. **Invoice.** The supplier signs an EIP-712 invoice with the wallet they want to be paid into. It is free and moves no funds. Invoices can also be typed in or imported from CSV.
2. **Review.** Setlora checks IDs, balances, earlier settlements and whether each recipient can receive the asset.
3. **Pay.** The payer approves the exact total if needed, then signs one settlement. Setlora never holds the funds or the keys.
4. **Verify.** A payment counts as confirmed only when its block is finalized and the receipt, invoice events, total and settlement flags all match.

## Status

| | Where it stands |
| --- | --- |
| **Web app** | Live on Portaldot V3 Testnet, using the V1 contract |
| **V1 contract** | Deployed on testnet: 10 invoices per batch, pUSD |
| **Signed invoices** | Live on testnet |
| **V2 contract** | In this repository and tested, **not deployed**: 50 invoices per batch, IDs like `ACME-2026-001`, native POT or ERC-20 |
| **Mainnet** | Planned, **not live** |
| **Security audit** | Not done |

Mainnet depends on a public EVM RPC for the target network, a confirmed payment asset, V2 testnet payments and an independent review. See [V2 and the mainnet plan](docs/V2-MAINNET.md).

## Check a real payment

No wallet needed. Open the [recorded settlement in the verifier](https://setlora.pages.dev/proof?tx=0x0ea4730fc73f3842a80f3015ee682ffa2bc0c5312fccf272d9899ee3ec1e3c16): one transaction that paid three invoices (`1001`, `1002`, `1003`) for a total of **0.45 pUSD**.

| | |
| --- | --- |
| Network | Portaldot V3 Testnet, EVM chain ID `420420777` |
| RPC | `https://test-evm-rpc-v3.portaldot.dev` |
| V1 contract | `0x2d17199920251f7eec8a555043c8387194ff5d1b` |
| pUSD (6 decimals) | `0x00001E6100000000000000000000000000010000` |
| Payer | `0x9Ceaa6aBFb2bC1aC202f96496Cdc683d86Bc458a` |
| Settlement | `0x0ea4730fc73f3842a80f3015ee682ffa2bc0c5312fccf272d9899ee3ec1e3c16` |

To pay with your own wallet you need testnet gas and test pUSD. Follow the [getting started guide](https://setlora.pages.dev/docs/getting-started/).

## What has been tested

| Check | Result | What it covers |
| --- | --- | --- |
| Contract tests | 24 passing | V1 and V2, including 5 fuzz tests at 1,000 runs each |
| App unit tests | 143 passing | Validation, finality, signatures, recovery, network settings |
| V2 in Chrome | Passed | 50 ERC-20 and 50 native payments on a local chain, with a simulated wallet |
| Signed invoices in Chrome | Passed | Creation to confirmed payment, tampered links and edited rows, on a local chain |
| V2 on the Portaldot testnet runtime | Simulated | 50 pUSD and 50 native payments through `eth_call`; nothing was broadcast |
| V1 on testnet | Real | The settlement above |

CI runs the contract, unit and browser tests and builds the site on every pull request. The tables record results from November 30, 2026. Signed invoices and V2 have not been tested with every wallet, and none of this replaces an audit.

## Known limits

- **A signature is not an identity.** It proves the payout wallet approved the terms, not who owns that wallet. Confirm addresses with the supplier.
- **Duplicates are matched by invoice ID**, per payer and per contract. The same bill under another ID, from another wallet, or through both V1 and V2, can be paid again.
- **Payments are public and cannot be reversed.** Addresses, IDs and amounts are on-chain.
- **Drafts, history and signed copies stay in your browser.** Keep transaction hashes and invoice links.
- **An RPC timeout is not a failed payment.** Verify before paying again.
- EVM recipients only. Native SS58 payouts and smart-contract wallet invoices are not supported. Tokens that charge transfer fees are not supported.

Full analysis: [threat model](docs/THREAT-MODEL.md) and [V2 limits](docs/V2-MAINNET.md#known-limits).

## Run it locally

Requires Node.js 22 or 24, npm and [Foundry](https://book.getfoundry.sh/). No private key is needed.

```sh
git clone https://github.com/Alike001/setlora.git
cd setlora/web
npm ci
cp .env.example .env.local
npm run dev
```

Then open the address Vite prints, followed by `/app.html`. Other commands, each from the repository root:

```sh
(cd web && npm test)              # app unit tests
(cd web && npm run build:site)    # app and documentation
(cd contracts && forge test)      # contract tests
(cd web && npm run test:e2e)      # browser tests on a local chain (needs Foundry and Chrome)
```

`.env.local` holds public settings only. Never put a private key in it.

## Project layout

| Path | Contents |
| --- | --- |
| `contracts/` | `SetloraBatch` (V1), `SetloraBatchV2` and their Foundry tests |
| `web/` | Payment workspace, signed invoices, verifier and account checker |
| `web/src/protocol.js` | How each contract version encodes and decodes a batch |
| `web/src/signed-invoice.js` | Invoice signing and verification |
| `docs-site/` | User documentation |
| `docs/` | Specifications, threat model and historical milestone reports |

## Contributing

Issues and pull requests from Portaldot builders are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), which lists the payment rules that must not be weakened.

Setlora began at **Portaldot Hacker House 2026** in the Ecosystem DApps track. Released under the [MIT License](LICENSE).
