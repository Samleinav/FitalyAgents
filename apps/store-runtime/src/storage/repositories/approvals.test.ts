import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ApprovalOrchestrator,
  InMemoryBus,
  InMemoryContextStore,
  InteractionAgent,
  SafetyGuard,
  WebhookApprovalChannel,
} from 'fitalyagents'
import { buildApproverDirectory } from '../../bootstrap/approver-directory.js'
import { ApprovalRepository, EmployeeRepository } from './index.js'
import {
  cleanupTempDir,
  closeTestDb,
  createTempDbPath,
  createTempDir,
  ensureDb,
} from '../../../test/helpers.js'

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

/** The approval path over the real database, with its foreign keys on. */
function start(dbPath: string, execute = vi.fn(async () => ({ text: 'Reembolso hecho.' }))) {
  const db = ensureDb(dbPath)
  const bus = new InMemoryBus()
  const approvals = new ApprovalRepository(db)
  const employees = new EmployeeRepository(db)
  employees.upsert({
    id: 'mgr',
    name: 'Ana',
    role: 'manager',
    approval_limits: { refund_max: 100 },
  })
  const approverDirectory = buildApproverDirectory(employees, 'store-test')
  const refund = {
    tool_id: 'refund_create',
    safety: 'restricted' as const,
    required_role: 'manager' as const,
  }
  const agent = new InteractionAgent({
    bus,
    llm: { async *stream() {} },
    contextStore: new InMemoryContextStore(),
    toolRegistry: new Map([[refund.tool_id, refund]]),
    executor: { execute },
    safetyGuard: new SafetyGuard({
      toolConfigs: [
        {
          name: refund.tool_id,
          safety: 'restricted',
          required_role: 'manager',
          approval_channels: [{ type: 'webhook', timeout_ms: 5_000 }],
        },
      ],
    }),
    approvalOrchestrator: new ApprovalOrchestrator({
      bus,
      channelRegistry: new Map([['webhook', new WebhookApprovalChannel({ bus })]]),
      approverDirectory,
    }),
    approvalStore: approvals,
    approverDirectory,
  })
  const asked: Array<{ request_id: string; params?: unknown }> = []
  bus.subscribe('bus:APPROVAL_WEBHOOK_REQUEST', (event) => {
    asked.push(event as { request_id: string })
  })
  const approve = (request_id: string) =>
    bus.publish('bus:APPROVAL_WEBHOOK_RESPONSE', { request_id, approved: true, approver_id: 'mgr' })

  return { agent, approvals, asked, approve, execute }
}

describe('ApprovalRepository', () => {
  let dir: string
  let dbPath: string

  beforeEach(async () => {
    dir = await createTempDir()
    dbPath = createTempDbPath(dir)
  })

  afterEach(async () => {
    closeTestDb(dbPath)
    await cleanupTempDir(dir)
  })

  it('runs an approved refund that has no draft behind it', async () => {
    const { agent, approvals, asked, approve, execute } = start(dbPath)

    const pending = agent.handleToolCall('refund_create', { amount: 90, order_id: 'o1' }, 's', 'c1')
    await settle()
    expect(approvals.get(asked[0]!.request_id)?.state).toBe('pending')
    await approve(asked[0]!.request_id)

    expect(await pending).toMatchObject({ status: 'executed' })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(approvals.get(asked[0]!.request_id)).toMatchObject({
      state: 'executed',
      approvers: ['mgr'],
    })
  })

  it('keeps a pending approval through a restart and runs it once', async () => {
    const before = start(dbPath)
    void before.agent.handleToolCall('refund_create', { amount: 90, order_id: 'o1' }, 's', 'c1')
    await settle()
    const id = before.asked[0]!.request_id
    closeTestDb(dbPath)

    const after = start(dbPath)
    expect(await after.agent.resumePendingApprovals()).toMatchObject({ resumed: 1 })
    await settle()
    expect(after.asked[0]).toMatchObject({
      request_id: id,
      params: { amount: 90, order_id: 'o1' },
    })
    await after.approve(id)
    await after.approve(id)
    await settle()

    expect(before.execute).not.toHaveBeenCalled()
    expect(after.execute).toHaveBeenCalledTimes(1)
    expect(after.approvals.get(id)?.state).toBe('executed')
  })

  it('closes the requests that the previous table left open', () => {
    const db = new Database(':memory:')
    const migration = (name: string) =>
      db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'))
    migration('001_initial.sql')
    const insert = db.prepare(
      `INSERT INTO approval_requests (id, session_id, action, required_role, status, context, timeout_ms, created_at)
       VALUES (?, 's', 'refund_create', 'manager', ?, '{"tool_input":{"amount":5}}', 60000, 1)`,
    )
    for (const status of ['pending', 'queued', 'approved']) insert.run(status, status)

    migration('002_approvals_resume.sql')

    const approvals = new ApprovalRepository(db)
    expect(approvals.get('pending')?.state).toBe('timeout')
    expect(approvals.get('queued')?.state).toBe('timeout')
    // Approved before the change: running it now, long after, would be a surprise
    expect(approvals.get('approved')?.state).toBe('needs_review')
    expect(approvals.listOpen()).toEqual([])
    expect(approvals.get('pending')?.request.context).toEqual({ tool_input: { amount: 5 } })
    db.close()
  })

  it('lets a single caller move an approval forward', async () => {
    const { agent, approvals, asked } = start(dbPath)
    void agent.handleToolCall('refund_create', { amount: 90, order_id: 'o1' }, 's', 'c1')
    await settle()
    const id = asked[0]!.request_id

    expect(approvals.transition(id, 'pending', 'approved', { approvers: ['mgr'] })).toBe(true)
    expect(approvals.transition(id, 'pending', 'approved', { approvers: ['otro'] })).toBe(false)
    expect(approvals.get(id)?.approvers).toEqual(['mgr'])
    expect(approvals.listOpen()).toHaveLength(1)
  })
})
