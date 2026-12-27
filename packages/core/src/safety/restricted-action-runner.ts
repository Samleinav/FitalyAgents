import type { IEventBus } from '../types/index.js'
import type { ApprovalOrchestrator } from './approval-orchestrator.js'
import type { IApprovalStore, StoredApproval } from './approval-store.js'
import type {
  ApprovalRequest,
  ApprovalResponse,
  ApprovalStrategy,
  ChannelConfig,
} from './channels/types.js'

export type RestrictedOutcome =
  | { status: 'executed'; response: ApprovalResponse | null; result: unknown }
  | { status: 'failed'; response: ApprovalResponse | null; error: string }
  | { status: 'rejected'; response: ApprovalResponse }
  | { status: 'timeout' }
  | { status: 'no_approver' }

export interface ResumeSummary {
  resumed: number
  timed_out: number
  needs_review: number
}

export interface RestrictedActionRunnerDeps {
  bus: IEventBus
  orchestrator: ApprovalOrchestrator
  store: IApprovalStore
  execute: (request: ApprovalRequest) => Promise<unknown>
}

/**
 * Takes a restricted action from the request to its result: remembers it, asks for the
 * approval, and runs it once.
 */
export class RestrictedActionRunner {
  constructor(private readonly deps: RestrictedActionRunnerDeps) {}

  async run(
    request: ApprovalRequest,
    channels: ChannelConfig[],
    strategy: ApprovalStrategy,
  ): Promise<RestrictedOutcome> {
    if (!(await this.deps.orchestrator.canBeApproved(request))) {
      return { status: 'no_approver' }
    }

    const now = Date.now()
    const approval: StoredApproval = {
      request,
      channels,
      strategy,
      state: 'pending',
      created_at: now,
      expires_at: now + request.timeout_ms,
      approvers: [],
    }
    await this.deps.store.save(approval)
    return this.waitForApproval(approval)
  }

  /**
   * Pick up what was open when the process stopped. Call it once at startup.
   *
   * It returns as soon as every request is waiting again; `onOutcome` receives each
   * result later.
   */
  async resume(
    onOutcome: (request: ApprovalRequest, outcome: RestrictedOutcome) => void,
  ): Promise<ResumeSummary> {
    const { store, bus } = this.deps
    const summary: ResumeSummary = { resumed: 0, timed_out: 0, needs_review: 0 }

    const follow = (request: ApprovalRequest, work: Promise<RestrictedOutcome>) => {
      summary.resumed += 1
      work.then(
        (outcome) => onOutcome(request, outcome),
        (error) =>
          onOutcome(request, { status: 'failed', response: null, error: errorMessage(error) }),
      )
    }

    for (const approval of await store.listOpen()) {
      const { request, state } = approval
      const isLate = approval.expires_at <= Date.now()

      if (state === 'executing' || (state === 'approved' && isLate)) {
        // It may already have happened, or no longer make sense. Only a person can tell.
        if (!(await store.transition(request.id, state, 'needs_review'))) continue
        summary.needs_review += 1
        await bus.publish('bus:APPROVAL_NEEDS_REVIEW', {
          event: 'APPROVAL_NEEDS_REVIEW',
          request_id: request.id,
          session_id: request.session_id,
          action: request.action,
          params: request.params,
          timestamp: Date.now(),
        })
      } else if (state === 'approved') {
        follow(request, this.execute(approval, null))
      } else if (isLate) {
        if (!(await store.transition(request.id, 'pending', 'timeout'))) continue
        summary.timed_out += 1
        await bus.publish('bus:ORDER_APPROVAL_TIMEOUT', {
          event: 'ORDER_APPROVAL_TIMEOUT',
          request_id: request.id,
          draft_id: request.draft_id,
          session_id: request.session_id,
        })
      } else {
        follow(request, this.waitForApproval(approval))
      }
    }

    return summary
  }

  // ── Private ──────────────────────────────────────────────────────────

  private async waitForApproval(approval: StoredApproval): Promise<RestrictedOutcome> {
    const { orchestrator, store } = this.deps
    const { request } = approval
    const timeLeft = Math.max(0, approval.expires_at - Date.now())

    const response = await orchestrator.orchestrate(
      { ...request, timeout_ms: timeLeft },
      approval.channels.map((channel) => ({
        ...channel,
        timeout_ms: Math.min(channel.timeout_ms, timeLeft),
      })),
      approval.strategy,
    )

    if (!response) {
      // While shutting down it stays pending, so the next start picks it up
      if (!orchestrator.disposed) await store.transition(request.id, 'pending', 'timeout')
      return { status: 'timeout' }
    }

    const approvers = response.approvers ?? [response.approver_id]
    if (!response.approved) {
      await store.transition(request.id, 'pending', 'rejected', { approvers })
      return { status: 'rejected', response }
    }

    if (!(await store.transition(request.id, 'pending', 'approved', { approvers }))) {
      return alreadyHandled(response)
    }
    return this.execute(approval, response)
  }

  private async execute(
    { request }: StoredApproval,
    response: ApprovalResponse | null,
  ): Promise<RestrictedOutcome> {
    const { store, bus } = this.deps
    if (!(await store.transition(request.id, 'approved', 'executing'))) {
      return alreadyHandled(response)
    }

    let result: unknown
    try {
      result = await this.deps.execute(request)
    } catch (error) {
      const message = errorMessage(error)
      await store.transition(request.id, 'executing', 'failed', { error: message })
      return { status: 'failed', response, error: message }
    }

    await store.transition(request.id, 'executing', 'executed')
    await bus.publish('bus:ACTION_COMPLETED', {
      event: 'ACTION_COMPLETED',
      task_id: request.id,
      session_id: request.session_id,
      intent_id: request.action,
      agent_id: 'InteractionAgent',
      result,
      timestamp: Date.now(),
    })
    return { status: 'executed', response, result }
  }
}

function alreadyHandled(response: ApprovalResponse | null): RestrictedOutcome {
  return { status: 'failed', response, error: 'This request was already handled' }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
