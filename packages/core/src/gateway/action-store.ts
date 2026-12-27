import type { HumanRole } from '../safety/channels/types.js'

/** Who asks for something, as the channel knows them. */
export interface Actor {
  id: string
  /** True only when the channel proved it is them. Otherwise they are a customer. */
  verified: boolean
}

export interface ActionRequest {
  tool: string
  params: Record<string, unknown>
  actor: Actor
  session_id: string
  /** One per action. Sending it again returns the same answer and runs nothing. */
  request_key: string
}

export type DenialReason =
  | 'no_safety_rule'
  | 'invalid_input'
  | 'not_possible'
  | 'no_approver'
  | 'rejected'
  | 'cancelled'
  | 'replaced'
  | 'expired'
  | 'key_reused'

export type ActionDecision =
  | { decision: 'executed'; result: unknown }
  | { decision: 'failed'; error: string }
  | { decision: 'needs_confirmation'; prompt: string; expires_at: number }
  | { decision: 'needs_approval'; approval_id: string; required_role: HumanRole }
  | { decision: 'denied'; reason: DenialReason; message: string; field?: string }
  | { decision: 'in_progress' }
  /** Cut off half way. It may or may not have happened, and it is never repeated. */
  | { decision: 'needs_review' }

/**
 * ```
 * waiting_confirmation ──► executing ──► closed
 *          │                  ▲  └─────► needs_review
 *          └──► waiting_approval ──────► closed
 * ```
 */
export type ActionState =
  | 'waiting_confirmation'
  | 'waiting_approval'
  | 'executing'
  | 'closed'
  | 'needs_review'

export interface ActionRecord {
  request: ActionRequest
  state: ActionState
  decision: ActionDecision
  created_at: number
}

/** Every action and its answer. Implement it over a database to survive a restart. */
export interface IActionStore {
  /** Returns false, and saves nothing, when the key was already used. */
  add(record: ActionRecord): boolean | Promise<boolean>
  get(request_key: string): ActionRecord | null | Promise<ActionRecord | null>
  /** Must be atomic: only one caller can move a record out of `from`. */
  transition(
    request_key: string,
    from: ActionState,
    to: ActionState,
    decision: ActionDecision,
  ): boolean | Promise<boolean>
  listByState(state: ActionState): ActionRecord[] | Promise<ActionRecord[]>
}

/** Forgets everything when the process ends. For tests and prototypes. */
export class InMemoryActionStore implements IActionStore {
  private readonly records = new Map<string, ActionRecord>()

  add(record: ActionRecord): boolean {
    const { request_key } = record.request
    if (this.records.has(request_key)) return false

    this.records.set(request_key, record)
    return true
  }

  get(request_key: string): ActionRecord | null {
    return this.records.get(request_key) ?? null
  }

  transition(
    request_key: string,
    from: ActionState,
    to: ActionState,
    decision: ActionDecision,
  ): boolean {
    const record = this.records.get(request_key)
    if (record?.state !== from) return false

    this.records.set(request_key, { ...record, state: to, decision })
    return true
  }

  listByState(state: ActionState): ActionRecord[] {
    return [...this.records.values()].filter((record) => record.state === state)
  }
}
