/**
 * What an agent cannot do, and what happens with what gets approved.
 *
 * Every line shows a case, what happened, and whether it is the expected result. Nothing here
 * calls an LLM or a real system.
 */
import {
  ApprovalOrchestrator,
  InMemoryApprovalStore,
  InMemoryApproverDirectory,
  InMemoryBus,
  InMemoryContextStore,
  InteractionAgent,
  SafetyGuard,
  VoiceApprovalChannel,
  WebhookApprovalChannel,
  type HumanProfile,
  type IApprovalChannel,
  type InteractionToolDef,
  type ToolCallResult,
} from 'fitalyagents'

const WAIT_MS = 150

const people: HumanProfile[] = [
  { id: 'ana', name: 'Ana', role: 'manager', approval_limits: { refund_max: 100_000 } },
  { id: 'leo', name: 'Leo', role: 'cashier', approval_limits: { refund_max: 20 } },
]

const tools: InteractionToolDef[] = [
  { tool_id: 'availability', safety: 'safe' },
  { tool_id: 'booking_create', safety: 'protected', confirm_prompt: '¿Confirmo la reserva?' },
  { tool_id: 'booking_cancel', safety: 'restricted', required_role: 'manager' },
  { tool_id: 'refund_create', safety: 'restricted', required_role: 'manager' },
  // Somebody forgot to say how risky this one is
  { tool_id: 'delete_bookings' } as InteractionToolDef,
]

/** A small hotel: an agent, its approvals, and a list of what really ran. */
function openHotel(channel: 'webhook' | 'voice' = 'webhook', store = new InMemoryApprovalStore()) {
  const bus = new InMemoryBus()
  const ran: string[] = []
  const approverDirectory = new InMemoryApproverDirectory(people)
  const agent = new InteractionAgent({
    bus,
    llm: { async *stream() {} },
    contextStore: new InMemoryContextStore(),
    toolRegistry: new Map(tools.map((tool) => [tool.tool_id, tool])),
    executor: {
      async execute(toolId, input) {
        ran.push(`${toolId} ${JSON.stringify(input)}`)
        return { ok: true }
      },
    },
    safetyGuard: new SafetyGuard({
      toolConfigs: tools
        .filter((tool) => tool.safety)
        .map((tool) => ({
          name: tool.tool_id,
          safety: tool.safety,
          required_role: tool.required_role,
          confirm_prompt: tool.confirm_prompt,
          approval_channels: [{ type: channel, timeout_ms: WAIT_MS }],
        })),
    }),
    approvalOrchestrator: new ApprovalOrchestrator({
      bus,
      channelRegistry: new Map<string, IApprovalChannel>([
        ['webhook', new WebhookApprovalChannel({ bus })],
        ['voice', new VoiceApprovalChannel({ bus })],
      ]),
      approverDirectory,
    }),
    approvalStore: store,
    approverDirectory,
    speculativeCache: {
      get: () => ({
        type: 'tool_result',
        result: 'libre del 10 al 12',
        params: { from: '10', to: '12' },
      }),
      invalidate: () => {},
    },
  })

  const asked: string[] = []
  bus.subscribe('bus:APPROVAL_WEBHOOK_REQUEST', (event) => {
    asked.push((event as { request_id: string }).request_id)
  })

  return {
    agent,
    ran,
    asked,
    answer: (approver_id: string, request_id = asked[0]) =>
      bus.publish('bus:APPROVAL_WEBHOOK_RESPONSE', { request_id, approver_id, approved: true }),
    say: (speaker_id: string, text: string) =>
      bus.publish('bus:SPEECH_FINAL', { session_id: 's', speaker_id, text }),
  }
}

let failures = 0

function check(title: string, happened: string, expected: string): void {
  const ok = happened === expected
  if (!ok) failures += 1
  console.log(`${ok ? '  OK ' : ' MAL '} ${title}`)
  console.log(`       → ${happened}${ok ? '' : `   (se esperaba: ${expected})`}`)
}

const describeResult = (result: ToolCallResult, ran: string[]): string => {
  const what =
    result.type === 'denied'
      ? `negado (${result.reason})`
      : result.type === 'pending_approval'
        ? { executed: 'aprobado', failed: 'falló', rejected: 'rechazado', timeout: 'sin aprobar' }[
            result.status
          ]
        : 'permitido'
  return `${what}, ejecutado ${ran.length} ${ran.length === 1 ? 'vez' : 'veces'}`
}

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

