import type { IEventBus, Unsubscribe } from '../types/index.js'
import type {
  IApprovalChannel,
  ApprovalRequest,
  ApprovalResponse,
  ApprovalOrchestratorDeps,
  ChannelConfig,
  HumanProfile,
  ApprovalStrategy,
  QuorumConfig,
  AcceptResponse,
} from './channels/types.js'
import type { IPresenceManager } from '../presence/types.js'
import type { IApproverDirectory } from './approver-directory.js'
import { ROLE_RANK, canApprove } from './permission-rules.js'

interface ActiveChannel {
  channel: IApprovalChannel
  config: ChannelConfig
}

interface QuorumAssignment extends ActiveChannel {
  approver: HumanProfile
  request: ApprovalRequest
}

interface PendingApproval {
  request: ApprovalRequest
  channels: ChannelConfig[]
  strategy: ApprovalStrategy
  fallbackApprover: HumanProfile | undefined
  timer: ReturnType<typeof setTimeout>
  resolve: (value: ApprovalResponse | null) => void
}

export type ApproverProblem = 'not_registered' | 'not_allowed' | 'lookup_failed'

interface QuorumOutcome {
  response: ApprovalResponse | null
  partialApprovals: number
}

/**
 * ApprovalOrchestrator — coordinates approval channels for RESTRICTED actions.
 *
 * Listens for `bus:ORDER_PENDING_APPROVAL` events and orchestrates one or more
 * approval channels (voice, webhook, external) in parallel, sequential, or quorum mode.
 *
 * - **parallel**: all channels race — first response wins, others cancelled.
 * - **sequential**: channels tried in order — if one times out, next is tried.
 * - **quorum**: multiple eligible humans are asked; a configured approval count wins.
 *
 * An answer only counts when it comes from a registered person who may approve that action
 * and that amount, and who is not the one who asked for it. Anything else is published as
 * `bus:APPROVAL_RESPONSE_REJECTED` and the request keeps waiting. Registered people are
 * those in `approverDirectory`; without one, those present in `presenceManager`; without
 * either, only the `approver` handed to `orchestrate()`.
 *
 * @example
 * ```typescript
 * const orchestrator = new ApprovalOrchestrator({
 *   bus,
 *   channelRegistry: new Map([
 *     ['voice', voiceChannel],
 *     ['webhook', webhookChannel],
 *   ]),
 *   approverDirectory: new InMemoryApproverDirectory(employees),
 * })
 *
 * const unsub = orchestrator.start()
 * // Now listening for ORDER_PENDING_APPROVAL events
 * ```
 */
export class ApprovalOrchestrator {
  private readonly bus: IEventBus
  private readonly channelRegistry: Map<string, IApprovalChannel>
  private readonly presenceManager: IPresenceManager | undefined
  private readonly approverDirectory: IApproverDirectory | undefined
  private readonly defaultTimeoutMs: number
  private readonly pendingNoApprover = new Map<string, PendingApproval>()
  private unsubs: Unsubscribe[] = []
  private isDisposed = false

  constructor(deps: ApprovalOrchestratorDeps) {
    this.bus = deps.bus
    this.channelRegistry = deps.channelRegistry
    this.presenceManager = deps.presenceManager
    this.approverDirectory = deps.approverDirectory
    this.defaultTimeoutMs = deps.defaultTimeoutMs ?? 120_000
  }

  /**
   * Start listening for `bus:ORDER_PENDING_APPROVAL` events.
   */
  start(): Unsubscribe {
    this.isDisposed = false
    const unsub = this.bus.subscribe('bus:ORDER_PENDING_APPROVAL', (data) => {
      const event = data as {
        request: ApprovalRequest
        channels: ChannelConfig[]
        strategy: ApprovalStrategy
        approver?: HumanProfile
      }

      void this.orchestrate(
        event.request,
        event.channels,
        event.strategy ?? 'parallel',
        event.approver,
      ).catch(() => {
        void this.publishTimeout(event.request)
      })
    })

    const presenceUnsub = this.bus.subscribe('bus:HUMAN_PRESENCE_CHANGED', () => {
      void this.drainPendingApprovals()
    })

    this.unsubs.push(unsub)
    this.unsubs.push(presenceUnsub)
    return () => this.dispose()
  }

