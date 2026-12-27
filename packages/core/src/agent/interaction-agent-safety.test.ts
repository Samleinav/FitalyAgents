import { describe, expect, it, vi } from 'vitest'
import { InteractionAgent } from './interaction-agent.js'
import type {
  InteractionAgentDeps,
  InteractionToolDef,
  IToolExecutor,
} from './interaction-agent.js'
import { InMemoryBus } from '../bus/in-memory-bus.js'
import { InMemoryContextStore } from '../context/in-memory-context-store.js'
import { InMemoryDraftStore } from '../safety/draft-store.js'
import { InMemoryPresenceManager } from '../presence/in-memory-presence-manager.js'
import { SafetyGuard, defaultLimits } from '../safety/safety-guard.js'
import type { ToolSafetyConfig } from '../safety/safety-guard.js'
import { ApprovalOrchestrator } from '../safety/approval-orchestrator.js'
import { InMemoryApprovalStore } from '../safety/approval-store.js'
import { InMemoryApproverDirectory } from '../safety/approver-directory.js'
import { VoiceApprovalChannel } from '../safety/channels/voice-channel.js'
import { WebhookApprovalChannel } from '../safety/channels/webhook-channel.js'
import type { ApprovalLimits, HumanProfile, HumanRole } from '../safety/channels/types.js'

// ── Helpers ──────────────────────────────────────────────────────────────────

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function person(id: string, role: HumanRole, approval_limits?: ApprovalLimits): HumanProfile {
  return { id, name: id, role, approval_limits: approval_limits ?? defaultLimits[role] }
}

const PEOPLE = [
  person('gerente', 'manager'),
  person('gerente_2', 'manager'),
  person('cajero', 'cashier'),
  person('cliente_registrado', 'customer'),
]

const RESTRICTED: Record<string, ToolSafetyConfig> = {
  refund_create: { name: 'refund_create', safety: 'restricted', required_role: 'manager' },
  booking_cancel: { name: 'booking_cancel', safety: 'restricted', required_role: 'manager' },
}

interface WebhookAsk {
  request_id: string
  approver_id: string
  action: string
  amount?: number
  params?: Record<string, unknown>
}

function setup(
  options: {
    tools?: InteractionToolDef[]
    channel?: 'webhook' | 'voice'
    channelTimeoutMs?: number
    people?: HumanProfile[]
    store?: InMemoryApprovalStore
    executor?: IToolExecutor
    deps?: Partial<InteractionAgentDeps>
  } = {},
) {
  const bus = new InMemoryBus()
  const channel = options.channel ?? 'webhook'
  const tools = options.tools ?? [
    { tool_id: 'refund_create', safety: 'restricted', required_role: 'manager' },
    { tool_id: 'booking_cancel', safety: 'restricted', required_role: 'manager' },
  ]
  const executor: IToolExecutor = options.executor ?? {
    execute: vi.fn(async (toolId: string) => ({ ok: true, tool: toolId })),
  }
  const approverDirectory = new InMemoryApproverDirectory(options.people ?? PEOPLE)
  const approvalStore = options.store ?? new InMemoryApprovalStore()
  const spoken: string[] = []

  const agent = new InteractionAgent({
    bus,
    llm: { async *stream() {} },
    contextStore: new InMemoryContextStore(),
    toolRegistry: new Map(tools.map((tool) => [tool.tool_id, tool])),
    executor,
    safetyGuard: new SafetyGuard({
      toolConfigs: tools
        .filter((tool) => tool.tool_id in RESTRICTED)
        .map((tool) => ({
          ...RESTRICTED[tool.tool_id]!,
          approval_strategy: 'parallel' as const,
          approval_channels: [{ type: channel, timeout_ms: options.channelTimeoutMs ?? 300 }],
        })),
    }),
    approvalOrchestrator: new ApprovalOrchestrator({
      bus,
      channelRegistry: new Map([
        ['webhook', new WebhookApprovalChannel({ bus })],
        ['voice', new VoiceApprovalChannel({ bus })],
      ]),
      approverDirectory,
    }),
    approvalStore,
    ttsCallback: (text) => spoken.push(text),
    ...options.deps,
  })

  const asked: WebhookAsk[] = []
  bus.subscribe('bus:APPROVAL_WEBHOOK_REQUEST', (event) => asked.push(event as WebhookAsk))

  const answer = (request_id: string, approver_id: string, approved = true) =>
    bus.publish('bus:APPROVAL_WEBHOOK_RESPONSE', { request_id, approver_id, approved })
  const say = (speaker_id: string, text: string) =>
    bus.publish('bus:SPEECH_FINAL', { session_id: 's', speaker_id, text })

  return { agent, bus, executor, approvalStore, asked, answer, say, spoken }
}

