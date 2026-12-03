# packages/collector-sdk

- Contracts live in `src/contracts/`; auth contracts in `src/auth/`.
- Host capabilities must validate all guest arguments and never expose Node objects or plaintext secrets.
- Guest factories are trusted platform code; dynamic code can only call registered capability names.
- Changing a contract requires synchronized declarations, runtime schemas, tests and Skills/docs.
- Run `npm run check` and `npm test` from repository root.