  /**
   * Whether somebody could approve this request.
   *
   * With only a presence list the answer is always yes: more people may still arrive.
   */
  async canBeApproved(request: ApprovalRequest, approver?: HumanProfile): Promise<boolean> {
    if (!this.approverDirectory && this.presenceManager) return true

    const people = this.approverDirectory
      ? await this.approverDirectory.list()
      : approver
        ? [approver]
        : []
    const quorum = this.normalizeQuorumConfig(request.quorum)
    const eligible = people.filter((person) => this.isEligible(person, request, quorum))
    return eligible.length >= (quorum?.required ?? 1)
  }

  /**
   * Why this person's answer to the request would not count, or null when it would.
   *
   * @param asked Who the request was sent to, when it matters.
   */
  async checkApprover(
    request: ApprovalRequest,
    approverId: string,
    asked?: HumanProfile,
  ): Promise<ApproverProblem | null> {
    const quorum = this.normalizeQuorumConfig(request.quorum)
    let person: HumanProfile | null
    try {
      person = await this.findPerson(approverId, asked)
    } catch {
      // Without the directory nobody can be identified: the answer does not count
      return 'lookup_failed'
    }

    if (!person) return 'not_registered'
    // In a quorum everybody answers their own copy of the request
    if (quorum && asked && person.id !== asked.id) return 'not_allowed'
    return this.isEligible(person, request, quorum) ? null : 'not_allowed'
  }

  /**
   * Coordinate approval channels.
   *
   * @param approver Who to ask when there is no presence list nor directory.
   */
  async orchestrate(
    request: ApprovalRequest,
    channels: ChannelConfig[],
    strategy: ApprovalStrategy = 'parallel',
    approver?: HumanProfile,
  ): Promise<ApprovalResponse | null> {
    if (channels.length === 0) {
      await this.publishTimeout(request)
      return null
    }

    if (strategy === 'quorum') {
      return this.orchestrateWithQuorumRouting(request, channels, approver)
    }
    // One person decides, so their own limit applies
    request = { ...request, quorum: undefined }

    const availableApprover = await this.resolveAvailableApprover(request, approver)
    if (!availableApprover) {
      // Only a presence list can bring somebody new while we wait
      if (this.presenceManager) return this.queueNoApprover(request, channels, strategy, approver)

      await this.publishTimeout(request)
      return null
    }

    try {
      return await this.runOrchestration(request, channels, strategy, availableApprover)
    } finally {
      await this.releaseApprover(availableApprover)
    }
  }

  /** After `dispose()`, a null answer means the process is stopping, not that time ran out. */
  get disposed(): boolean {
    return this.isDisposed
  }

  dispose(): void {
    this.isDisposed = true
    for (const unsub of this.unsubs) {
      unsub()
    }
    this.unsubs = []

    for (const pending of this.pendingNoApprover.values()) {
      clearTimeout(pending.timer)
      pending.resolve(null)
    }
    this.pendingNoApprover.clear()
  }

  // ── Private ──────────────────────────────────────────────────────────

  private async runOrchestration(
    request: ApprovalRequest,
    channels: ChannelConfig[],
    strategy: ApprovalStrategy,
    approver: HumanProfile | undefined,
    quorumApprovers: HumanProfile[] = [],
  ): Promise<ApprovalResponse | null> {
    if (channels.length === 0) {
      await this.publishTimeout(request)
      return null
    }

    let result: ApprovalResponse | null
    let partialApprovals: number | undefined

    if (strategy === 'quorum') {
      const outcome = await this.orchestrateQuorum(
        request,
        channels,
        this.normalizeQuorumConfig(request.quorum),
        quorumApprovers,
      )
      result = outcome.response
      partialApprovals = outcome.partialApprovals
    } else if (!approver) {
      result = null
    } else {
      result =
        strategy === 'parallel'
          ? await this.orchestrateParallel(request, channels, approver)
          : await this.orchestrateSequential(request, channels, approver)
    }

    if (result) {
      await this.bus.publish('bus:APPROVAL_RESOLVED', {
        event: 'APPROVAL_RESOLVED',
        request_id: request.id,
        draft_id: request.draft_id,
        session_id: request.session_id,
        approved: result.approved,
        approver_id: result.approver_id,
        approvers: result.approvers ?? [result.approver_id],
        channel_used: result.channel_used,
        strategy,
        timestamp: Date.now(),
      })

      if (result.approved) {
        await this.bus.publish('bus:ORDER_APPROVED', {
          event: 'ORDER_APPROVED',
          draft_id: request.draft_id,
          session_id: request.session_id,
          approved_by: result.approver_id,
          approvers: result.approvers ?? [result.approver_id],
          channel_used: result.channel_used,
          strategy,
        })
      }
    } else {
      await this.publishTimeout(request, partialApprovals)
    }

    return result
  }

