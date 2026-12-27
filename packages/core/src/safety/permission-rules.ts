import type {
  ActionLimit,
  ApprovalRequest,
  HumanProfile,
  HumanRole,
  SafetyLevel,
} from './channels/types.js'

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
  field: string
  message: string
}

/** The limit of tools that do not declare one, guessed from their name. */
function limitFromName(action: string): ActionLimit | undefined {
  if (action.includes('payment')) return { field: 'amount', max: 'payment_max' }
  if (action.includes('refund')) return { field: 'amount', max: 'refund_max' }
  if (action.includes('discount')) return { field: 'percentage', max: 'discount_max_pct' }
  return undefined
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
  limit: ActionLimit | undefined = limitFromName(action),
): InvalidInput | null {
  for (const field of new Set(['amount', 'percentage', ...(limit ? [limit.field] : [])])) {
    const value = params[field]

    if (value === undefined || value === null) {
      if (requireLimitedField && field === limit?.field) {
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
  tool: { safety: SafetyLevel; required_role?: HumanRole; limit?: ActionLimit },
): boolean {
  // SAFE and STAGED tools don't require role checks
  if (tool.safety === 'safe' || tool.safety === 'staged') return true
  if (findInvalidInput(action, params, true, tool.limit)) return false

  // Owner can always do everything
  if (person.role === 'owner') return true

  const limits = person.approval_limits
  const hasRole = ROLE_RANK[person.role] >= ROLE_RANK[tool.required_role ?? 'manager']

  if (tool.limit) return covers(limits[tool.limit.max], params[tool.limit.field])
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
    limit: request.limit,
  })
}

function covers(limit: number | undefined, value: unknown): boolean {
  return limit !== undefined && typeof value === 'number' && value <= limit
}
