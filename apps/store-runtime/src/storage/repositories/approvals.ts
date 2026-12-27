import type Database from 'better-sqlite3'
import type { ApprovalRequest, ApprovalState, IApprovalStore, StoredApproval } from 'fitalyagents'
import { parseJson, stringifyJson } from './utils.js'

const OPEN_STATES: ApprovalState[] = ['pending', 'approved', 'executing']

/** Restricted actions in SQLite, so they survive a restart. */
export class ApprovalRepository implements IApprovalStore {
  constructor(private readonly db: Database.Database) {}

  save(approval: StoredApproval): void {
    const { request } = approval
    this.db
      .prepare(
        `
          INSERT INTO approval_requests (
            id, session_id, action, required_role, strategy, status, approvers, request,
            channels, created_at, expires_at
          )
          VALUES (
            @id, @session_id, @action, @required_role, @strategy, @status, @approvers, @request,
            @channels, @created_at, @expires_at
          )
        `,
      )
      .run({
        id: request.id,
        session_id: request.session_id,
        action: request.action,
        required_role: request.required_role,
        strategy: approval.strategy,
        status: approval.state,
        approvers: stringifyJson(approval.approvers),
        request: stringifyJson(request),
        channels: stringifyJson(approval.channels),
        created_at: approval.created_at,
        expires_at: approval.expires_at,
      })
  }

  /** The state is checked and changed in one statement, so only one caller gets true. */
  transition(
    id: string,
    from: ApprovalState,
    to: ApprovalState,
    changes: { approvers?: string[]; error?: string } = {},
  ): boolean {
    const { changes: rows } = this.db
      .prepare(
        `
          UPDATE approval_requests
          SET status = @to,
              approvers = COALESCE(@approvers, approvers),
              error = COALESCE(@error, error),
              resolved_at = COALESCE(resolved_at, @resolved_at)
          WHERE id = @id AND status = @from
        `,
      )
      .run({
        id,
        from,
        to,
        approvers: changes.approvers ? stringifyJson(changes.approvers) : null,
        error: changes.error ?? null,
        resolved_at: OPEN_STATES.includes(to) ? null : Date.now(),
      })
    return rows === 1
  }

  get(id: string): StoredApproval | null {
    const row = this.db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined

    return row ? mapApproval(row) : null
  }

  listOpen(): StoredApproval[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM approval_requests WHERE status IN (${OPEN_STATES.map(() => '?').join(', ')})
         ORDER BY created_at ASC`,
      )
      .all(...OPEN_STATES) as Array<Record<string, unknown>>

    return rows.map(mapApproval)
  }
}

function mapApproval(row: Record<string, unknown>): StoredApproval {
  return {
    // Not parseJson: running an action with half of its data is worse than failing
    request: JSON.parse(String(row.request)) as ApprovalRequest,
    channels: parseJson(String(row.channels), []),
    strategy: String(row.strategy) as StoredApproval['strategy'],
    state: String(row.status) as ApprovalState,
    created_at: Number(row.created_at),
    expires_at: Number(row.expires_at),
    approvers: parseJson(String(row.approvers), []),
    error: row.error == null ? undefined : String(row.error),
  }
}