  private async orchestrateWithQuorumRouting(
    request: ApprovalRequest,
    channels: ChannelConfig[],
    fallbackApprover: HumanProfile | undefined,
  ): Promise<ApprovalResponse | null> {
    const quorum = this.normalizeQuorumConfig(request.quorum)
    if (!quorum) {
      await this.publishTimeout(request)
      return null
    }

    const quorumRequest = { ...request, quorum }
    const approvers = await this.resolveQuorumApprovers(quorumRequest, fallbackApprover, quorum)
    if (approvers.length < quorum.required) {
      if (this.presenceManager) {
        return this.queueNoApprover(quorumRequest, channels, 'quorum', fallbackApprover)
      }

      await this.publishTimeout(quorumRequest)
      return null
    }

    this.markApproversBusy(approvers)
    try {
      return await this.runOrchestration(
        quorumRequest,
        channels,
        'quorum',
        fallbackApprover,
        approvers,
      )
    } finally {
      await this.releaseApprovers(approvers)
    }
  }

  private async orchestrateParallel(
    request: ApprovalRequest,
    configs: ChannelConfig[],
    approver: HumanProfile,
  ): Promise<ApprovalResponse | null> {
    const activeChannels: ActiveChannel[] = []

    for (const config of configs) {
      const channel = this.channelRegistry.get(config.type)
      if (channel) {
        activeChannels.push({ channel, config })
      }
    }

    if (activeChannels.length === 0) return null

    const notifiedChannels = (
      await Promise.all(
        activeChannels.map(async (entry) => {
          try {
            await entry.channel.notify(request, approver)
            return entry
          } catch {
            entry.channel.cancel(request.id)
            return null
          }
        }),
      )
    ).filter(isActiveChannel)

    if (notifiedChannels.length === 0) return null

    return this.waitForFirstApprovalResponse(request, notifiedChannels, approver)
  }

  private async orchestrateSequential(
    request: ApprovalRequest,
    configs: ChannelConfig[],
    approver: HumanProfile,
  ): Promise<ApprovalResponse | null> {
    for (const config of configs) {
      const channel = this.channelRegistry.get(config.type)
      if (!channel) continue

      let result: ApprovalResponse | null = null
      try {
        await channel.notify(request, approver)
        result = await this.waitForValidResponse(
          { channel, config },
          request,
          this.acceptFrom(request, approver),
        )
      } catch {
        channel.cancel(request.id)
        continue
      }

      if (result) {
        return result
      }
      // If null (timeout), try next channel
    }

    return null
  }

  private async orchestrateQuorum(
    request: ApprovalRequest,
    configs: ChannelConfig[],
    quorum: QuorumConfig | null | undefined,
    approvers: HumanProfile[],
  ): Promise<QuorumOutcome> {
    if (!quorum) return { response: null, partialApprovals: 0 }

    const assignments = this.buildQuorumAssignments(request, configs, approvers)
    const notifiedAssignments = (
      await Promise.all(
        assignments.map(async (assignment) => {
          try {
            await assignment.channel.notify(assignment.request, assignment.approver)
            return assignment
          } catch {
            assignment.channel.cancel(assignment.request.id)
            return null
          }
        }),
      )
    ).filter(isQuorumAssignment)

    if (notifiedAssignments.length === 0) {
      return { response: null, partialApprovals: 0 }
    }

    return this.waitForQuorumResponses(quorum, notifiedAssignments)
  }

  private async publishTimeout(request: ApprovalRequest, partialApprovals?: number): Promise<void> {
    const event: Record<string, unknown> = {
      event: 'ORDER_APPROVAL_TIMEOUT',
      draft_id: request.draft_id,
      session_id: request.session_id,
      request_id: request.id,
    }

    if (partialApprovals !== undefined) {
      event.partial_approvals = partialApprovals
    }

    if (request.quorum) {
      event.quorum_required = request.quorum.required
    }

    await this.bus.publish('bus:ORDER_APPROVAL_TIMEOUT', event)
  }