// ── Data and tools that must be refused ──────────────────────────────────────

describe('InteractionAgent safety', () => {
  describe('bad data', () => {
    it.each([
      ['text', { amount: '15000' }],
      ['missing', {}],
      ['negative', { amount: -5 }],
      ['not a number', { amount: Number.NaN }],
    ])('denies a refund when the amount is %s', async (_label, input) => {
      const { agent, executor, asked } = setup()

      const result = await agent.handleToolCall('refund_create', input, 's', 'c1', 'customer')

      expect(result).toMatchObject({ type: 'denied', reason: 'invalid_input', field: 'amount' })
      expect(executor.execute).not.toHaveBeenCalled()
      expect(asked).toHaveLength(0)
    })

    it('denies bad data even when the tool has no entry in the guard', async () => {
      const { agent } = setup({ tools: [{ tool_id: 'charge', safety: 'protected' }] })

      const result = await agent.handleToolCall('charge', { amount: '10' }, 's', 'c1')

      expect(result).toMatchObject({ type: 'denied', reason: 'invalid_input', field: 'amount' })
      expect(agent.hasPendingConfirmation('s')).toBe(false)
    })
  })

  it('denies a tool that has no safety rule', async () => {
    const { agent, executor } = setup({
      tools: [{ tool_id: 'delete_bookings' } as InteractionToolDef],
    })

    const result = await agent.handleToolCall('delete_bookings', {}, 's', 'c1', 'owner')

    expect(result).toMatchObject({ type: 'denied', reason: 'no_safety_rule' })
    expect(executor.execute).not.toHaveBeenCalled()
  })

  describe('who is asking', () => {
    const directory = new InMemoryApproverDirectory([
      person('gerente', 'manager', { refund_max: 50 }),
      person('dueno', 'owner'),
    ])

    it('uses the limits assigned to the person, not the ones of their role', async () => {
      const { agent } = setup({ deps: { approverDirectory: directory } })

      const within = await agent.handleToolCall('refund_create', { amount: 50 }, 's', 'gerente')
      expect(within.type).toBe('executed')
      const above = await agent.handleToolCall('refund_create', { amount: 51 }, 's', 'gerente')
      expect(above.type).not.toBe('executed')
    })

    it('recognises the requester even when a voice id stands for their employee id', async () => {
      const manager = person('gerente', 'manager')
      const { agent } = setup({
        tools: [{ tool_id: 'room_upgrade', safety: 'restricted', required_role: 'manager' }],
        people: [manager],
        channel: 'voice',
        deps: {
          approverDirectory: {
            find: (id) => (id === 'voz_1' || id === 'gerente' ? manager : null),
            list: () => [manager],
          },
        },
      })

      const own = await agent.handleToolCall('room_upgrade', { room: 7 }, 's', 'voz_1')

      expect(own).toMatchObject({ type: 'denied', reason: 'no_approver' })
    })

    it('treats somebody unregistered as a customer, whatever role they claim', async () => {
      const { agent, executor } = setup({ deps: { approverDirectory: directory } })

      await agent.handleToolCall('refund_create', { amount: 1 }, 's', 'impostor', 'owner')

      expect(executor.execute).not.toHaveBeenCalled()
    })
  })

  // ── Who may approve ────────────────────────────────────────────────────────

  describe('who may approve', () => {
    it('ignores answers from people without permission and keeps waiting', async () => {
      const { agent, asked, answer, executor, bus } = setup()
      const ignored: Array<{ approver_id: string }> = []
      bus.subscribe('bus:APPROVAL_RESPONSE_REJECTED', (event) =>
        ignored.push(event as { approver_id: string }),
      )

      const pending = agent.handleToolCall('refund_create', { amount: 90 }, 's', 'c1', 'customer')
      await settle()
      const id = asked[0]!.request_id
      await answer(id, 'un_desconocido')
      await answer(id, 'cliente_registrado')
      await answer(id, 'cajero')
      await answer(id, 'un_desconocido', false)
      await settle()
      expect(executor.execute).not.toHaveBeenCalled()

      await answer(id, 'gerente')
      const result = await pending

      expect(result).toMatchObject({ type: 'pending_approval', approved: true })
      expect(ignored.map((event) => event.approver_id)).toEqual([
        'un_desconocido',
        'cliente_registrado',
        'cajero',
        'un_desconocido',
      ])
    })

    it('ignores a manager whose limit does not cover the amount', async () => {
      const { agent, asked, answer, executor } = setup({
        people: [person('gerente', 'manager', { refund_max: 50 }), person('dueno', 'owner')],
      })

      const pending = agent.handleToolCall('refund_create', { amount: 90 }, 's', 'c1', 'customer')
      await settle()
      expect(asked[0]!.approver_id).toBe('dueno')
      await answer(asked[0]!.request_id, 'gerente')
      const result = await pending

      expect(result).toMatchObject({ approved: null, status: 'timeout' })
      expect(executor.execute).not.toHaveBeenCalled()
    })

    it('never lets the requester approve by voice', async () => {
      const { agent, say, executor } = setup({ channel: 'voice' })

      const pending = agent.handleToolCall('refund_create', { amount: 90 }, 's', 'c1', 'customer')
      await settle()
      await say('c1', 'es que necesito mi dinero')
      await say('c1', 'sí')
      const result = await pending

      expect(result).toMatchObject({ approved: null, status: 'timeout' })
      expect(executor.execute).not.toHaveBeenCalled()
    })

    it('does not let an employee approve their own request', async () => {
      const { agent, asked, answer, executor } = setup()

      const pending = agent.handleToolCall(
        'refund_create',
        { amount: 500_000 },
        's',
        'gerente',
        'manager',
      )
      const result = await pending

      expect(result).toMatchObject({ type: 'denied', reason: 'no_approver' })
      expect(asked).toHaveLength(0)
      await answer('any', 'gerente')
      expect(executor.execute).not.toHaveBeenCalled()
    })

    it('denies when nobody registered can approve', async () => {
      const { agent, asked } = setup({ people: [person('cajero', 'cashier')] })

      const result = await agent.handleToolCall(
        'refund_create',
        { amount: 90 },
        's',
        'c1',
        'customer',
      )

      expect(result).toMatchObject({ type: 'denied', reason: 'no_approver' })
      expect(asked).toHaveLength(0)
    })

    it.each([
      'No es posible',
      'no, siento que es mucho',
      'necesito pensarlo',
      'Conozco al cliente',
    ])('does not take "%s" from the manager as an approval', async (text) => {
      const { agent, say, executor } = setup({ channel: 'voice', channelTimeoutMs: 80 })

      const pending = agent.handleToolCall('refund_create', { amount: 90 }, 's', 'c1', 'customer')
      await settle()
      await say('gerente', text)
      const result = await pending

      expect(result).toMatchObject({ approved: null })
      expect(executor.execute).not.toHaveBeenCalled()
    })
  })

  it('approves one of two simultaneous requests without touching the other', async () => {
    const { agent, asked, answer, executor } = setup()

    const small = agent.handleToolCall('refund_create', { amount: 100 }, 's1', 'c1', 'customer')
    const large = agent.handleToolCall('refund_create', { amount: 90_000 }, 's2', 'c2', 'customer')
    await settle()
    expect(new Set(asked.map((ask) => ask.request_id)).size).toBe(2)
    await answer(asked.find((ask) => ask.amount === 100)!.request_id, 'gerente')

    expect(await small).toMatchObject({ approved: true })
    expect(await large).toMatchObject({ approved: null, status: 'timeout' })
    expect(executor.execute).toHaveBeenCalledTimes(1)
  })

  it('shows the approver everything about the action', async () => {
    const { agent, asked, answer } = setup()

    const pending = agent.handleToolCall('booking_cancel', { booking_id: 'R-77' }, 's', 'c1')
    await settle()
    expect(asked[0]).toMatchObject({ action: 'booking_cancel', params: { booking_id: 'R-77' } })
    await answer(asked[0]!.request_id, 'gerente')
    await pending
  })

  // ── Running what was approved ──────────────────────────────────────────────

  describe('running what was approved', () => {
    it('runs the action once with the data the approver saw', async () => {
      const { agent, asked, answer, executor, approvalStore } = setup()
      const input = { amount: 90, order_id: 'o1' }

      const pending = agent.handleToolCall('refund_create', input, 's', 'c1', 'customer')
      await settle()
      input.amount = 80_000
      await answer(asked[0]!.request_id, 'gerente')
      await answer(asked[0]!.request_id, 'gerente_2')
      const result = await pending
      await settle()

      expect(executor.execute).toHaveBeenCalledTimes(1)
      expect(vi.mocked(executor.execute).mock.calls[0]!.slice(0, 2)).toEqual([
        'refund_create',
        { amount: 90, order_id: 'o1' },
      ])
      expect(result).toMatchObject({
        approved: true,
        status: 'executed',
        result: { ok: true, tool: 'refund_create' },
      })
      expect(approvalStore.get(asked[0]!.request_id)?.state).toBe('executed')
    })

    it('tells apart an approved action that failed', async () => {
      const { agent, asked, answer } = setup({
        executor: { execute: vi.fn().mockRejectedValue(new Error('sin conexión')) },
      })

      const pending = agent.handleToolCall('booking_cancel', { booking_id: 'R-1' }, 's', 'c1')
      await settle()
      await answer(asked[0]!.request_id, 'gerente')

      expect(await pending).toMatchObject({
        approved: true,
        status: 'failed',
        error: expect.stringContaining('sin conexión'),
      })
    })

    it('reports a rejection and does not run the action', async () => {
      const { agent, asked, answer, executor } = setup()

      const pending = agent.handleToolCall('booking_cancel', { booking_id: 'R-1' }, 's', 'c1')
      await settle()
      await answer(asked[0]!.request_id, 'gerente', false)

      expect(await pending).toMatchObject({ approved: false, status: 'rejected' })
      expect(executor.execute).not.toHaveBeenCalled()
    })
  })

  // ── Restart ────────────────────────────────────────────────────────────────

  describe('after a restart', () => {
    /** Ask for an approval and leave it pending, as if the process had died there. */
    async function leavePending(store: InMemoryApprovalStore) {
      const before = setup({ store, channelTimeoutMs: 5_000 })
      void before.agent.handleToolCall('booking_cancel', { booking_id: 'R-9' }, 's', 'c1')
      await settle()
      return before.asked[0]!.request_id
    }

    it('keeps a pending request alive and runs it once when approved', async () => {
      const store = new InMemoryApprovalStore()
      const id = await leavePending(store)
      const after = setup({ store })

      expect(await after.agent.resumePendingApprovals()).toEqual({
        resumed: 1,
        timed_out: 0,
        needs_review: 0,
      })
      await settle()
      expect(after.asked[0]).toMatchObject({ request_id: id, params: { booking_id: 'R-9' } })
      await after.answer(id, 'gerente')
      await settle()

      expect(after.executor.execute).toHaveBeenCalledTimes(1)
      expect(store.get(id)?.state).toBe('executed')
      expect(after.spoken.at(-1)).toBe('Listo, solicitud procesada.')
    })

    it('does not lose a queued request when the process shuts down in order', async () => {
      const bus = new InMemoryBus()
      const store = new InMemoryApprovalStore()
      const orchestrator = new ApprovalOrchestrator({
        bus,
        channelRegistry: new Map(),
        presenceManager: new InMemoryPresenceManager({ bus }), // nobody has arrived yet
        approverDirectory: new InMemoryApproverDirectory(PEOPLE),
      })
      const { agent } = setup({ store, deps: { bus, approvalOrchestrator: orchestrator } })
      const pending = agent.handleToolCall('booking_cancel', { booking_id: 'R-9' }, 's', 'c1')
      await settle()

      orchestrator.dispose()
      await pending

      expect(store.listOpen().map(({ state }) => state)).toEqual(['pending'])
    })

    it('closes a request that expired while it was down, and says so', async () => {
      const store = new InMemoryApprovalStore()
      const id = await leavePending(store)
      store.get(id)!.expires_at = Date.now() - 1
      const after = setup({ store })
      const timeouts: unknown[] = []
      after.bus.subscribe('bus:ORDER_APPROVAL_TIMEOUT', (event) => timeouts.push(event))

      expect(await after.agent.resumePendingApprovals()).toMatchObject({ timed_out: 1 })

      expect(store.get(id)?.state).toBe('timeout')
      expect(timeouts).toEqual([expect.objectContaining({ request_id: id })])
      await after.answer(id, 'gerente')
      await settle()
      expect(after.executor.execute).not.toHaveBeenCalled()
    })

    it('runs an approved action that had not started', async () => {
      const store = new InMemoryApprovalStore()
      const id = await leavePending(store)
      store.get(id)!.state = 'approved'
      const after = setup({ store })

      await after.agent.resumePendingApprovals()
      await settle()

      expect(after.executor.execute).toHaveBeenCalledTimes(1)
      expect(store.get(id)?.state).toBe('executed')
    })

    it('does not run an approved action long after its time', async () => {
      const store = new InMemoryApprovalStore()
      const id = await leavePending(store)
      Object.assign(store.get(id)!, { state: 'approved', expires_at: Date.now() - 1 })
      const after = setup({ store })

      expect(await after.agent.resumePendingApprovals()).toMatchObject({ needs_review: 1 })
      await settle()

      expect(after.executor.execute).not.toHaveBeenCalled()
      expect(store.get(id)?.state).toBe('needs_review')
    })

    it('never repeats an action that was cut off half way', async () => {
      const store = new InMemoryApprovalStore()
      const id = await leavePending(store)
      store.get(id)!.state = 'executing'
      const after = setup({ store })
      const reviews: unknown[] = []
      after.bus.subscribe('bus:APPROVAL_NEEDS_REVIEW', (event) => reviews.push(event))

      expect(await after.agent.resumePendingApprovals()).toMatchObject({ needs_review: 1 })
      await settle()

      expect(after.executor.execute).not.toHaveBeenCalled()
      expect(store.get(id)?.state).toBe('needs_review')
      expect(reviews).toEqual([
        expect.objectContaining({ request_id: id, action: 'booking_cancel' }),
      ])
    })
  })

  // ── Confirmations ──────────────────────────────────────────────────────────

  describe('confirmations', () => {
    const protectedTool: InteractionToolDef = { tool_id: 'booking_create', safety: 'protected' }

    it.each([
      ['sí, dale', 'executed'],
      ['no, gracias', 'denied'],
    ])('understands "%s"', async (text, expected) => {
      const { agent } = setup({ tools: [protectedTool] })
      await agent.handleToolCall('booking_create', { nights: 2 }, 's', 'c1')

      expect((await agent.handleProtectedConfirm('s', text, 'c1')).type).toBe(expected)
    })

    it('only accepts a protected confirmation from who asked', async () => {
      const { agent, executor } = setup({ tools: [protectedTool] })
      await agent.handleToolCall('booking_create', { nights: 2 }, 's', 'c1')

      const other = await agent.handleProtectedConfirm('s', 'sí', 'otra_persona')
      expect(other.type).toBe('not_requester')
      expect(executor.execute).not.toHaveBeenCalled()

      expect((await agent.handleProtectedConfirm('s', 'sí', 'c1')).type).toBe('executed')
    })

    it('only accepts a draft confirmation from who asked', async () => {
      const bus = new InMemoryBus()
      const draftStore = new InMemoryDraftStore({ bus })
      const { agent, executor } = setup({
        tools: [{ tool_id: 'booking_draft', safety: 'staged' }],
        deps: { draftStore },
      })
      await agent.handleToolCall('booking_draft', { nights: 2 }, 's', 'c1')

      expect((await agent.handleDraftFlow('s', 'sí', 'otra_persona')).type).toBe('not_requester')
      expect(executor.execute).not.toHaveBeenCalled()
      expect((await agent.handleDraftFlow('s', 'sí', 'c1')).type).toBe('confirmed')
      draftStore.dispose()
    })

    it('does not run a draft whose amount became invalid', async () => {
      const bus = new InMemoryBus()
      const draftStore = new InMemoryDraftStore({ bus })
      const { agent, executor } = setup({
        tools: [{ tool_id: 'booking_draft', safety: 'staged' }],
        deps: { draftStore },
      })
      const created = await agent.handleToolCall('booking_draft', { amount: 100 }, 's', 'c1')
      if (created.type !== 'draft_ready') throw new Error('expected a draft')
      await draftStore.update(created.draftId, { amount: '-1' })

      expect((await agent.handleDraftFlow('s', 'sí', 'c1')).type).toBe('cancelled')
      expect(executor.execute).not.toHaveBeenCalled()
      draftStore.dispose()
    })
  })

  // ── Results prepared ahead of time ─────────────────────────────────────────

  describe('results prepared ahead of time', () => {
    const dates = { from: '10', to: '12' }
    const cacheWith = (params: unknown) => ({
      get: () => ({ type: 'tool_result', result: { free: 3 }, params }),
      invalidate: () => {},
    })
    const tools: InteractionToolDef[] = [{ tool_id: 'availability', safety: 'safe' }]

    it('reuses a result only when the data is identical', async () => {
      const { agent, executor } = setup({
        tools,
        deps: { speculativeCache: cacheWith({ to: '12', from: '10' }) },
      })

      expect((await agent.handleToolCall('availability', dates, 's')).type).toBe('cached')
      expect(executor.execute).not.toHaveBeenCalled()

      const other = await agent.handleToolCall('availability', { from: '20', to: '22' }, 's')
      expect(other.type).toBe('executed')
    })

    it('does not reuse a result that does not say which data it used', async () => {
      const { agent } = setup({ tools, deps: { speculativeCache: cacheWith(undefined) } })

      expect((await agent.handleToolCall('availability', dates, 's')).type).toBe('executed')
    })

    it('does not reuse a draft made with other data', async () => {
      const bus = new InMemoryBus()
      const draftStore = new InMemoryDraftStore({ bus })
      const { agent } = setup({
        tools: [{ tool_id: 'booking_draft', safety: 'staged' }],
        deps: {
          draftStore,
          speculativeCache: {
            get: () => ({ type: 'draft_ref', draftId: 'old', params: dates }),
            invalidate: () => {},
          },
        },
      })

      expect(await agent.handleToolCall('booking_draft', dates, 's')).toMatchObject({
        draftId: 'old',
      })
      const other = await agent.handleToolCall('booking_draft', { from: '20', to: '22' }, 's')
      expect(other).not.toMatchObject({ draftId: 'old' })
      draftStore.dispose()
    })
  })
})
