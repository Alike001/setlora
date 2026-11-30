# Setlora status

Last updated November 30, 2026. Setlora is experimental Portaldot V3 testnet software. It has not been independently audited and must not be used with real funds.

| Area | State |
| --- | --- |
| Web app | Live on testnet, using V1 |
| V1 contract `0x2d17199920251f7eec8a555043c8387194ff5d1b` | Deployed on testnet (block 255194) |
| Recorded V1 settlement | 3 invoices, 0.45 pUSD, transaction `0x0ea4730fc73f3842a80f3015ee682ffa2bc0c5312fccf272d9899ee3ec1e3c16` |
| Finality checks | Live |
| Signed invoices | Live on testnet |
| V2 contract | Tested locally and simulated on the testnet runtime; not deployed |
| Mainnet | Not live |

## Automated checks

CI runs contract tests, app unit tests, the site build, and browser tests: full payment and invoice flows against a local chain, plus the wallet and safety acceptance suites. Wallets in these tests are simulated. They do not replace tests with real wallets or an audit.

## Before mainnet

1. Target network, public EVM RPC and payment asset confirmed by Portaldot.
2. V2 deployed on testnet, with real 10- and 50-invoice payments.
3. Real-wallet testing of signed invoices and V2.
4. Independent review of the contract, app and [threat model](THREAT-MODEL.md), with findings resolved.
5. Live versions of pages, documentation and the account checker.
6. A small `VITE_MAX_BATCH_TOTAL` for launch.

See [V2 and the mainnet plan](V2-MAINNET.md) and the [settlement specification](SETTLEMENT-SPEC.md) (V1). Milestone and acceptance reports in this folder are historical snapshots.