  private async waitForFirstApprovalResponse(
    request: ApprovalRequest,
    activeChannels: ActiveChannel[],
    approver: HumanProfile,
  ): Promise<ApprovalResponse | null> {
    const accept = this.acceptFrom(request, approver)

    return new Promise<ApprovalResponse | null>((resolve) => {
      let settled = false
      let pendingCount = activeChannels.length

      const settle = (result: ApprovalResponse | null) => {
        if (settled) return
        settled = true

        for (const { channel } of activeChannels) {
          channel.cancel(request.id)
        }

        resolve(result)
      }

      for (const entry of activeChannels) {
        Promise.resolve()
          .then(() => this.waitForValidResponse(entry, request, accept))
          .then((result) => {
            if (settled) return

            if (result) {
              settle(result)
              return
            }

            pendingCount -= 1
            if (pendingCount === 0) {
              settle(null)
            }
          })
          .catch(() => {
            if (settled) return

            pendingCount -= 1
            if (pendingCount === 0) {
              settle(null)
            }
          })
      }
    })
  }

  private buildQuorumAssignments(
    request: ApprovalRequest,
    configs: ChannelConfig[],
    approvers: HumanProfile[],
  ): QuorumAssignment[] {
    const assignments: QuorumAssignment[] = []

    for (const approver of approvers) {
      for (const config of configs) {
        const channel = this.channelRegistry.get(config.type)
        if (!channel) continue

        assignments.push({
          channel,
          config,
          approver,
          request: {
            ...request,
            id: `${request.id}:quorum:${approver.id}:${config.type}`,
            context: {
              ...request.context,
              quorum_parent_request_id: request.id,
              quorum_approver_id: approver.id,
              expected_approver_id: approver.id,
            },
          },
        })
      }
    }

    return assignments
  }

  private async waitForQuorumResponses(
    quorum: QuorumConfig,
    assignments: QuorumAssignment[],
  ): Promise<QuorumOutcome> {
    return new Promise<QuorumOutcome>((resolve) => {
      let settled = false
      let pendingCount = assignments.length
      const approvedResponses: ApprovalResponse[] = []
      const approvedBy = new Set<string>()
      const rejectOnAnyNo = quorum.reject_on_any_no ?? true

      const settle = (response: ApprovalResponse | null) => {
        if (settled) return
        settled = true

        for (const assignment of assignments) {
          assignment.channel.cancel(assignment.request.id)
        }

        resolve({
          response,
          partialApprovals: approvedBy.size,
        })
      }

      const maybeComplete = () => {
        if (approvedBy.size >= quorum.required) {
          const first = approvedResponses[0]!
          settle({
            approved: true,
            approver_id: first.approver_id,
            approvers: approvedResponses.map((response) => response.approver_id),
            channel_used: first.channel_used,
            timestamp: Date.now(),
          })
          return
        }

        if (pendingCount === 0) {
          settle(null)
        }
      }

      for (const assignment of assignments) {
        Promise.resolve()
          .then(() =>
            this.waitForValidResponse(
              assignment,
              assignment.request,
              this.acceptFrom(assignment.request, assignment.approver),
            ),
          )
          .then((result) => {
            if (settled) return
            pendingCount -= 1

            if (!result) {
              maybeComplete()
              return
            }

            if (!result.approved && rejectOnAnyNo) {
              settle({
                ...result,
                approvers: [result.approver_id],
                timestamp: Date.now(),
              })
              return
            }

            if (result.approved && !approvedBy.has(result.approver_id)) {
              approvedBy.add(result.approver_id)
              approvedResponses.push(result)
            }

            maybeComplete()
          })
          .catch(() => {
            if (settled) return
            pendingCount -= 1
            maybeComplete()
          })
      }

      if (assignments.length === 0) {
        settle(null)
      }
    })
  }

