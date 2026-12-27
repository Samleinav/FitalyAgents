import { describe, expect, it, vi } from 'vitest'
import {
  ApprovalOrchestrator,
  InMemoryBus,
  InMemoryPresenceManager,
  InMemorySessionManager,
} from 'fitalyagents'
import { buildApproverDirectory } from '../bootstrap/approver-directory.js'
import { buildHttpServer } from './server.js'
import {
  ApprovalRepository,
  EmployeeRepository,
  SessionRepository,
} from '../storage/repositories/index.js'
import {
  cleanupTempDir,
  closeTestDb,
  createBaseConfig,
  createTempDbPath,
  createTempDir,
  ensureDb,
} from '../../test/helpers.js'

describe('HTTP server', () => {
  it('returns health without requiring auth', async () => {
    const { server, dbPath, dir } = await createServerHarness()

    try {
      const response = await server.inject({
        method: 'GET',
        url: '/health',
      })

      expect(response.statusCode).toBe(200)
      expect(response.json()).toMatchObject({
        status: 'ok',
        store_id: 'store-test',
      })
    } finally {
      await server.close()
      closeTestDb(dbPath)
      await cleanupTempDir(dir)
    }
  })

  it('protects admin endpoints when the secret is missing', async () => {
    vi.unstubAllEnvs()
    const { server, dbPath, dir } = await createServerHarness()

    try {
      const response = await server.inject({
        method: 'POST',
        url: '/presence/checkin',
        payload: { human_id: 'mgr-1', role: 'manager' },
      })

      expect(response.statusCode).toBe(503)
      expect(response.json().error).toMatch(/STORE_ADMIN_SECRET/)
    } finally {
      await server.close()
      closeTestDb(dbPath)
      await cleanupTempDir(dir)
      vi.unstubAllEnvs()
    }
  })

  it('accepts authorized presence checkins and updates presence state', async () => {
    vi.stubEnv('STORE_ADMIN_SECRET', 'secret-123')
    const { server, dbPath, dir, presenceManager } = await createServerHarness()
    presenceManager.start()

    try {
      const response = await server.inject({
        method: 'POST',
        url: '/presence/checkin',
        headers: {
          authorization: 'Bearer secret-123',
        },
        payload: {
          human_id: 'mgr-1',
          role: 'manager',
          name: 'Manager One',
        },
      })

      expect(response.statusCode).toBe(200)
      expect(presenceManager.getStatus('mgr-1')).toBe('available')
    } finally {
      await server.close()
      closeTestDb(dbPath)
      await cleanupTempDir(dir)
      vi.unstubAllEnvs()
    }
  })

  it('only accepts approval answers from employees who may give them', async () => {
    vi.stubEnv('WEBHOOK_AUTH_TOKEN', 'token-123')
    const { server, dbPath, dir, bus, approvals, employees } = await createServerHarness()
    const published: unknown[] = []
    bus.subscribe('bus:APPROVAL_WEBHOOK_RESPONSE', (event) => {
      published.push(event)
    })
    employees.upsert({
      id: 'mgr',
      name: 'Ana',
      role: 'manager',
      approval_limits: { refund_max: 100 },
    })
    employees.upsert({ id: 'cash', name: 'Leo', role: 'cashier', approval_limits: {} })
    approvals.save({
      request: {
        id: 'a-1',
        draft_id: 'd-1',
        action: 'refund_create',
        amount: 90,
        params: { amount: 90 },
        session_id: 's',
        required_role: 'manager',
        context: {},
        timeout_ms: 60_000,
      },
      channels: [],
      strategy: 'parallel',
      state: 'pending',
      created_at: 1,
      expires_at: 2,
      approvers: [],
    })
    const respond = async (approver_id: string, request_id = 'a-1') =>
      (
        await server.inject({
          method: 'POST',
          url: '/approvals/respond',
          headers: { authorization: 'Bearer token-123' },
          payload: { request_id, approver_id, approved: true },
        })
      ).statusCode

    try {
      expect(await respond('cualquiera')).toBe(403)
      expect(await respond('cash')).toBe(403)
      expect(await respond('mgr', 'otra')).toBe(404)
      expect(published).toHaveLength(0)

      expect(await respond('mgr')).toBe(200)
      expect(published).toHaveLength(1)

      approvals.transition('a-1', 'pending', 'approved')
      expect(await respond('mgr')).toBe(409)
    } finally {
      await server.close()
      closeTestDb(dbPath)
      await cleanupTempDir(dir)
      vi.unstubAllEnvs()
    }
  })
})

async function createServerHarness() {
  const dir = await createTempDir()
  const dbPath = createTempDbPath(dir)
  const db = ensureDb(dbPath)
  const bus = new InMemoryBus()
  const presenceManager = new InMemoryPresenceManager({ bus })
  const sessionManager = new InMemorySessionManager()
  const approvals = new ApprovalRepository(db)
  const employees = new EmployeeRepository(db)

  const server = buildHttpServer({
    config: {
      ...createBaseConfig(),
      storage: { sqlite_path: dbPath },
    },
    bus,
    presenceManager,
    sessionManager,
    approvalOrchestrator: new ApprovalOrchestrator({
      bus,
      channelRegistry: new Map(),
      approverDirectory: buildApproverDirectory(employees, 'store-test'),
    }),
    repositories: {
      approvals,
      employees,
      sessions: new SessionRepository(db),
    },
    readiness: {
      isReady: () => true,
    },
    agentCount: 3,
  })

  return {
    server,
    dbPath,
    dir,
    presenceManager,
    bus,
    approvals,
    employees,
  }
}
