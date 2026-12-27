import { describe, expect, it, vi } from 'vitest'
import { ActionGateway } from './action-gateway.js'
import type { ActionGatewayDeps, GatewayTool } from './action-gateway.js'
import { InMemoryActionStore } from './action-store.js'
import type { ActionRecord, Actor } from './action-store.js'
import { InMemoryApprovalStore } from '../safety/approval-store.js'
import { InMemoryApproverDirectory } from '../safety/approver-directory.js'
import type { ApprovalLimits, HumanProfile, HumanRole } from '../safety/channels/types.js'

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

const person = (id: string, role: HumanRole, limits: ApprovalLimits = {}): HumanProfile => ({
  id,
  name: id,
  role,
  approval_limits: limits,
})

const directory = new InMemoryApproverDirectory([
  person('ana', 'manager', { refund_max: 100 }),
  person('luis', 'cashier', { refund_max: 20 }),
  person('eva', 'owner'),
])

const guest: Actor = { id: 'guest', verified: false }
const staff = (id: string): Actor => ({ id, verified: true })

/** What really happened. Shared between "restarts". */
function makeTools(ran: string[] = []): GatewayTool[] {
  const run = (name: string) => async (params: Record<string, unknown>) => {
    ran.push(`${name} ${JSON.stringify(params)}`)
    return { ok: true, name }
  }
  return [
    { name: 'availability', safety: 'safe', run: run('availability') },
    {
      name: 'booking_create',
      safety: 'protected',
      check: ({ nights }) => (nights === 0 ? 'At least one night' : null),
      describe: ({ nights }) => `${nights} nights`,
      run: run('booking_create'),
    },
    {
      name: 'booking_cancel',
      safety: 'protected',
      required_role: 'manager',
      resolveSafety: ({ late }) => (late ? 'restricted' : 'protected'),
      describe: ({ code }) => `Cancel ${code}`,
      confirm_words: ['cancélela', 'cancele'],
      run: run('booking_cancel'),
    },
    {
      name: 'cobro_devolver',
      safety: 'restricted',
      required_role: 'manager',
      limit: { field: 'monto', max: 'refund_max' },
      run: run('cobro_devolver'),
    },
  ]
}

function open(deps: Partial<ActionGatewayDeps> = {}) {
  const ran: string[] = []
  const settled: ActionRecord[] = []
  const gateway = new ActionGateway({
    tools: makeTools(ran),
    directory,
    onSettled: (record) => settled.push(record),
    ...deps,
  })
  let key = 0
  const ask = (tool: string, params: Record<string, unknown>, actor = guest, session = 's') =>
    gateway.request({ tool, params, actor, session_id: session, request_key: `k${(key += 1)}` })
  const say = (text: string, actor = guest, session = 's') =>
    gateway.answerConfirmation({ session_id: session, actor, text })
  return { gateway, ran, settled, ask, say }
}

const approvalId = (decision: { decision: string }) =>
  (decision as unknown as { approval_id: string }).approval_id