  /**
   * Wait on one channel for an answer that counts.
   *
   * Channels are expected to call `accept` and keep listening when it says no. The answer
   * is checked again here so a channel that ignores it can never approve anything.
   */
  private async waitForValidResponse(
    { channel, config }: ActiveChannel,
    request: ApprovalRequest,
    accept: AcceptResponse,
  ): Promise<ApprovalResponse | null> {
    const response = await channel.waitForResponse(
      request,
      config.timeout_ms ?? this.defaultTimeoutMs,
      accept,
    )
    return response && (await accept(response)) ? response : null
  }

  /** Build the check every answer to this request must pass. */
  private acceptFrom(request: ApprovalRequest, asked: HumanProfile): AcceptResponse {
    return async (response) => {
      const reason = await this.checkApprover(request, response.approver_id, asked)
      if (!reason) return true

      await this.bus.publish('bus:APPROVAL_RESPONSE_REJECTED', {
        event: 'APPROVAL_RESPONSE_REJECTED',
        request_id: request.id,
        session_id: request.session_id,
        approver_id: response.approver_id,
        channel_used: response.channel_used,
        reason,
        timestamp: Date.now(),
      })
      return false
    }
  }

  private async findPerson(id: string, asked?: HumanProfile): Promise<HumanProfile | null> {
    if (this.approverDirectory) return this.approverDirectory.find(id)

    const present = this.presenceManager?.listPresent().find(({ human }) => human.id === id)
    return present?.human ?? (asked?.id === id ? asked : null)
  }

  /** Being present is not enough when there is a directory: it also decides the limits. */
  private async onlyRegistered(present: HumanProfile[]): Promise<HumanProfile[]> {
    if (!this.approverDirectory) return present

    const known = await Promise.all(present.map(({ id }) => this.approverDirectory!.find(id)))
    return known.filter((person) => person !== null)
  }

  /**
   * In a quorum the rule itself says which roles take part, so individual limits do not
   * apply: agreeing between several people is what covers the amount.
   */
  private isEligible(
    person: HumanProfile,
    request: ApprovalRequest,
    quorum: QuorumConfig | null,
  ): boolean {
    const storeId = request.context.store_id
    if (typeof storeId === 'string' && person.store_id && person.store_id !== storeId) return false
    if (!quorum) return canApprove(person, request)

    return (
      person.id !== request.requester_id &&
      quorum.eligible_roles.some((role) => ROLE_RANK[person.role] >= ROLE_RANK[role])
    )
  }

  private async resolveAvailableApprover(
    request: ApprovalRequest,
    fallbackApprover: HumanProfile | undefined,
  ): Promise<HumanProfile | null> {
    let people: HumanProfile[]
    if (this.presenceManager) {
      const storeId =
        typeof request.context.store_id === 'string'
          ? request.context.store_id
          : fallbackApprover?.store_id
      people = await this.onlyRegistered(
        this.presenceManager.getAvailable(request.required_role, storeId),
      )
    } else if (this.approverDirectory) {
      // Ask the lowest role that can say yes, so the owner is not asked for everything
      people = [...(await this.approverDirectory.list())].sort(
        (a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role],
      )
    } else {
      people = fallbackApprover ? [fallbackApprover] : []
    }

    // Looking people up takes a moment, and somebody may have been taken meanwhile
    const approver = people.find(
      (person) =>
        this.isEligible(person, request, null) &&
        this.presenceManager?.getStatus(person.id) !== 'busy',
    )
    if (!approver) return null

    this.presenceManager?.markBusy(approver.id)
    return approver
  }

  private async resolveQuorumApprovers(
    request: ApprovalRequest,
    fallbackApprover: HumanProfile | undefined,
    quorum: QuorumConfig,
  ): Promise<HumanProfile[]> {
    let people: HumanProfile[]
    if (this.presenceManager) {
      const storeId =
        typeof request.context.store_id === 'string'
          ? request.context.store_id
          : fallbackApprover?.store_id
      const available = quorum.eligible_roles.flatMap((role) =>
        this.presenceManager!.getAvailable(role, storeId),
      )
      people = await this.onlyRegistered([
        ...new Map(available.map((person) => [person.id, person])).values(),
      ])
    } else if (this.approverDirectory) {
      people = await this.approverDirectory.list()
    } else {
      people = fallbackApprover ? [fallbackApprover] : []
    }

    return people.filter((person) => this.isEligible(person, request, quorum))
  }

