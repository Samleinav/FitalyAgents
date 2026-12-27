# Approval Channels

Roles define **who** can approve. Channels define **how** the approval request
reaches a human or external system.

In FitalyAgents, approval channels are configured per tool and coordinated by
`ApprovalOrchestrator`.

---

## Core Flow

When a `restricted` tool needs escalation:

```text
restricted tool detected
  -> SafetyGuard checks speaker role and limits
    -> allowed: execute directly
    -> invalid_input: denied, nobody is asked
    -> needs_approval: InteractionAgent remembers the request
      -> ApprovalOrchestrator routes through one or more channels
      -> result published as APPROVAL_RESOLVED / ORDER_APPROVED / ORDER_APPROVAL_TIMEOUT
      -> approved: InteractionAgent runs the tool once
```

The same tool can use:

- `parallel` for fastest response
- `sequential` for preferred-channel fallback
- `quorum` for N-of-M approvals on high-risk actions

---

## Channel Interface

```ts
type ApprovalChannelType = 'voice' | 'webhook' | 'external_tool'

type ApprovalStrategy = 'parallel' | 'sequential' | 'quorum'

interface QuorumConfig {
  required: number
  eligible_roles: HumanRole[]
  reject_on_any_no?: boolean
}

interface ApprovalRequest {
  id: string
  draft_id: string
  action: string
  amount?: number
  session_id: string
  required_role: HumanRole
  context: Record<string, unknown>
  timeout_ms: number
  quorum?: QuorumConfig
  params?: Record<string, unknown> // everything the action will run with
  requester_id?: string // can never approve it
}

interface ApprovalResponse {
  approved: boolean
  approver_id: string
  approvers?: string[]
  channel_used: string
  reason?: string
  timestamp: number
}

interface IApprovalChannel {
  id: string
  type: ApprovalChannelType
  notify(request: ApprovalRequest, approver: HumanProfile): Promise<void>
  waitForResponse(
    request: ApprovalRequest,
    timeoutMs: number,
    // Call it with each answer. When it resolves to false, discard the answer and keep waiting.
    accept?: (response: ApprovalResponse) => Promise<boolean>,
  ): Promise<ApprovalResponse | null>
  cancel(requestId: string): void
}
```

---

## Who May Answer

An answer, for or against, only counts when all of this is true:

- the person is registered
- they may approve that action and that amount
- they are not the one who asked for it
- they belong to the same store, when the request has one

Anything else is published as `bus:APPROVAL_RESPONSE_REJECTED` and the request keeps waiting.

Register people with a directory. Core uses the role and limits found there, never the ones that
arrive with an answer:

```ts
const approverDirectory = new InMemoryApproverDirectory(employees) // or your own, over a database

const orchestrator = new ApprovalOrchestrator({ bus, channelRegistry, approverDirectory })
const agent = new InteractionAgent({
  ...deps,
  approvalOrchestrator: orchestrator,
  approverDirectory,
})
```

With a directory, `InteractionAgent` also takes the role and limits of whoever is speaking from
it, and treats anybody else as a customer.

Without a directory, only people in the presence list are known. Without either, only the
`approver` handed to `orchestrate()`, and `InteractionAgent` denies restricted tools because there
is nobody to ask.

In a quorum the rule says which roles take part, so individual limits do not apply: agreeing
between several people is what covers the amount.

**A channel must prove who is answering.** Take `approver_id` from a signed-in session, a verified
phone number or a voice print. Core checks what that person may do, not that it is really them.

---

## After The Approval

`InteractionAgent` runs the tool once, with a copy of the data taken when it was requested, and
returns `{ type: 'pending_approval', status, result?, error? }`:

| `status`   | Meaning                                                   |
| ---------- | --------------------------------------------------------- |
| `executed` | Approved, and the tool ran                                |
| `failed`   | Approved, but the tool threw. It is not retried by itself |
| `rejected` | Somebody who may approve said no                          |
| `timeout`  | Nobody who may approve answered in time                   |

Do not run the action again on `bus:ORDER_APPROVED`: for requests made through
`InteractionAgent` it already ran. The tool also receives a `request_key` to avoid repeating the
action in your own system.

### Surviving a restart

By default requests live in memory. Pass an `approvalStore` over your database and call
`resumePendingApprovals()` once at startup:

```ts
const agent = new InteractionAgent({ ...deps, approvalStore })
await agent.resumePendingApprovals()
```

- pending requests are asked again and keep their original deadline
- expired requests are closed with `bus:ORDER_APPROVAL_TIMEOUT`
- approved actions that had not started run now, if their time has not passed
- an action that was cut off half way, or approved but too old, is never run; it is published as
  `bus:APPROVAL_NEEDS_REVIEW` so a person can check it

A quorum starts again from zero after a restart. `apps/store-runtime` has a SQLite store to copy.