describe('ActionGateway', () => {
  it('runs a safe action and returns its result', async () => {
    const { ask, ran } = open()

    expect(await ask('availability', { nights: 1 })).toEqual({
      decision: 'executed',
      result: { ok: true, name: 'availability' },
    })
    expect(ran).toHaveLength(1)
  })

  it('denies what has no rule, bad data and what is not possible', async () => {
    const { ask, ran } = open()

    expect(await ask('delete_all', {})).toMatchObject({ reason: 'no_safety_rule' })
    expect(await ask('cobro_devolver', { monto: '50' })).toMatchObject({
      reason: 'invalid_input',
      field: 'monto',
    })
    expect(await ask('cobro_devolver', {})).toMatchObject({ field: 'monto' })
    expect(await ask('booking_create', { nights: 0 })).toMatchObject({
      reason: 'not_possible',
      message: 'At least one night',
    })
    expect(ran).toEqual([])
  })

  it('reports a tool that throws, and does not try again', async () => {
    const run = vi.fn().mockRejectedValue(new Error('no connection'))
    const { ask } = open({ tools: [{ name: 'availability', safety: 'safe', run }] })

    expect(await ask('availability', {})).toEqual({ decision: 'failed', error: 'no connection' })
    expect(run).toHaveBeenCalledTimes(1)
  })

  describe('one key, one action', () => {
    const request = {
      tool: 'availability',
      params: { nights: 1 },
      actor: guest,
      session_id: 's',
      request_key: 'same',
    }

    it('returns the same answer without running again', async () => {
      const { gateway, ran } = open()

      const answers = await Promise.all([gateway.request(request), gateway.request(request)])
      expect(answers.map(({ decision }) => decision).sort()).toEqual(['executed', 'in_progress'])
      expect((await gateway.request(request)).decision).toBe('executed')
      expect(ran).toHaveLength(1)
    })

    it('refuses the same key for something else', async () => {
      const { gateway } = open()
      await gateway.request(request)

      for (const change of [{ params: { nights: 9 } }, { actor: staff('ana') }]) {
        expect(await gateway.request({ ...request, ...change })).toMatchObject({
          reason: 'key_reused',
        })
      }
    })
  })

  describe('confirmations', () => {
    it('runs once when the person says yes', async () => {
      const { ask, say, ran } = open()

      expect(await ask('booking_create', { nights: 2 })).toMatchObject({
        decision: 'needs_confirmation',
        prompt: '2 nights',
      })
      expect(ran).toEqual([])

      expect(await say('sí, dale')).toMatchObject({
        type: 'answered',
        record: { decision: { decision: 'executed' } },
      })
      expect(await say('sí')).toEqual({ type: 'nothing_pending' })
      expect(ran).toEqual(['booking_create {"nights":2}'])
    })

    it('cancels on no, and keeps waiting on anything else', async () => {
      const { ask, say, ran } = open()
      await ask('booking_create', { nights: 2 })

      expect(await say('¿y a qué hora puedo entrar?')).toMatchObject({ type: 'still_waiting' })
      expect(await say('sí, pero tres noches')).toMatchObject({ type: 'still_waiting' })
      expect(await say('no, gracias')).toMatchObject({
        type: 'answered',
        record: { decision: { reason: 'cancelled' } },
      })
      expect(ran).toEqual([])
    })

    it('accepts a yes that repeats the action', async () => {
      const { ask, say, ran } = open()
      await ask('booking_cancel', { code: 'R1' })

      expect(await say('cancélela')).toMatchObject({ type: 'still_waiting' })
      expect(await say('sí, pero no la cancele hoy')).toMatchObject({ type: 'still_waiting' })
      await say('Sí, cancélela por favor')

      expect(ran).toHaveLength(1)
    })

    it('only listens to who asked, as they were identified', async () => {
      const { ask, say, ran } = open()
      await ask('booking_create', { nights: 2 }, staff('ana'))

      expect(await say('sí', guest)).toEqual({ type: 'not_requester' })
      expect(await say('sí', { id: 'ana', verified: false })).toEqual({ type: 'not_requester' })
      expect(ran).toEqual([])
    })

    it('replaces the pending one when the data changes', async () => {
      const { ask, say, ran } = open()
      await ask('booking_create', { nights: 2 })
      await ask('booking_create', { nights: 3 })

      await say('sí')

      expect(ran).toEqual(['booking_create {"nights":3}'])
      expect(await say('sí')).toEqual({ type: 'nothing_pending' })
    })

    it('expires', async () => {
      const { ask, say, ran } = open({ confirmationTimeoutMs: 5 })
      await ask('booking_create', { nights: 2 })
      await settle()

      expect(await say('sí')).toMatchObject({
        type: 'answered',
        record: { decision: { reason: 'expired' } },
      })
      expect(ran).toEqual([])
    })

    it('looks at the rules again when it is confirmed', async () => {
      const ran: string[] = []
      const tools = makeTools(ran)
      let late = false
      tools[2]!.resolveSafety = () => (late ? 'restricted' : 'protected')
      const { ask, say } = open({ tools })
      await ask('booking_cancel', { code: 'R1' })
      late = true

      expect(await say('sí')).toMatchObject({
        record: { state: 'waiting_approval', decision: { decision: 'needs_approval' } },
      })
      expect(ran).toEqual([])
    })
  })

  describe('approvals', () => {
    it('answers at once, and settles when a manager approves', async () => {
      const { gateway, ask, ran, settled } = open()

      const decision = await ask('booking_cancel', { code: 'R1', late: true })
      expect(decision).toMatchObject({ decision: 'needs_approval', required_role: 'manager' })
      const [pending] = await gateway.pendingApprovals()
      expect(pending?.request).toMatchObject({
        params: { code: 'R1', late: true },
        context: { summary: 'Cancel R1' },
      })

      const id = approvalId(decision)
      const answer = (actor: Actor) =>
        gateway.answerApproval({ approval_id: id, actor, approved: true })
      expect(await answer(guest)).toBe('not_registered')
      expect(await answer({ id: 'ana', verified: false })).toBe('not_registered')
      expect(await answer(staff('nobody'))).toBe('not_registered')
      expect(await answer(staff('luis'))).toBe('not_allowed')
      expect(ran).toEqual([])

      expect(await answer(staff('ana'))).toBeNull()
      await settle()
      expect(ran).toEqual(['booking_cancel {"code":"R1","late":true}'])
      expect(settled.map(({ decision }) => decision.decision)).toEqual(['executed'])
      expect(await answer(staff('ana'))).toBe('not_found')
    })

    it('applies the limit the tool declares, not one guessed from its name', async () => {
      const { gateway, ask, ran } = open()

      expect((await ask('cobro_devolver', { monto: 20 }, staff('luis'))).decision).toBe('executed')
      const decision = await ask('cobro_devolver', { monto: 21 }, staff('luis'))
      expect(decision.decision).toBe('needs_approval')
      const id = approvalId(decision)
      const answer = (who: string) =>
        gateway.answerApproval({ approval_id: id, actor: staff(who), approved: true })
      expect(await answer('luis')).toBe('not_allowed')
      expect(await answer('ana')).toBeNull()
      await settle()

      expect((await ask('cobro_devolver', { monto: 101 }, staff('ana'))).decision).toBe(
        'needs_approval',
      )
      expect(ran).toHaveLength(2)
    })

    it('denies when nobody can approve, and tells a rejection apart', async () => {
      const nobody = open({ directory: new InMemoryApproverDirectory([]) })
      expect(await nobody.ask('cobro_devolver', { monto: 1 })).toMatchObject({
        reason: 'no_approver',
      })

      const { gateway, ask, settled, ran } = open()
      const id = approvalId(await ask('cobro_devolver', { monto: 1 }))
      await gateway.answerApproval({ approval_id: id, actor: staff('ana'), approved: false })
      await settle()
      expect(settled[0]?.decision).toMatchObject({ decision: 'denied', reason: 'rejected' })
      expect(ran).toEqual([])
    })

    it('needs as many people as the rule says', async () => {
      const ran: string[] = []
      const tools = makeTools(ran)
      Object.assign(tools[3]!, {
        approval_strategy: 'quorum',
        quorum: { required: 2, eligible_roles: ['manager'] },
      })
      const { gateway, ask } = open({ tools })
      const id = approvalId(await ask('cobro_devolver', { monto: 5000 }))
      const answer = (who: string) =>
        gateway.answerApproval({ approval_id: id, actor: staff(who), approved: true })

      expect(await answer('ana')).toBeNull()
      await settle()
      expect(ran).toEqual([])
      expect(await answer('ana')).toBe('already_answered')
      expect(await answer('eva')).toBeNull()
      await settle()
      expect(ran).toHaveLength(1)
    })
  })

  describe('after a restart', () => {
    function restartable() {
      const actions = new InMemoryActionStore()
      const approvals = new InMemoryApprovalStore()
      return { actions, approvals, start: () => open({ actions, approvals }) }
    }

    it('keeps a confirmation', async () => {
      const { start } = restartable()
      await start().ask('booking_create', { nights: 2 })

      const after = start()
      await after.gateway.resume()
      await after.say('sí')

      expect(after.ran).toHaveLength(1)
    })

    it('keeps an approval and runs it once', async () => {
      const { start } = restartable()
      const before = start()
      const id = approvalId(await before.ask('booking_cancel', { code: 'R1', late: true }))
      before.gateway.dispose()

      const after = start()
      expect(await after.gateway.resume()).toMatchObject({ resumed: 1 })
      await after.gateway.answerApproval({ approval_id: id, actor: staff('ana'), approved: true })
      await settle()

      expect([...before.ran, ...after.ran]).toHaveLength(1)
      expect(after.settled[0]?.decision.decision).toBe('executed')
    })

    it('runs what was approved and had not started', async () => {
      const { start, approvals } = restartable()
      const before = start()
      const id = approvalId(await before.ask('booking_cancel', { code: 'R1', late: true }))
      before.gateway.dispose()
      approvals.transition(id, 'pending', 'approved')

      const after = start()
      expect(await after.gateway.resume()).toMatchObject({ resumed: 1, needs_review: 0 })
      await settle()

      expect(after.ran).toHaveLength(1)
      expect(after.settled.map(({ decision }) => decision.decision)).toEqual(['executed'])
    })

    it('never repeats an action that was cut off', async () => {
      const { start, actions } = restartable()
      const hang = makeTools()
      hang[1]!.run = () => new Promise(() => {})
      const before = open({ actions, tools: hang })
      await before.ask('booking_create', { nights: 2 })
      void before.say('sí')
      await settle()

      const after = start()
      expect(await after.gateway.resume()).toMatchObject({ needs_review: 1 })

      expect(after.ran).toEqual([])
      expect(after.settled[0]).toMatchObject({
        state: 'needs_review',
        decision: { decision: 'needs_review' },
      })
    })

    it('asks for a review when an approval was lost half way', async () => {
      const { start, approvals } = restartable()
      const before = start()
      const id = approvalId(await before.ask('booking_cancel', { code: 'R1', late: true }))
      before.gateway.dispose()
      approvals.transition(id, 'pending', 'approved')
      approvals.transition(id, 'approved', 'executing')
      approvals.transition(id, 'executing', 'executed') // ran, but the gateway never knew

      const after = start()
      await after.gateway.resume()

      expect(after.ran).toEqual([])
      expect(after.settled[0]?.state).toBe('needs_review')
    })

    it('closes an approval that expired while it was down', async () => {
      const { start, approvals } = restartable()
      const before = start()
      const id = approvalId(await before.ask('booking_cancel', { code: 'R1', late: true }))
      before.gateway.dispose()
      approvals.get(id)!.expires_at = Date.now() - 1

      const after = start()
      expect(await after.gateway.resume()).toMatchObject({ timed_out: 1 })

      expect(after.settled[0]?.decision).toMatchObject({ reason: 'expired' })
    })
  })
})
