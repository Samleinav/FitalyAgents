import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { InMemoryBus } from '../bus/in-memory-bus.js'
import { readYesNo } from '../safety/affirmation.js'
import { ApprovalOrchestrator } from '../safety/approval-orchestrator.js'
import type { ApproverProblem } from '../safety/approval-orchestrator.js'
import { InMemoryApprovalStore } from '../safety/approval-store.js'
import type { IApprovalStore, StoredApproval } from '../safety/approval-store.js'
import type { IApproverDirectory } from '../safety/approver-directory.js'
import { RestrictedActionRunner } from '../safety/restricted-action-runner.js'
import type { RestrictedOutcome, ResumeSummary } from '../safety/restricted-action-runner.js'
import { SafetyGuard } from '../safety/safety-guard.js'
import type { ToolSafetyConfig } from '../safety/safety-guard.js'
import type { ApprovalRequest, HumanProfile, SafetyLevel } from '../safety/channels/types.js'
import { InMemoryActionStore } from './action-store.js'
import type {
  ActionDecision,
  ActionRecord,
  ActionRequest,
  ActionState,
  Actor,
  DenialReason,
  IActionStore,
} from './action-store.js'
import { InboxChannel } from './inbox-channel.js'

type Params = Record<string, unknown>
type MaybePromise<T> = T | Promise<T>

export interface GatewayContext {
  actor: Actor
  session_id: string
  /** The same for every attempt at this action. Use it to avoid doing it twice. */
  request_key: string
}

export interface GatewayTool extends Omit<ToolSafetyConfig, 'approval_channels'> {
  run(params: Params, context: GatewayContext): Promise<unknown>
  /** Why it cannot be done, or null. Runs before anybody is asked. */
  check?(params: Params, actor: Actor): MaybePromise<string | null>
  /** What the person reads before confirming or approving. */
  describe?(params: Params, actor: Actor): MaybePromise<string>
  /** Words that repeat the action in an answer: "cancélela" in "sí, cancélela". */
  confirm_words?: string[]
  /** The level for this case, when it depends on the data. */
  resolveSafety?(params: Params, actor: Actor): MaybePromise<SafetyLevel>
}

export interface ActionGatewayDeps {
  tools: GatewayTool[]
  /** Registered people, their roles and limits. Everybody else is a customer. */
  directory: IApproverDirectory
  /** Defaults to memory: a restart loses it. */
  actions?: IActionStore
  /** Defaults to memory: a restart loses it. */
  approvals?: IApprovalStore
  /** An action that had been left waiting reached its end. Tell whoever asked for it. */
  onSettled?: (record: ActionRecord) => void
  confirmationTimeoutMs?: number
  approvalTimeoutMs?: number
}

export type ConfirmationAnswer =
  | { type: 'nothing_pending' }
  | { type: 'not_requester' }
  /** Not a plain yes or no. The action keeps waiting. */
  | { type: 'still_waiting'; record: ActionRecord }
  /** Confirmed, cancelled or expired: see `record.decision`. */
  | { type: 'answered'; record: ActionRecord }

export type ApprovalAnswerProblem = ApproverProblem | 'not_found' | 'already_answered'

/**
 * The single door for everything an agent does in the business.
 *
 * It decides, asks for what is missing, runs each action once and remembers the answer. It
 * never waits for a person: it returns `needs_confirmation` or `needs_approval` at once, and
 * calls `onSettled` when an approval ends.
 *
 * @example
 * ```typescript
 * const decision = await gateway.request({
 *   tool: 'booking_create',
 *   params: { nights: 2 },
 *   actor: { id: 'wa:50600000000', verified: false },
 *   session_id: 's-123',
 *   request_key: 's-123-7',
 * })
 * // → { decision: 'needs_confirmation', prompt: '2 nights, ₡96,000' }
 *
 * await gateway.answerConfirmation({ session_id: 's-123', actor, text: 'sí, dale' })
 * // → { type: 'answered', record: { decision: { decision: 'executed', result } } }
 * ```
 */
export class ActionGateway {
  private readonly tools: Map<string, GatewayTool>
  private readonly directory: IApproverDirectory
  private readonly actions: IActionStore
  private readonly approvals: IApprovalStore
  private readonly onSettled: (record: ActionRecord) => void
  private readonly confirmationTimeoutMs: number
  private readonly approvalTimeoutMs: number
  private readonly guard: SafetyGuard
  private readonly bus = new InMemoryBus()
  private readonly inbox = new InboxChannel()
  private readonly orchestrator: ApprovalOrchestrator
  private readonly runner: RestrictedActionRunner

