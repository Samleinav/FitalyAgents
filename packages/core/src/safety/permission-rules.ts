import type { ApprovalRequest, HumanProfile, HumanRole, SafetyLevel } from './channels/types.js'

export const ROLE_RANK: Record<HumanRole, number> = {
  customer: 0,
  user: 0,
  staff: 1,
  agent: 1,
  cashier: 2,
  operator: 2,
  manager: 3,
  supervisor: 3,
  owner: 4,
}

export interface InvalidInput {
  field: 'amount' | 'percentage'
  message: string
}

/** The field a person's approval limit is compared against, when the action has one. */
function limitedField(action: string): InvalidInput['field'] | null {
  if (action.includes('payment') || action.includes('refund')) return 'amount'
  if (action.includes('discount')) return 'percentage'
  return null
}

/**
 * Find an amount or percentage that cannot be trusted.
 *
 * With `requireLimitedField`, a missing value is also invalid when the permission
 * depends on it: without it nobody can tell whether the action fits a limit.
 */
export function findInvalidInput(
  action: string,
  params: Record<string, unknown>,
  requireLimitedField: boolean,
): InvalidInput | null {
  for (const field of ['amount', 'percentage'] as const) {
    const value = params[field]

    if (value === undefined || value === null) {
      if (requireLimitedField && field === limitedField(action)) {
        return { field, message: `"${field}" is required for ${action}` }
      }
      continue
    }

    if (typeof value !== 'number') {
      return { field, message: `"${field}" must be a number, got ${typeof value}` }
    }
    if (!Number.isFinite(value) || value < 0) {
      return { field, message: `"${field}" must be a finite number of 0 or more` }
    }
  }

  return null
}

/**
 * Whether this person may run the action on their own authority.
 *
 * Payments and refunds need an assigned limit that covers the amount. The limit is the
 * permission: a cashier with `refund_max: 20` may refund up to 20 even if the tool asks
 * for a manager, and a person without the limit may not refund at all.
 */
export function hasPermission(
  person: HumanProfile,
  action: string,
  params: Record<string, unknown>,
  tool: { safety: SafetyLevel; required_role?: HumanRole },
): boolean {
  // SAFE and STAGED tools don't require role checks
  if (tool.safety === 'safe' || tool.safety === 'staged') return true
  if (findInvalidInput(action, params, true)) return false

  // Owner can always do everything
  if (person.role === 'owner') return true

  const limits = person.approval_limits
  const hasRole = ROLE_RANK[person.role] >= ROLE_RANK[tool.required_role ?? 'manager']

  if (action.includes('payment')) return covers(limits.payment_max, params.amount)
  if (action.includes('refund')) return covers(limits.refund_max, params.amount)
  if (action.includes('discount')) {
    return hasRole && covers(limits.discount_max_pct, params.percentage)
  }
  if (action.includes('price_override')) return hasRole && limits.can_override_price === true
  if (action.includes('inventory')) return hasRole && limits.can_adjust_inventory === true

  // PROTECTED tools without specific limit checks → allowed (client confirms)
  return tool.safety === 'protected' || hasRole
}

/** Whether this person may approve a request made by somebody else. */
export function canApprove(person: HumanProfile, request: ApprovalRequest): boolean {
  if (person.id === request.requester_id) return false

  const params =
    request.amount === undefined ? request.params : { ...request.params, amount: request.amount }

  return hasPermission(person, request.action, params ?? {}, {
    safety: 'restricted',
    required_role: request.required_role,
  })
}

function covers(limit: number | undefined, value: unknown): boolean {
  return limit !== undefined && typeof value === 'number' && value <= limit
}
