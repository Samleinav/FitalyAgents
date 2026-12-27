import type { ApprovalRequest, ApprovalStrategy, ChannelConfig } from './channels/types.js'

/**
 * ```
 * pending ──► approved ──► executing ──► executed
 *    │                         ├──► failed
 *    ├──► rejected             └──► needs_review   (cut off half way or too late, never run)
 *    └──► timeout
 * ```
 */
export type ApprovalState =
  | 'pending'
  | 'approved'
  | 'executing'
  | 'executed'
  | 'failed'
  | 'rejected'
  | 'timeout'
  | 'needs_review'

export interface StoredApproval {
  request: ApprovalRequest
  channels: ChannelConfig[]
  strategy: ApprovalStrategy
  state: ApprovalState
  created_at: number
  expires_at: number
  approvers: string[]
  error?: string
}

/**
 * Where restricted actions are remembered. Implement it over a database so they survive
 * a restart; Core does not choose one.
 */
export interface IApprovalStore {
  save(approval: StoredApproval): void | Promise<void>
  /**
   * Move from one state to another, only if it is still in `from`.
   *
   * Must be atomic: it returns true to a single caller. That is what stops an action
   * from running twice.
   */
  transition(
    id: string,
    from: ApprovalState,
    to: ApprovalState,
    changes?: { approvers?: string[]; error?: string },
  ): boolean | Promise<boolean>
  /** Everything pending, approved or executing. */
  listOpen(): StoredApproval[] | Promise<StoredApproval[]>
}

/** Forgets everything when the process ends. For tests and prototypes. */
export class InMemoryApprovalStore implements IApprovalStore {
  private readonly approvals = new Map<string, StoredApproval>()

  save(approval: StoredApproval): void {
    this.approvals.set(approval.request.id, approval)
  }

  get(id: string): StoredApproval | null {
    return this.approvals.get(id) ?? null
  }

  transition(
    id: string,
    from: ApprovalState,
    to: ApprovalState,
    changes: { approvers?: string[]; error?: string } = {},
  ): boolean {
    const approval = this.approvals.get(id)
    if (approval?.state !== from) return false

    Object.assign(approval, changes, { state: to })
    return true
  }

  listOpen(): StoredApproval[] {
    return [...this.approvals.values()].filter(({ state }) =>
      ['pending', 'approved', 'executing'].includes(state),
    )
  }
}