  constructor(deps: ActionGatewayDeps) {
    this.tools = new Map(deps.tools.map((tool) => [tool.name, tool]))
    this.directory = deps.directory
    this.actions = deps.actions ?? new InMemoryActionStore()
    this.approvals = deps.approvals ?? new InMemoryApprovalStore()
    this.onSettled = deps.onSettled ?? (() => {})
    this.confirmationTimeoutMs = deps.confirmationTimeoutMs ?? 30 * 60_000
    this.approvalTimeoutMs = deps.approvalTimeoutMs ?? 24 * 60 * 60_000

    this.guard = new SafetyGuard({
      toolConfigs: deps.tools,
      contextualResolver: ({ action, params, context }) =>
        this.tools.get(action)?.resolveSafety?.(params, context as unknown as Actor),
    })
    this.orchestrator = new ApprovalOrchestrator({
      bus: this.bus,
      channelRegistry: new Map([['webhook', this.inbox]]),
      approverDirectory: deps.directory,
    })
    this.runner = new RestrictedActionRunner({
      bus: this.bus,
      orchestrator: this.orchestrator,
      store: this.approvals,
      execute: async ({ context }) => {
        const record = await this.actions.get(String(context.request_key))
        if (!record) throw new Error('The approved action is not in the store')
        return this.runTool(record.request)
      },
    })
  }

  /** Ask for something to be done. */
  async request(input: ActionRequest): Promise<ActionDecision> {
    // A copy: what runs is what was asked, even if the caller changes its object
    const request = structuredClone(input)
    const known = await this.actions.get(request.request_key)
    if (known) return replay(known, request)

    const { state, decision } = await this.decide(request, false)
    const record: ActionRecord = { request, state, decision, created_at: Date.now() }
    if (!(await this.actions.add(record))) {
      const winner = await this.actions.get(request.request_key)
      return winner ? replay(winner, request) : { decision: 'in_progress' }
    }

    if (state === 'waiting_confirmation') await this.replaceOlderConfirmations(record)
    return (await this.advance(record)).decision
  }

  /** Read a message from somebody who may be answering a pending confirmation. */
  async answerConfirmation(input: {
    session_id: string
    actor: Actor
    text: string
  }): Promise<ConfirmationAnswer> {
    const record = await this.pendingConfirmation(input.session_id)
    if (!record) return { type: 'nothing_pending' }
    if (!isDeepStrictEqual(record.request.actor, input.actor)) return { type: 'not_requester' }

    const answer = readYesNo(input.text, this.tools.get(record.request.tool)?.confirm_words)
    if (isExpired(record)) return this.close(record, 'expired', 'The confirmation expired')
    if (answer === 'no') return this.close(record, 'cancelled', 'The person said no')
    if (answer !== 'yes') return { type: 'still_waiting', record }

    // Time has passed: the price, the deadline or the rules may be different now
    const next = await this.decide(record.request, true)
    const { request_key } = record.request
    if (
      !(await this.actions.transition(
        request_key,
        'waiting_confirmation',
        next.state,
        next.decision,
      ))
    ) {
      return { type: 'nothing_pending' }
    }
    return { type: 'answered', record: await this.advance({ ...record, ...next }) }
  }

  /** The action waiting for a yes or a no in this conversation, if any. */
  async pendingConfirmation(session_id: string): Promise<ActionRecord | null> {
    const waiting = await this.actions.listByState('waiting_confirmation')
    return waiting.find(({ request }) => request.session_id === session_id) ?? null
  }

  async pendingApprovals(): Promise<StoredApproval[]> {
    return (await this.approvals.listOpen()).filter(({ state }) => state === 'pending')
  }

  /** Returns null when the answer counted, or why it did not. */
  async answerApproval(input: {
    approval_id: string
    actor: Actor
    approved: boolean
    reason?: string
  }): Promise<ApprovalAnswerProblem | null> {
    const pending = (await this.pendingApprovals()).find(
      ({ request }) => request.id === input.approval_id,
    )
    if (!pending) return 'not_found'
    if (!input.actor.verified) return 'not_registered'

    const problem = await this.orchestrator.checkApprover(pending.request, input.actor.id)
    if (problem) return problem

    // In a quorum everybody answers their own copy of the request
    const person = await this.directory.find(input.actor.id)
    const id = pending.request.quorum
      ? `${pending.request.id}:quorum:${person?.id}:webhook`
      : pending.request.id
    const counted = await this.inbox.answer(id, {
      approved: input.approved,
      approver_id: input.actor.id,
      channel_used: 'webhook',
      reason: input.reason,
      timestamp: Date.now(),
    })
    return counted ? null : 'already_answered'
  }