Without `InteractionAgent`, use [`ActionGateway`](GOVERNANCE.md#one-door-actiongateway): it gives
you a list of pending approvals and a direct call to answer them.

---

## Built-In Channels

### `VoiceApprovalChannel`

Best for in-store staff who are physically present.

What it does:

- publishes `bus:APPROVAL_VOICE_REQUEST`
- waits for `bus:SPEECH_FINAL`
- checks the expected approver identity when the request is targeted
- resolves from a plain yes or no, in Spanish or English, matching whole words
- asks again when the person it asked gives a mixed answer, such as "no, but..."

Typical config:

```ts
{ type: 'voice', timeout_ms: 15_000 }
```

Use it when:

- the approver is on the floor
- the fastest path is spoken approval
- hands-free approval matters

### `WebhookApprovalChannel`

Best for mobile apps, remote managers, tablets, browser dashboards, or custom
bridges.

What it does:

- publishes `bus:APPROVAL_WEBHOOK_REQUEST`
- includes `approver_id` when the request targets a specific person
- includes `params`, so the approver sees everything the action will do
- waits for `bus:APPROVAL_WEBHOOK_RESPONSE`

Typical config:

```ts
{ type: 'webhook', timeout_ms: 90_000 }
```

Use it when:

- the approver is remote
- you already have a browser, mobile, or POS UI
- you want HTTP or MCP adapters around the event bus

### `ExternalToolChannel`

Best for organizations that already have their own authorization backend.

What it does:

- sends an outbound HTTP request to your external approval system
- waits for `bus:APPROVAL_EXTERNAL_RESPONSE`

Typical config:

```ts
{
  type: 'external_tool',
  timeout_ms: 60_000,
  config: {
    url: 'https://example.com/api/approvals',
    method: 'POST',
    auth: 'Bearer secret-token',
  },
}
```

Use it when:

- approvals already live in a separate backend
- you need enterprise policy enforcement outside the agent runtime
- you want FitalyAgents to plug into an existing operational workflow

---

## Coordination Strategies

### `parallel`

All configured channels launch immediately. First response wins.

```text
voice notifies
webhook notifies
employee answers voice first
-> webhook is cancelled
-> APPROVAL_RESOLVED
```

Use it when speed matters most.

### `sequential`

Channels run in order. If one times out, the next starts.

```text
voice waits 15s -> timeout
webhook starts -> approved
```

Use it when one channel is preferred and another is a fallback.

### `quorum`

Multiple eligible humans are contacted, and the request only succeeds after the
configured number of distinct approvers say yes.

```ts
const request: ApprovalRequest = {
  id: 'approval_001',
  draft_id: 'draft_001',
  action: 'inventory_writeoff',
  amount: 50_000,
  session_id: 'session-1',
  required_role: 'manager',
  context: { store_id: 'store_001' },
  timeout_ms: 120_000,
  quorum: {
    required: 2,
    eligible_roles: ['manager', 'owner'],
    reject_on_any_no: true,
  },
}
```

Behavior:

- approvers receive distinct targeted requests
- `APPROVAL_RESOLVED` keeps `approver_id` for compatibility and adds
  `approvers`
- by default, any explicit rejection ends the quorum immediately
- if quorum is not reached in time, timeout events can include
  `partial_approvals`

Use it when shared accountability matters:

- large refunds
- high-value inventory write-offs
- pricing overrides above policy thresholds
- destructive operational changes

---

## Presence-Aware Routing

If you use `InMemoryPresenceManager`, approvals become availability-aware.

Single approver flow:

- the orchestrator looks for an available human with the required role or
  higher
- if none are available, it publishes `ORDER_QUEUED_NO_APPROVER`
- the request resumes when presence changes make an approver available, and expires after
  `timeout_ms`

Quorum flow:

- the orchestrator looks for enough distinct eligible humans
- if fewer than `quorum.required` are available, the request stays queued
- once enough approvers are present, quorum notification begins

Relevant events:

```text
bus:HUMAN_PRESENCE_CHANGED
bus:ORDER_QUEUED_NO_APPROVER
bus:APPROVAL_RESOLVED
bus:ORDER_APPROVED
bus:ORDER_APPROVAL_TIMEOUT
```

---

## Tool Configuration Examples

### Fast retail approval

```ts
{
  name: 'refund_create',
  safety: 'restricted',
  required_role: 'manager',
  approval_channels: [
    { type: 'voice', timeout_ms: 15_000 },
    { type: 'webhook', timeout_ms: 90_000 },
  ],
  approval_strategy: 'parallel',
}
```

### Preferred voice with remote fallback

```ts
{
  name: 'price_override',
  safety: 'restricted',
  required_role: 'supervisor',
  approval_channels: [
    { type: 'voice', timeout_ms: 15_000 },
    { type: 'webhook', timeout_ms: 90_000 },
  ],
  approval_strategy: 'sequential',
}
```

### Shared approval for a high-risk action

```ts
{
  name: 'inventory_writeoff',
  safety: 'restricted',
  required_role: 'manager',
  approval_channels: [{ type: 'webhook', timeout_ms: 60_000 }],
  approval_strategy: 'quorum',
  quorum: {
    required: 2,
    eligible_roles: ['manager', 'owner'],
    reject_on_any_no: true,
  },
}
```

---

## Runnable Examples

- [Governance Safety Example](../examples/governance-safety/README.md) —
  what an agent cannot do, who may approve, and what survives a restart
- [Governance Webhook Example](../examples/governance-webhook/README.md) —
  single-approver approval through a browser or external app bridge
- [Governance Quorum Example](../examples/governance-quorum/README.md) —
  presence-aware 2-of-N approvals for high-risk actions

For the full governance model, see [Governance Guide](GOVERNANCE.md).