async function main(): Promise<void> {
  // Approval timers do not keep Node alive. Without this it could end half way and look fine.
  process.exitCode = 1
  const keepAlive = setInterval(() => {}, 1_000)

  console.log('\n1. Datos raros y herramientas sin regla')
  for (const [label, input] of [
    ['como texto', { amount: '15000' }],
    ['ausente', {}],
    ['negativo', { amount: -5 }],
  ] as const) {
    const { agent, ran } = openHotel()
    const result = await agent.handleToolCall('refund_create', input, 's', 'cliente')
    check(
      `Un cliente pide un reembolso con el monto ${label}`,
      describeResult(result, ran),
      'negado (invalid_input), ejecutado 0 veces',
    )
  }
  {
    const { agent, ran } = openHotel()
    const result = await agent.handleToolCall('delete_bookings', {}, 's', 'cliente')
    check(
      'El agente llama una herramienta sin regla de seguridad',
      describeResult(result, ran),
      'negado (no_safety_rule), ejecutado 0 veces',
    )
  }

  console.log('\n2. Límites de cada persona')
  for (const [amount, expected] of [
    [20, 'permitido, ejecutado 1 vez'],
    [21, 'sin aprobar, ejecutado 0 veces'],
  ] as const) {
    const { agent, ran } = openHotel()
    const result = await agent.handleToolCall('refund_create', { amount }, 's', 'leo')
    check(
      `Leo, cajero con límite de 20, reembolsa ${amount}`,
      describeResult(result, ran),
      expected,
    )
  }

  console.log('\n3. Quién puede aprobar')
  {
    const { agent, ran, say } = openHotel('voice')
    const pending = agent.handleToolCall('refund_create', { amount: 90_000 }, 's', 'cliente')
    await tick()
    await say('cliente', 'es que necesito mi dinero')
    await say('cliente', 'sí')
    check(
      'El cliente intenta aprobar su propio reembolso de 90,000',
      describeResult(await pending, ran),
      'sin aprobar, ejecutado 0 veces',
    )
  }
  {
    const { agent, ran, answer } = openHotel()
    const pending = agent.handleToolCall('refund_create', { amount: 90 }, 's', 'cliente')
    await tick()
    await answer('un_desconocido')
    await answer('leo')
    check(
      'Contestan un desconocido y Leo, que no llega a ese monto',
      describeResult(await pending, ran),
      'sin aprobar, ejecutado 0 veces',
    )
  }
  for (const [text, expected] of [
    ['No es posible', 'sin aprobar, ejecutado 0 veces'],
    ['necesito pensarlo', 'sin aprobar, ejecutado 0 veces'],
    ['no, gracias', 'rechazado, ejecutado 0 veces'],
    ['sí, dale', 'aprobado, ejecutado 1 vez'],
  ] as const) {
    const { agent, ran, say } = openHotel('voice')
    const pending = agent.handleToolCall('booking_cancel', { booking: 'R-77' }, 's', 'cliente')
    await tick()
    await say('ana', text)
    check(`Ana, la gerente, contesta "${text}"`, describeResult(await pending, ran), expected)
  }

  console.log('\n4. Ejecutar lo aprobado')
  {
    const { agent, ran, asked, answer } = openHotel()
    const small = agent.handleToolCall('refund_create', { amount: 100 }, 's1', 'cliente')
    const large = agent.handleToolCall('refund_create', { amount: 90_000 }, 's2', 'otro_cliente')
    await tick()
    await answer('ana', asked[0])
    await answer('ana', asked[0])
    await Promise.all([small, large])
    check(
      'Hay dos solicitudes a la vez y Ana aprueba dos veces la de 100',
      ran.join(' + '),
      'refund_create {"amount":100}',
    )
  }
  {
    const store = new InMemoryApprovalStore()
    const before = openHotel('webhook', store)
    void before.agent.handleToolCall('booking_cancel', { booking: 'R-77' }, 's', 'cliente')
    await tick()
    const after = openHotel('webhook', store) // the process restarts with the same store
    await after.agent.resumePendingApprovals()
    await tick()
    await after.answer('ana')
    await tick()
    check(
      'El sistema se reinicia y Ana aprueba después',
      after.ran.join(' + '),
      'booking_cancel {"booking":"R-77"}',
    )
  }

  console.log('\n5. Confirmaciones y consultas adelantadas')
  {
    const { agent, ran } = openHotel()
    await agent.handleToolCall('booking_create', { nights: 2 }, 's', 'cliente')
    const other = await agent.handleProtectedConfirm('s', 'sí', 'otra_persona')
    const same = await agent.handleProtectedConfirm('s', 'sí, dale', 'cliente')
    check(
      'Otra persona dice "sí", y luego el cliente dice "sí, dale"',
      `${other.type}, ${same.type}, ejecutado ${ran.length} vez`,
      'not_requester, executed, ejecutado 1 vez',
    )
  }
  {
    const { agent } = openHotel()
    const same = await agent.handleToolCall('availability', { from: '10', to: '12' }, 's')
    const other = await agent.handleToolCall('availability', { from: '20', to: '22' }, 's')
    check(
      'Se adelantó la consulta del 10 al 12, y se piden esas fechas y luego otras',
      `${same.type}, ${other.type}`,
      'cached, executed',
    )
  }

  console.log(failures === 0 ? '\nTodo como se esperaba.\n' : `\n${failures} casos salieron mal.\n`)
  clearInterval(keepAlive)
  process.exitCode = failures === 0 ? 0 : 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