  /** Pick up what was open when the process stopped. Call it once at startup. */
  async resume(): Promise<ResumeSummary> {
    const cutOff = await this.actions.listByState('executing')
    const waiting = await this.actions.listByState('waiting_approval')
    const open = (await this.approvals.listOpen()).map(({ request }) => request.id)

    // The approval ended and nobody wrote down how. Only a person can tell
    const lost = waiting.filter((record) => !open.includes(approvalIdOf(record)))
    const byApproval = new Map(waiting.map((record) => [approvalIdOf(record), record]))

    const decided = new Map<string, ActionDecision>()
    const note = (decision: ActionDecision) => (event: unknown) => {
      decided.set((event as { request_id: string }).request_id, decision)
    }
    const unsubscribe = [
      this.bus.subscribe('bus:APPROVAL_NEEDS_REVIEW', note({ decision: 'needs_review' })),
      this.bus.subscribe(
        'bus:ORDER_APPROVAL_TIMEOUT',
        note(denied('expired', 'Nobody answered in time')),
      ),
    ]
    const isReady = new Map<string, () => void>()
    const ready = new Map(
      open.map((id) => [
        id,
        new Promise<void>((resolve) => {
          isReady.set(id, resolve)
          void this.inbox.listening(id).then(resolve)
        }),
      ]),
    )
    const summary = await this.runner.resume(({ id }, outcome) => {
      isReady.get(id)?.()
      const record = byApproval.get(id)
      if (record) void this.settleApproval(record, outcome)
    })
    unsubscribe.forEach((stop) => stop())

    for (const [id, decision] of decided) {
      const record = byApproval.get(id)
      if (record) await this.settle(record, decision)
    }
    for (const record of [...cutOff, ...lost]) {
      summary.needs_review += 1
      await this.settle(record, { decision: 'needs_review' })
    }
    await Promise.all(open.filter((id) => !decided.has(id)).map((id) => ready.get(id)))
    return summary
  }

  dispose(): void {
    this.orchestrator.dispose()
  }

  // ── Private ──────────────────────────────────────────────────────────

  /** What to do with a request, without doing it. */
  private async decide(
    request: ActionRequest,
    confirmed: boolean,
  ): Promise<{ state: ActionState; decision: ActionDecision }> {
    const deny = (reason: DenialReason, message: string, field?: string) => ({
      state: 'closed' as const,
      decision: denied(reason, message, field),
    })
    const { tool: name, params, actor } = request
    const tool = this.tools.get(name)
    if (!tool) return deny('no_safety_rule', `${name} has no safety rule`)

    const profile = await this.profileOf(actor)
    const safety = await this.guard.evaluateAsync(name, params, profile, {
      session_id: request.session_id,
      ctx: actor as unknown as Record<string, unknown>,
    })
    if (!safety.allowed && safety.reason === 'invalid_input') {
      return deny('invalid_input', safety.message, safety.field)
    }
    const problem = await tool.check?.(params, actor)
    if (problem) return deny('not_possible', problem)

    if (!safety.allowed && safety.reason === 'needs_approval') {
      const approval = await this.toApprovalRequest(request, tool, profile)
      if (!(await this.orchestrator.canBeApproved(approval))) {
        return deny('no_approver', `Nobody registered can approve ${name}`)
      }
      return {
        state: 'waiting_approval',
        decision: {
          decision: 'needs_approval',
          approval_id: approval.id,
          required_role: approval.required_role,
        },
      }
    }

    const isAllowed = safety.allowed && safety.execute
    if (isAllowed || confirmed) return { state: 'executing', decision: { decision: 'in_progress' } }
    return {
      state: 'waiting_confirmation',
      decision: {
        decision: 'needs_confirmation',
        prompt: (await tool.describe?.(params, actor)) ?? tool.confirm_prompt ?? name,
        expires_at: Date.now() + this.confirmationTimeoutMs,
      },
    }
  }

  /** Do what was decided, and return the record as it ended up. */
  private async advance(record: ActionRecord): Promise<ActionRecord> {
    if (record.state === 'waiting_approval') {
      await this.askForApproval(record)
      return record
    }
    if (record.state !== 'executing') return record

    let decision: ActionDecision
    try {
      decision = { decision: 'executed', result: await this.runTool(record.request) }
    } catch (error) {
      decision = { decision: 'failed', error: errorMessage(error) }
    }
    await this.actions.transition(record.request.request_key, 'executing', 'closed', decision)
    return { ...record, state: 'closed', decision }
  }

