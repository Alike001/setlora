# Contributing to Setlora

Bug reports, tests, documentation and integrations from Portaldot builders are welcome.

1. Open an issue describing the problem or proposal before a large change.
2. Branch from `main`, keep the change focused, and add a test that fails without it.
3. Run `npm ci && npm test && npm run build` in `web/` and `forge test` in `contracts/`.
4. Open a pull request explaining what changed and how you checked it.

Payment rules that must not be weakened: an unknown result never unlocks a retry, only finalized
blocks confirm, only trusted tokens verify, and nothing is signed without an explicit wallet prompt.

Report vulnerabilities through GitHub's private security advisory form, not a public issue.
Never post private keys, seed phrases or personal payment records.
