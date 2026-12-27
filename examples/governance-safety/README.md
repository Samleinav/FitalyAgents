# Governance Safety Example

Shows what an agent cannot do and what happens with what gets approved: unusable amounts, tools
without a rule, people without permission, unclear answers, simultaneous requests and a restart.

No LLM, no API keys, no servers.

```bash
pnpm install
pnpm --filter fitalyagents build
pnpm --filter governance-safety-example run run
```

Every line prints `OK` or `MAL`, and the command fails if a case does not come out as expected.

The rules behind it are in [Approval Channels](../../docs/APPROVAL-CHANNELS.md#who-may-answer).