  private async askForApproval(record: ActionRecord): Promise<void> {
    const tool = this.tools.get(record.request.tool)!
    const request = await this.toApprovalRequest(
      record.request,
      tool,
      await this.profileOf(record.request.actor),
      approvalIdOf(record),
    )
    const strategy = tool.approval_strategy ?? 'parallel'
    const listening = this.inbox.listening(request.id)
    const settled = this.runner
      .run(request, [{ type: 'webhook', timeout_ms: this.approvalTimeoutMs }], strategy)
      .then(
        (outcome) => this.settleApproval(record, outcome),
        (error) => this.settle(record, { decision: 'failed', error: errorMessage(error) }),
      )
    // Somebody may answer as soon as they hear about it
    await Promise.race([listening, settled])
  }

  private async toApprovalRequest(
    request: ActionRequest,
    tool: GatewayTool,
    requester: HumanProfile,
    id = `approval_${randomUUID()}`,
  ): Promise<ApprovalRequest> {
    const { params, actor, session_id, request_key } = request
    const value = params[tool.limit?.field ?? 'amount']
    return {
      id,
      draft_id: request_key,
      action: tool.name,
      amount: typeof value === 'number' ? value : undefined,
      params,
      requester_id: requester.id,
      session_id,
      required_role: tool.required_role ?? 'manager',
      context: {
        request_key,
        summary: (await tool.describe?.(params, actor)) ?? tool.name,
      },
      timeout_ms: this.approvalTimeoutMs,
      quorum: tool.approval_strategy === 'quorum' ? tool.quorum : undefined,
      limit: tool.limit,
    }
  }

  private async profileOf(actor: Actor): Promise<HumanProfile> {
    const registered = actor.verified ? await this.directory.find(actor.id) : null
    return registered ?? { id: actor.id, name: actor.id, role: 'customer', approval_limits: {} }
  }

  private runTool({ tool, params, ...context }: ActionRequest): Promise<unknown> {
    return this.tools.get(tool)!.run(params, context)
  }

  private async replaceOlderConfirmations({ request }: ActionRecord): Promise<void> {
    for (const { request: older } of await this.actions.listByState('waiting_confirmation')) {
      if (older.session_id !== request.session_id || older.request_key === request.request_key) {
        continue
      }
      await this.actions.transition(
        older.request_key,
        'waiting_confirmation',
        'closed',
        denied('replaced', 'Something else was asked before it was confirmed'),
      )
    }
  }

  private async close(
    record: ActionRecord,
    reason: DenialReason,
    message: string,
  ): Promise<ConfirmationAnswer> {
    const decision = denied(reason, message)
    const { request_key } = record.request
    return (await this.actions.transition(request_key, record.state, 'closed', decision))
      ? { type: 'answered', record: { ...record, state: 'closed', decision } }
      : { type: 'nothing_pending' }
  }

  private async settleApproval(record: ActionRecord, outcome: RestrictedOutcome): Promise<void> {
    // Stopping is not an answer: it stays open for the next start
    if (outcome.status === 'timeout' && this.orchestrator.disposed) return
    await this.settle(record, toDecision(outcome))
  }

  private async settle(record: ActionRecord, decision: ActionDecision): Promise<void> {
    const state = decision.decision === 'needs_review' ? 'needs_review' : 'closed'
    const { request_key } = record.request
    if (await this.actions.transition(request_key, record.state, state, decision)) {
      this.onSettled({ ...record, state, decision })
    }
  }
}

function replay(known: ActionRecord, request: ActionRequest): ActionDecision {
  return isDeepStrictEqual(known.request, request)
    ? known.decision
    : denied('key_reused', 'This request_key was already used for something else')
}

function denied(reason: DenialReason, message: string, field?: string): ActionDecision {
  return { decision: 'denied', reason, message, ...(field !== undefined && { field }) }
}

function toDecision(outcome: RestrictedOutcome): ActionDecision {
  switch (outcome.status) {
    case 'executed':
      return { decision: 'executed', result: outcome.result }
    case 'failed':
      return { decision: 'failed', error: outcome.error }
    case 'rejected':
      return denied('rejected', outcome.response.reason ?? 'It was not approved')
    case 'timeout':
      return denied('expired', 'Nobody answered in time')
    case 'no_approver':
      return denied('no_approver', 'Nobody registered can approve it')
  }
}

function approvalIdOf({ decision }: ActionRecord): string {
  return decision.decision === 'needs_approval' ? decision.approval_id : ''
}

function isExpired({ decision }: ActionRecord): boolean {
  return decision.decision === 'needs_confirmation' && decision.expires_at <= Date.now()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