  private normalizeQuorumConfig(quorum: QuorumConfig | undefined): QuorumConfig | null {
    if (!quorum) return null

    const required = Math.floor(quorum.required)
    if (!Number.isFinite(required) || required < 1) return null

    const configuredRoles = Array.isArray(quorum.eligible_roles) ? quorum.eligible_roles : []
    const eligibleRoles = [...new Set(configuredRoles)].filter((role) =>
      Object.prototype.hasOwnProperty.call(ROLE_RANK, role),
    )
    if (eligibleRoles.length === 0) return null

    return {
      required,
      eligible_roles: eligibleRoles,
      reject_on_any_no: quorum.reject_on_any_no ?? true,
    }
  }

  private markApproversBusy(approvers: HumanProfile[]): void {
    for (const approver of approvers) {
      this.presenceManager?.markBusy(approver.id)
    }
  }

  private async releaseApprover(approver: HumanProfile): Promise<void> {
    if (!this.presenceManager) return

    this.presenceManager.markFree(approver.id)
    void this.drainPendingApprovals()
  }

  private async releaseApprovers(approvers: HumanProfile[]): Promise<void> {
    for (const approver of approvers) {
      await this.releaseApprover(approver)
    }
  }

  private async queueNoApprover(
    request: ApprovalRequest,
    channels: ChannelConfig[],
    strategy: ApprovalStrategy,
    fallbackApprover: HumanProfile | undefined,
  ): Promise<ApprovalResponse | null> {
    const queued = new Promise<ApprovalResponse | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingNoApprover.delete(request.id)
        void this.publishTimeout(request)
        resolve(null)
      }, request.timeout_ms)
      if (typeof timer === 'object' && 'unref' in timer) {
        timer.unref()
      }

      this.pendingNoApprover.set(request.id, {
        request,
        channels,
        strategy,
        fallbackApprover,
        timer,
        resolve,
      })
    })

    await this.bus.publish('bus:ORDER_QUEUED_NO_APPROVER', {
      event: 'ORDER_QUEUED_NO_APPROVER',
      request_id: request.id,
      draft_id: request.draft_id,
      session_id: request.session_id,
      required_role: request.required_role,
      quorum_required: request.quorum?.required,
      eligible_roles: request.quorum?.eligible_roles,
      queued_at: Date.now(),
    })

    void this.drainPendingApprovals()

    return queued
  }

  /** Take a request out of the queue. False when it already expired or somebody took it. */
  private unqueue(requestId: string): boolean {
    const pending = this.pendingNoApprover.get(requestId)
    if (!pending) return false

    clearTimeout(pending.timer)
    return this.pendingNoApprover.delete(requestId)
  }

  private async drainPendingApprovals(): Promise<void> {
    if (!this.presenceManager) return

    for (const [requestId, pending] of [...this.pendingNoApprover.entries()]) {
      if (pending.strategy === 'quorum') {
        const quorum = pending.request.quorum
        if (!quorum) {
          this.unqueue(requestId)
          await this.publishTimeout(pending.request)
          pending.resolve(null)
          continue
        }

        const approvers = await this.resolveQuorumApprovers(
          pending.request,
          pending.fallbackApprover,
          quorum,
        )
        if (approvers.length < quorum.required) continue
        if (!this.unqueue(requestId)) continue

        this.markApproversBusy(approvers)
        try {
          const result = await this.runOrchestration(
            pending.request,
            pending.channels,
            pending.strategy,
            pending.fallbackApprover,
            approvers,
          )
          pending.resolve(result)
        } finally {
          await this.releaseApprovers(approvers)
        }
        continue
      }

      const approver = await this.resolveAvailableApprover(
        pending.request,
        pending.fallbackApprover,
      )
      if (!approver) continue
      if (!this.unqueue(requestId)) {
        await this.releaseApprover(approver)
        continue
      }

      try {
        const result = await this.runOrchestration(
          pending.request,
          pending.channels,
          pending.strategy,
          approver,
        )
        pending.resolve(result)
      } finally {
        await this.releaseApprover(approver)
      }
    }
  }
}

function isActiveChannel(entry: ActiveChannel | null): entry is ActiveChannel {
  return entry !== null
}

function isQuorumAssignment(entry: QuorumAssignment | null): entry is QuorumAssignment {
  return entry !== null
}
