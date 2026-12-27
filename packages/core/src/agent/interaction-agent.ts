import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { IEventBus, ResponseEndEvent } from '../types/index.js'
import type { IContextStore } from '../context/types.js'
import { defaultLimits } from '../safety/safety-guard.js'
import type { SafetyGuard } from '../safety/safety-guard.js'
import type { InMemoryDraftStore } from '../safety/draft-store.js'
import type { ApprovalOrchestrator } from '../safety/approval-orchestrator.js'
import { InMemoryApprovalStore } from '../safety/approval-store.js'
import type { IApprovalStore } from '../safety/approval-store.js'
import type { IApproverDirectory } from '../safety/approver-directory.js'
import { readYesNo } from '../safety/affirmation.js'
import { findInvalidInput } from '../safety/permission-rules.js'
import { RestrictedActionRunner } from '../safety/restricted-action-runner.js'
import type { RestrictedOutcome, ResumeSummary } from '../safety/restricted-action-runner.js'
import type {
  HumanProfile,
  HumanRole,
  ApprovalRequest,
  ApprovalResponse,
  ChannelConfig,
  SafetyDecision,
  ApprovalStrategy,
  QuorumConfig,
} from '../safety/channels/types.js'
import type { ITracer, ITrace } from '../tracing/types.js'
import { NoopTracer } from '../tracing/noop-tracer.js'

// ── LLM Streaming Interface ──────────────────────────────────────────────────

/**
 * A single chunk from the LLM stream.
 */
export type LLMStreamChunk =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'end'; stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' }

/**
 * Minimal streaming LLM interface. Any provider (Claude, OpenAI, etc.)
 * can be adapted to this.
 */
export interface IStreamingLLM {
  stream(params: {
    system: string
    messages: Array<{ role: 'user' | 'assistant' | 'tool'; content: string; tool_call_id?: string }>
    tools?: Array<{ name: string; description?: string; input_schema?: unknown }>
  }): AsyncIterable<LLMStreamChunk>
}

// ── Tool Definition (minimal for interaction agent) ──────────────────────────

export interface InteractionToolDef {
  tool_id: string
  description?: string
  safety: 'safe' | 'staged' | 'protected' | 'restricted'
  required_role?: HumanRole
  confirm_prompt?: string
  quorum?: QuorumConfig
  input_schema?: unknown
}

// ── Tool Executor Interface ──────────────────────────────────────────────────

/** Where an approved action comes from. Only set for restricted tools. */
export interface ToolExecutionContext {
  session_id: string
  speaker_id?: string
  /** The same for every attempt at this action. Use it to avoid doing it twice. */
  request_key: string
}

export interface IToolExecutor {
  execute(toolId: string, input: unknown, context?: ToolExecutionContext): Promise<unknown>
}

// ── Speculative Cache Interface (decoupled from dispatcher) ──────────────────

export interface ISpeculativeCache {
  get(
    sessionId: string,
    intentId: string,
  ): {
    type: string
    result?: unknown
    draftId?: string
    /** The data it was prepared with. Without it the entry is never reused. */
    params?: unknown
  } | null
  invalidate(sessionId: string): void
}

// ── Tool Call Result types ───────────────────────────────────────────────────

export type ToolCallResult =
  | { type: 'executed'; toolId: string; result: unknown }
  | { type: 'cached'; toolId: string; result: unknown }
  | { type: 'draft_ready'; toolId: string; draftId: string; needs_confirmation: true }
  | { type: 'needs_confirmation'; toolId: string; prompt: string }
  | {
      type: 'pending_approval'
      toolId: string
      approved: boolean | null
      response: ApprovalResponse | null
      /** What happened in the end. An approved action has already run. */
      status: 'executed' | 'failed' | 'rejected' | 'timeout'
      result?: unknown
      error?: string
    }
  | {
      type: 'denied'
      toolId: string
      reason: 'invalid_input' | 'no_safety_rule' | 'no_approver'
      message: string
      field?: string
    }
  | { type: 'error'; toolId: string; error: string }

// ── Draft Flow types ─────────────────────────────────────────────────────────

export type DraftUserIntent = 'confirm' | 'modify' | 'cancel' | 'unknown'

export type DraftFlowResult =
  | { type: 'confirmed'; draftId: string }
  | { type: 'modified'; draftId: string; changes: Record<string, unknown> }
  | { type: 'cancelled'; draftId: string }
  | { type: 'no_draft'; sessionId: string }
  | { type: 'not_requester'; draftId: string }
  | { type: 'unknown_intent'; text: string }

export type ProtectedConfirmResult =
  | { type: 'executed'; toolId: string; result: unknown }
  | { type: 'denied'; toolId: string }
  | { type: 'no_pending'; sessionId: string }
  | { type: 'not_requester'; toolId: string }
  | { type: 'error'; toolId: string; error: string }

// ── Intent detection patterns (Spanish / English voice) ──────────────────────
// Yes and no are read by `readYesNo`.

const MODIFY_KEYWORDS =
  /^(mejor|cambia|cambiar|quiero|pero|en vez|en lugar|modify|change|update|actualiza|diferente)/i

// ── InteractionAgent ─────────────────────────────────────────────────────────

export interface InteractionAgentDeps {
  bus: IEventBus
  llm: IStreamingLLM
  contextStore: IContextStore
  toolRegistry: Map<string, InteractionToolDef>
  executor: IToolExecutor
  safetyGuard: SafetyGuard
  draftStore?: InMemoryDraftStore
  approvalOrchestrator?: ApprovalOrchestrator
  /** Where restricted actions are remembered. Defaults to memory: a restart loses them. */
  approvalStore?: IApprovalStore
  /**
   * Registered people. With it, a speaker's role and limits come from here and anybody
   * else is a customer. Without it, the role that arrives with the message is trusted.
   */
  approverDirectory?: IApproverDirectory
  speculativeCache?: ISpeculativeCache
  ttsCallback?: (text: string, sessionId: string) => void
  systemPrompt?: string
  /** Optional observability tracer. Defaults to NoopTracer. */
  tracer?: ITracer
}

/**
 * InteractionAgent — the LLM-powered brain of the system.
 *
 * Receives SPEECH_FINAL events, builds context, streams LLM response,
 * handles tool calls through the safety pipeline, and streams TTS output.
 *
 * @example
 * ```typescript
 * const agent = new InteractionAgent({
 *   bus,
 *   llm: myStreamingLLM,
 *   contextStore,
 *   toolRegistry,
 *   executor,
 *   safetyGuard,
 *   ttsCallback: (text, sessionId) => console.log(`[${sessionId}] ${text}`),
 * })
 *
 * const result = await agent.handleSpeechFinal({
 *   session_id: 'session-1',
 *   text: 'busco tenis nike',
 *   speaker_id: 'customer_1',
 * })
 * ```
 */
export class InteractionAgent {
  private readonly bus: IEventBus
  private readonly llm: IStreamingLLM
  private readonly contextStore: IContextStore
  private readonly toolRegistry: Map<string, InteractionToolDef>
  private readonly executor: IToolExecutor
  private readonly safetyGuard: SafetyGuard
  private readonly draftStore?: InMemoryDraftStore
  private readonly approverDirectory?: IApproverDirectory
  private readonly restrictedActions?: RestrictedActionRunner
  private readonly speculativeCache?: ISpeculativeCache
  private readonly ttsCallback: (text: string, sessionId: string) => void
  private readonly systemPrompt: string
  private readonly tracer: ITracer
  private turnSequence = 0

  /**
   * Tracks PROTECTED tools waiting for client confirmation.
   * Key: sessionId, Value: the tool, its input and who asked for it
   */
  private readonly pendingConfirmations = new Map<
    string,
    {
      toolDef: InteractionToolDef
      input: unknown
      speakerId?: string
    }
  >()

  /**
   * Tracks paused sessions (StaffAgent override).
   * Key: sessionId, Value: staff_id that paused it.
   */
  private readonly pausedSessions = new Map<string, string>()

  constructor(deps: InteractionAgentDeps) {
    this.bus = deps.bus
    this.llm = deps.llm
    this.contextStore = deps.contextStore
    this.toolRegistry = deps.toolRegistry
    this.executor = deps.executor
    this.safetyGuard = deps.safetyGuard
    this.draftStore = deps.draftStore
    this.approverDirectory = deps.approverDirectory
    if (deps.approvalOrchestrator) {
      this.restrictedActions = new RestrictedActionRunner({
        bus: deps.bus,
        orchestrator: deps.approvalOrchestrator,
        store: deps.approvalStore ?? new InMemoryApprovalStore(),
        execute: (request) =>
          this.executor.execute(request.action, request.params ?? {}, {
            session_id: request.session_id,
            speaker_id: request.requester_id,
            request_key: request.id,
          }),
      })
    }
    this.speculativeCache = deps.speculativeCache
    this.ttsCallback = deps.ttsCallback ?? (() => {})
    this.systemPrompt = deps.systemPrompt ?? 'You are a helpful voice assistant.'
    this.tracer = deps.tracer ?? new NoopTracer()
  }

  /**
   * Handle a SPEECH_FINAL event — the main entry point.
   *
   * Flow:
   * 1. Build context from the context store
   * 2. Stream LLM response
   * 3. For text chunks → TTS callback (streaming)
   * 4. For tool_call chunks → route through safety pipeline
   * 5. Publish results
   */
  async handleSpeechFinal(event: {
    session_id: string
    text: string
    speaker_id?: string
    role?: HumanRole | null
  }): Promise<{
    textChunks: string[]
    toolResults: ToolCallResult[]
    traceId: string
  }> {
    const { session_id, text, speaker_id, role } = event

    // ── PAUSE check: if session is paused by StaffAgent, return early ────────
    if (this.pausedSessions.has(session_id)) {
      return { textChunks: [], toolResults: [], traceId: 'paused' }
    }

    const textChunks: string[] = []
    const toolResults: ToolCallResult[] = []
    const t0 = Date.now()
    const turnId = this.createTurnId(session_id)
    let responseEndReason: ResponseEndEvent['reason'] = 'end_turn'

    // ── Observability: start turn trace ──────────────────────────────────────
    const trace: ITrace = this.tracer.startTrace('speech_turn', {
      sessionId: session_id,
      input: { text, speaker_id },
    })

    // 1. Build context
    const messages = await this.buildMessages(session_id, text)

    // 2. Build tools list for the LLM
    const tools = this.buildToolsList()

    this.publishResponseStart(session_id, speaker_id, turnId)

    try {
      // 3. Stream LLM response
      const llmStart = Date.now()
      const llmSpan = trace.span('llm_stream', {
        system: this.systemPrompt,
        toolCount: tools.length,
      })

      for await (const chunk of this.llm.stream({
        system: this.systemPrompt,
        messages,
        tools: tools.length > 0 ? tools : undefined,
      })) {
        switch (chunk.type) {
          case 'text': {
            textChunks.push(chunk.text)
            this.emitSpeechChunk(chunk.text, session_id, {
              speakerId: speaker_id,
              turnId,
              isFinal: false,
            })
            break
          }

          case 'tool_call': {
            const toolSpan = trace.span(`tool_${chunk.name}`, {
              input: chunk.input as Record<string, unknown>,
            })
            const result = await this.handleToolCall(
              chunk.name,
              chunk.input,
              session_id,
              speaker_id,
              role,
            )
            toolResults.push(result)
            toolSpan.end({ type: result.type })
            break
          }

          case 'end': {
            responseEndReason = chunk.stop_reason
            break
          }
        }
      }

      if (textChunks.length > 0) {
        this.publishAvatarSpeak(session_id, '', {
          speakerId: speaker_id,
          turnId,
          isFinal: true,
        })
      }

      const fullText = textChunks.join('')
      llmSpan.end({ textChunks: textChunks.length, toolResults: toolResults.length })

      // Record LLM generation with latency
      trace.generation({
        name: 'interaction_llm',
        input: messages,
        output: fullText || null,
        latencyMs: Date.now() - llmStart,
      })

      // 4. Store conversation in context
      if (fullText) {
        await this.contextStore.set(session_id, 'last_response', fullText)
      }
      await this.contextStore.set(session_id, 'last_user_text', text)

      // 5. Publish completion event
      await this.bus.publish('bus:ACTION_COMPLETED', {
        event: 'ACTION_COMPLETED',
        task_id: `interaction_${Date.now()}`,
        session_id,
        intent_id: 'interaction',
        agent_id: 'InteractionAgent',
        result: { textChunks: textChunks.length, toolResults: toolResults.length },
        timestamp: Date.now(),
      })

      // 6. Invalidate speculative cache at end of turn
      this.speculativeCache?.invalidate(session_id)

      // ── Observability: end trace ─────────────────────────────────────────────
      trace.end({
        latencyMs: Date.now() - t0,
        textChunks: textChunks.length,
        toolResults: toolResults.length,
      })

      return { textChunks, toolResults, traceId: trace.traceId }
    } catch (error) {
      responseEndReason = 'error'
      throw error
    } finally {
      this.publishResponseEnd(session_id, speaker_id, turnId, responseEndReason)
    }
  }

  private createTurnId(sessionId: string): string {
    this.turnSequence += 1
    return `turn_${sessionId}_${Date.now()}_${this.turnSequence}`
  }

  private publishResponseStart(
    sessionId: string,
    speakerId: string | undefined,
    turnId: string,
  ): void {
    void this.bus
      .publish('bus:RESPONSE_START', {
        event: 'RESPONSE_START',
        session_id: sessionId,
        speaker_id: speakerId,
        turn_id: turnId,
        timestamp: Date.now(),
      })
      .catch(() => {
        // Visual lifecycle events must never break interaction flow.
      })
  }

  private publishResponseEnd(
    sessionId: string,
    speakerId: string | undefined,
    turnId: string,
    reason: ResponseEndEvent['reason'],
  ): void {
    void this.bus
      .publish('bus:RESPONSE_END', {
        event: 'RESPONSE_END',
        session_id: sessionId,
        speaker_id: speakerId,
        turn_id: turnId,
        reason,
        timestamp: Date.now(),
      })
      .catch(() => {
        // Visual lifecycle events must never break interaction flow.
      })
  }

  private emitSpeechChunk(
    text: string,
    sessionId: string,
    options: {
      speakerId?: string
      turnId?: string
      intentId?: string
      isFinal?: boolean
    } = {},
  ): void {
    this.ttsCallback(text, sessionId)
    this.publishAvatarSpeak(sessionId, text, options)
  }

  private publishAvatarSpeak(
    sessionId: string,
    text: string,
    options: {
      speakerId?: string
      turnId?: string
      intentId?: string
      isFinal?: boolean
    } = {},
  ): void {
    void this.bus
      .publish('bus:AVATAR_SPEAK', {
        event: 'AVATAR_SPEAK',
        session_id: sessionId,
        speaker_id: options.speakerId,
        turn_id: options.turnId ?? this.createTurnId(sessionId),
        text,
        intent_id: options.intentId,
        is_final: options.isFinal ?? true,
        timestamp: Date.now(),
      })
      .catch(() => {
        // Avatar output must never break the interaction turn.
      })
  }

  /**
   * Handle a single tool call through the safety pipeline.
   */
  async handleToolCall(
    toolName: string,
    input: unknown,
    sessionId: string,
    speakerId?: string,
    role?: HumanRole | null,
  ): Promise<ToolCallResult> {
    const toolDef = this.toolRegistry.get(toolName)
    if (!toolDef) {
      return { type: 'error', toolId: toolName, error: `Unknown tool: ${toolName}` }
    }

    const configuredTool = this.safetyGuard.getToolConfig(toolName)
    if (configuredTool) {
      const contextSnapshot = await this.contextStore.getSnapshot(sessionId, ['*'])
      const decision = await this.safetyGuard.evaluateAsync(
        toolName,
        toRecord(input),
        await this.createSpeakerProfile(speakerId, role),
        {
          session_id: sessionId,
          ctx: contextSnapshot,
        },
      )

      return this.handleSafetyDecision(
        decision,
        toolDef,
        input,
        sessionId,
        speakerId,
        contextSnapshot,
        configuredTool.approval_strategy ?? (configuredTool.quorum ? 'quorum' : undefined),
      )
    }

    const invalid = findInvalidInput(toolName, toRecord(input), toolDef.safety === 'restricted')
    if (invalid) {
      return { type: 'denied', toolId: toolName, reason: 'invalid_input', ...invalid }
    }

    switch (toolDef.safety) {
      case 'safe':
        return this.handleSafeTool(toolDef, input, sessionId)

      case 'staged':
        return this.handleStagedTool(toolDef, input, sessionId, speakerId)

      case 'protected':
        return this.handleProtectedTool(toolDef, input, sessionId, speakerId)

      case 'restricted': {
        const contextSnapshot = await this.contextStore.getSnapshot(sessionId, ['*'])
        return this.handleRestrictedTool(
          toolDef,
          input,
          sessionId,
          speakerId,
          undefined,
          undefined,
          contextSnapshot,
          toolDef.quorum ? 'quorum' : undefined,
          toolDef.quorum,
        )
      }

      default:
        return {
          type: 'denied',
          toolId: toolName,
          reason: 'no_safety_rule',
          message: `${toolName} has no safety rule`,
        }
    }
  }

  // ── Safety-level handlers ────────────────────────────────────────────

  private async handleSafetyDecision(
    decision: SafetyDecision,
    toolDef: InteractionToolDef,
    input: unknown,
    sessionId: string,
    speakerId: string | undefined,
    contextSnapshot: Record<string, unknown>,
    approvalStrategy?: ApprovalStrategy,
  ): Promise<ToolCallResult> {
    if (decision.allowed) {
      if (decision.execute) {
        return this.handleSafeTool(toolDef, input, sessionId)
      }

      return this.handleStagedTool(toolDef, input, sessionId, speakerId)
    }

    if (decision.reason === 'invalid_input') {
      const { reason, field, message } = decision
      return { type: 'denied', toolId: toolDef.tool_id, reason, field, message }
    }

    if (decision.reason === 'needs_confirmation') {
      return this.handleProtectedTool(toolDef, input, sessionId, speakerId, decision.prompt)
    }

    return this.handleRestrictedTool(
      toolDef,
      input,
      sessionId,
      speakerId,
      decision.escalate_to,
      decision.channels,
      contextSnapshot,
      approvalStrategy,
      decision.quorum,
    )
  }

  private async handleSafeTool(
    toolDef: InteractionToolDef,
    input: unknown,
    sessionId: string,
  ): Promise<ToolCallResult> {
    // Check speculative cache first
    if (this.speculativeCache) {
      const cached = this.speculativeCache.get(sessionId, toolDef.tool_id)
      if (
        cached?.type === 'tool_result' &&
        cached.result !== undefined &&
        wasPreparedWith(cached, input)
      ) {
        return { type: 'cached', toolId: toolDef.tool_id, result: cached.result }
      }
    }

    // Execute directly
    try {
      const result = await this.executor.execute(toolDef.tool_id, input)
      return { type: 'executed', toolId: toolDef.tool_id, result }
    } catch (err) {
      return { type: 'error', toolId: toolDef.tool_id, error: String(err) }
    }
  }

  private async handleStagedTool(
    toolDef: InteractionToolDef,
    input: unknown,
    sessionId: string,
    speakerId?: string,
  ): Promise<ToolCallResult> {
    if (!this.draftStore) {
      return { type: 'error', toolId: toolDef.tool_id, error: 'DraftStore not available' }
    }

    // Check speculative cache for pre-created draft
    if (this.speculativeCache) {
      const cached = this.speculativeCache.get(sessionId, toolDef.tool_id)
      if (cached?.type === 'draft_ref' && cached.draftId && wasPreparedWith(cached, input)) {
        return {
          type: 'draft_ready',
          toolId: toolDef.tool_id,
          draftId: cached.draftId,
          needs_confirmation: true,
        }
      }
    }

    // Create a new draft
    const inputItems =
      typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}

    const invalidReason = validateStagedDraftInput(toolDef.tool_id, inputItems)
    if (invalidReason) {
      this.emitSpeechChunk(invalidReason, sessionId)
      return { type: 'error', toolId: toolDef.tool_id, error: invalidReason }
    }

    const draftId = await this.draftStore.create(sessionId, {
      intent_id: toolDef.tool_id,
      items: inputItems,
      requested_by: speakerId,
    })

    return {
      type: 'draft_ready',
      toolId: toolDef.tool_id,
      draftId,
      needs_confirmation: true,
    }
  }

  private handleProtectedTool(
    toolDef: InteractionToolDef,
    input: unknown,
    sessionId: string,
    speakerId?: string,
    promptOverride?: string,
  ): ToolCallResult {
    // Store the pending confirmation so we can resolve it on the next turn
    this.pendingConfirmations.set(sessionId, { toolDef, input, speakerId })

    const prompt = promptOverride ?? confirmPrompt(toolDef)
    this.emitSpeechChunk(prompt, sessionId)

    return {
      type: 'needs_confirmation',
      toolId: toolDef.tool_id,
      prompt,
    }
  }

  private async handleRestrictedTool(
    toolDef: InteractionToolDef,
    input: unknown,
    sessionId: string,
    speakerId?: string,
    requiredRole?: HumanRole,
    channels?: ChannelConfig[],
    contextSnapshot: Record<string, unknown> = {},
    approvalStrategy?: ApprovalStrategy,
    quorum?: QuorumConfig,
  ): Promise<ToolCallResult> {
    if (!this.restrictedActions) {
      return { type: 'error', toolId: toolDef.tool_id, error: 'ApprovalOrchestrator not available' }
    }

    const approvalChannels: ChannelConfig[] =
      channels && channels.length > 0 ? channels : [{ type: 'voice', timeout_ms: 60_000 }]
    const strategy = approvalStrategy ?? 'sequential'
    // A copy: what runs is what the approver saw, even if the caller changes its object
    const params = structuredClone(toRecord(input))
    // The same person may arrive under another id, such as a voice print
    const requester = speakerId ? await this.approverDirectory?.find(speakerId) : null
    const id = randomUUID()

    const request: ApprovalRequest = {
      id: `approval_${id}`,
      draft_id: `draft_${toolDef.tool_id}_${id}`,
      action: toolDef.tool_id,
      amount: typeof params.amount === 'number' ? params.amount : undefined,
      params,
      requester_id: requester?.id ?? speakerId,
      session_id: sessionId,
      required_role: requiredRole ?? toolDef.required_role ?? 'manager',
      context: {
        tool_input: params,
        ...(typeof contextSnapshot.store_id === 'string' && { store_id: contextSnapshot.store_id }),
      },
      timeout_ms: Math.max(120_000, totalWait(approvalChannels, strategy)),
      quorum: strategy === 'quorum' ? quorum : undefined,
      limit: this.safetyGuard?.getToolConfig(toolDef.tool_id)?.limit,
    }

    // Notify via TTS that we're waiting for approval
    this.emitSpeechChunk('Un momento, necesito autorización para esta acción.', sessionId)

    const outcome = await this.restrictedActions.run(request, approvalChannels, strategy)
    return toToolCallResult(toolDef.tool_id, outcome)
  }

  /**
   * Pick up the approvals that were open when the process stopped. Call it once at startup,
   * with an `approvalStore` that survives restarts.
   *
   * Pending requests are asked again and expired ones are closed with a notice. An action that
   * was cut off half way is published as `bus:APPROVAL_NEEDS_REVIEW` and not repeated.
   */
  async resumePendingApprovals(): Promise<ResumeSummary> {
    if (!this.restrictedActions) return { resumed: 0, timed_out: 0, needs_review: 0 }

    return this.restrictedActions.resume(({ session_id }, outcome) => {
      // Nobody is waiting for the return value any more, so say it
      if (outcome.status === 'executed') {
        this.emitSpeechChunk(
          readTextFromToolResult(outcome.result) ?? 'Listo, solicitud procesada.',
          session_id,
        )
      } else if (outcome.status === 'failed') {
        this.emitSpeechChunk(
          'La solicitud fue aprobada, pero hubo un error al procesarla.',
          session_id,
        )
      }
    })
  }

  // ── Context building ──────────────────────────────────────────────────

  private async buildMessages(
    sessionId: string,
    currentText: string,
  ): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
    const messages: Array<{ role: 'user' | 'assistant'; content: string }> = []

    // Load conversation history from context
    const lastUserText = await this.contextStore.get<string>(sessionId, 'last_user_text')
    const lastResponse = await this.contextStore.get<string>(sessionId, 'last_response')

    if (lastUserText && lastResponse) {
      messages.push({ role: 'user', content: lastUserText })
      messages.push({ role: 'assistant', content: lastResponse })
    }

    // Current user message
    messages.push({ role: 'user', content: currentText })

    return messages
  }

  private async createSpeakerProfile(
    speakerId: string | undefined,
    role: HumanRole | null | undefined,
  ): Promise<HumanProfile> {
    const registered = speakerId ? await this.approverDirectory?.find(speakerId) : null
    if (registered) return registered

    const resolvedRole: HumanRole = this.approverDirectory ? 'customer' : (role ?? 'customer')

    return {
      id: speakerId ?? 'unknown',
      name: speakerId ?? 'Unknown',
      role: resolvedRole,
      org_id: 'default',
      store_id: 'default',
      approval_limits: defaultLimits[resolvedRole] ?? {},
    }
  }

  private buildToolsList(): Array<{ name: string; description?: string; input_schema?: unknown }> {
    const tools: Array<{ name: string; description?: string; input_schema?: unknown }> = []

    for (const [, toolDef] of this.toolRegistry) {
      tools.push({
        name: toolDef.tool_id,
        description: toolDef.description,
        input_schema: toolDef.input_schema,
      })
    }

    return tools
  }

  // ── Draft Flow (Sprint 3.2) ──────────────────────────────────────────

  /**
   * Handle the next user turn when a draft is pending.
   *
   * Patterns:
   *   "sí/dale/confirma"  → confirm draft → execute the real action
   *   "cambia/mejor/en"   → modify draft with detected changes
   *   "no/cancela"        → cancel draft
   *
   * @param speakerId Who is speaking. When known, only who asked for the draft can answer.
   * @returns A DraftFlowResult indicating what happened.
   */
  async handleDraftFlow(
    sessionId: string,
    userText: string,
    speakerId?: string,
  ): Promise<DraftFlowResult> {
    if (!this.draftStore) {
      return { type: 'no_draft', sessionId }
    }

    const draft = await this.draftStore.getBySession(sessionId)
    if (!draft) {
      return { type: 'no_draft', sessionId }
    }
    if (isSomebodyElse(draft.requested_by, speakerId)) {
      return { type: 'not_requester', draftId: draft.id }
    }

    const intent = this.parseDraftIntent(userText)

    switch (intent) {
      case 'confirm': {
        const invalidReason =
          validateStagedDraftInput(draft.intent_id, draft.items) ??
          (findInvalidInput(draft.intent_id, draft.items, false)
            ? 'El monto de la solicitud no es válido. Empecemos de nuevo.'
            : null)
        if (invalidReason) {
          await this.draftStore.cancel(draft.id)
          this.emitSpeechChunk(invalidReason, sessionId)
          return { type: 'cancelled', draftId: draft.id }
        }

        await this.draftStore.confirm(draft.id)

        // Execute the real action now
        try {
          const result = await this.executor.execute(draft.intent_id, draft.items)
          this.emitSpeechChunk(
            readTextFromToolResult(result) ?? 'Listo, orden confirmada.',
            sessionId,
          )

          await this.bus.publish('bus:ACTION_COMPLETED', {
            event: 'ACTION_COMPLETED',
            task_id: `draft_confirm_${Date.now()}`,
            session_id: sessionId,
            intent_id: draft.intent_id,
            agent_id: 'InteractionAgent',
            result,
            timestamp: Date.now(),
          })
        } catch (err) {
          this.emitSpeechChunk(`Hubo un error al procesar: ${String(err)}`, sessionId)
        }

        return { type: 'confirmed', draftId: draft.id }
      }

      case 'modify': {
        // Extract changes from user text using LLM
        const changes = await this.extractDraftChanges(userText, draft.items)
        await this.draftStore.update(draft.id, changes)

        // Re-present the modified draft
        const updatedDraft = await this.draftStore.get(draft.id)
        if (updatedDraft) {
          const summary = formatDraftSummary(updatedDraft.items)
          this.emitSpeechChunk(`Actualizado. Ahora tienes: ${summary}. Confirmas?`, sessionId)
        }

        return { type: 'modified', draftId: draft.id, changes }
      }

      case 'cancel': {
        await this.draftStore.cancel(draft.id)
        this.emitSpeechChunk('Orden cancelada.', sessionId)
        return { type: 'cancelled', draftId: draft.id }
      }

      default:
        return { type: 'unknown_intent', text: userText }
    }
  }

  /**
   * Subscribe to draft TTL expiry events. Call once on startup.
   * Notifies clients via TTS when their draft expires.
   */
  subscribeDraftExpiry(): () => void {
    return this.bus.subscribe('bus:DRAFT_CANCELLED', (data) => {
      const event = data as { session_id: string; reason: string }
      if (event.reason === 'ttl_expired') {
        this.emitSpeechChunk('Tu orden ha expirado por inactividad.', event.session_id)
      }
    })
  }

  /**
   * Detect the user's intent from their text input.
   * A yes or a no must be plain; a mixed answer is `unknown` so the agent asks again.
   */
  parseDraftIntent(text: string): DraftUserIntent {
    const trimmed = text.trim()
    const answer = readYesNo(trimmed)
    if (answer === 'yes') return 'confirm'
    if (answer === 'no') return 'cancel'
    if (MODIFY_KEYWORDS.test(trimmed)) return 'modify'
    return 'unknown'
  }

  /**
   * Use the LLM to extract field changes from ambiguous user text.
   * Falls back to a simple key-value parse if LLM is unavailable.
   */
  private async extractDraftChanges(
    userText: string,
    currentItems: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      const fields = Object.keys(currentItems).join(', ')
      const prompt = [
        `Current draft fields: ${fields}`,
        `Current values: ${JSON.stringify(currentItems)}`,
        `User said: "${userText}"`,
        `Extract ONLY the fields being changed. Return a JSON object with just the changed fields.`,
        `Example: if user says "mejor en azul" and fields include "color", return {"color": "azul"}.`,
        `Return ONLY JSON, no markdown.`,
      ].join('\n')

      let rawResponse = ''
      for await (const chunk of this.llm.stream({
        system: 'You extract field changes from user text. Return only JSON.',
        messages: [{ role: 'user', content: prompt }],
      })) {
        if (chunk.type === 'text') rawResponse += chunk.text
      }

      const jsonMatch = rawResponse.trim().match(/\{[\s\S]*\}/)
      if (jsonMatch) {
        return JSON.parse(jsonMatch[0])
      }
    } catch {
      // Fall through to simple extraction
    }

    // Simple fallback: treat the entire text as a general "change" note
    return { _user_modification: userText }
  }

  // ── PROTECTED confirm flow (Sprint 3.3) ─────────────────────────────

  /**
   * Check if a session has a pending PROTECTED tool confirmation.
   */
  hasPendingConfirmation(sessionId: string): boolean {
    return this.pendingConfirmations.has(sessionId)
  }

  /**
   * Handle the client's follow-up turn after a PROTECTED tool prompt.
   *
   * Flow:
   *   Client says "sí/dale/confirma" → execute the tool
   *   Client says "no/cancela"       → cancel, friendly response
   *
   * @param speakerId Who is speaking. When known, only who asked can answer.
   */
  async handleProtectedConfirm(
    sessionId: string,
    userText: string,
    speakerId?: string,
  ): Promise<ProtectedConfirmResult> {
    const pending = this.pendingConfirmations.get(sessionId)
    if (!pending) {
      return { type: 'no_pending', sessionId }
    }
    if (isSomebodyElse(pending.speakerId, speakerId)) {
      return { type: 'not_requester', toolId: pending.toolDef.tool_id }
    }

    const intent = this.parseDraftIntent(userText)

    if (intent === 'confirm') {
      this.pendingConfirmations.delete(sessionId)

      try {
        const result = await this.executor.execute(pending.toolDef.tool_id, pending.input)
        this.emitSpeechChunk(
          readTextFromToolResult(result) ?? 'Listo, solicitud procesada.',
          sessionId,
        )

        await this.bus.publish('bus:ACTION_COMPLETED', {
          event: 'ACTION_COMPLETED',
          task_id: `protected_${Date.now()}`,
          session_id: sessionId,
          intent_id: pending.toolDef.tool_id,
          agent_id: 'InteractionAgent',
          result,
          timestamp: Date.now(),
        })

        return { type: 'executed', toolId: pending.toolDef.tool_id, result }
      } catch (err) {
        this.emitSpeechChunk(`Error al ejecutar: ${String(err)}`, sessionId)
        return { type: 'error', toolId: pending.toolDef.tool_id, error: String(err) }
      }
    }

    if (intent === 'cancel') {
      this.pendingConfirmations.delete(sessionId)
      this.emitSpeechChunk('Entendido, acción cancelada.', sessionId)
      return { type: 'denied', toolId: pending.toolDef.tool_id }
    }

    // Unknown — re-prompt
    const prompt = confirmPrompt(pending.toolDef)
    this.emitSpeechChunk(`No entendi. ${prompt}`, sessionId)
    return { type: 'no_pending', sessionId }
  }

  // ── RESTRICTED approval events (Sprint 3.3) ─────────────────────────

  /**
   * Subscribe to approval resolution bus events.
   * Returns an unsubscribe function. Call once on startup.
   *
   * - APPROVAL_RESOLVED → notify client of result via TTS
   * - ORDER_APPROVAL_TIMEOUT → inform client the request timed out
   */
  subscribeApprovalEvents(): () => void {
    const unsubs: Array<() => void> = []

    unsubs.push(
      this.bus.subscribe('bus:APPROVAL_RESOLVED', (data) => {
        const event = data as {
          session_id: string
          approved: boolean
          tool_id?: string
          reason?: string
        }
        if (event.approved) {
          this.emitSpeechChunk('Aprobación recibida. Procesando tu solicitud.', event.session_id)
        } else {
          this.emitSpeechChunk(
            `Solicitud denegada${event.reason ? ': ' + event.reason : ''}.`,
            event.session_id,
          )
        }
      }),
    )

    unsubs.push(
      this.bus.subscribe('bus:ORDER_APPROVAL_TIMEOUT', (data) => {
        const event = data as { session_id: string }
        this.emitSpeechChunk(
          'Lo siento, no se recibió autorización a tiempo. La solicitud ha expirado.',
          event.session_id,
        )
      }),
    )

    return () => {
      for (const unsub of unsubs) unsub()
    }
  }

  // ── PAUSE/RESUME (Sprint E1.2) ──────────────────────────────────────

  /**
   * Subscribe to INTERACTION_PAUSE and INTERACTION_RESUME bus events.
   * When paused, handleSpeechFinal() returns early without processing.
   *
   * Returns an unsubscribe function. Call once on startup.
   *
   * @example
   * ```typescript
   * const unsub = agent.subscribePauseResume()
   * // StaffAgent publishes INTERACTION_PAUSE → handleSpeechFinal returns early
   * // StaffAgent publishes INTERACTION_RESUME → handleSpeechFinal works again
   * ```
   */
  subscribePauseResume(): () => void {
    const unsubs: Array<() => void> = []

    unsubs.push(
      this.bus.subscribe('bus:INTERACTION_PAUSE', (data) => {
        const event = data as { session_id: string; staff_id: string }
        if (event.session_id) {
          this.pausedSessions.set(event.session_id, event.staff_id ?? 'unknown')
        }
      }),
    )

    unsubs.push(
      this.bus.subscribe('bus:INTERACTION_RESUME', (data) => {
        const event = data as { session_id: string }
        if (event.session_id) {
          this.pausedSessions.delete(event.session_id)
        }
      }),
    )

    unsubs.push(
      this.bus.subscribe('bus:SESSION_RESUMED', (data) => {
        const event = data as { session_id: string }
        if (event.session_id) {
          this.pausedSessions.delete(event.session_id)
        }
      }),
    )

    return () => {
      for (const unsub of unsubs) unsub()
    }
  }

  /**
   * Check if a session is currently paused by a StaffAgent override.
   */
  isSessionPaused(sessionId: string): boolean {
    return this.pausedSessions.has(sessionId)
  }
}

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function confirmPrompt(toolDef: InteractionToolDef): string {
  return toolDef.confirm_prompt ?? `¿Confirmas esta acción (${toolDef.tool_id})?`
}

function wasPreparedWith(cached: { params?: unknown }, input: unknown): boolean {
  return cached.params !== undefined && isDeepStrictEqual(cached.params, input)
}

function isSomebodyElse(requester: string | undefined, speaker: string | undefined): boolean {
  return requester !== undefined && speaker !== undefined && requester !== speaker
}

/** The longest an approval can take: one channel after another, or all at once. */
function totalWait(channels: ChannelConfig[], strategy: ApprovalStrategy): number {
  const waits = channels.map((channel) => channel.timeout_ms)
  return strategy === 'sequential' ? waits.reduce((sum, wait) => sum + wait, 0) : Math.max(...waits)
}

function toToolCallResult(toolId: string, outcome: RestrictedOutcome): ToolCallResult {
  switch (outcome.status) {
    case 'no_approver':
      return {
        type: 'denied',
        toolId,
        reason: 'no_approver',
        message: `Nobody registered can approve ${toolId}`,
      }
    case 'timeout':
      return { type: 'pending_approval', toolId, approved: null, response: null, status: 'timeout' }
    case 'rejected':
      return { type: 'pending_approval', toolId, approved: false, ...outcome }
    default:
      return { type: 'pending_approval', toolId, approved: true, ...outcome }
  }
}

function readTextFromToolResult(result: unknown): string | null {
  const record = toRecord(result)
  return typeof record.text === 'string' && record.text.trim().length > 0 ? record.text : null
}

function validateStagedDraftInput(toolId: string, input: Record<string, unknown>): string | null {
  if (toolId !== 'order_create') {
    return null
  }

  if (!Object.prototype.hasOwnProperty.call(input, 'items')) {
    return null
  }

  const items = Array.isArray(input.items) ? input.items : []
  const validItems = items.filter((item) => {
    const line = toRecord(item)
    const productId =
      typeof line.product_id === 'string'
        ? line.product_id.trim()
        : typeof line.id === 'string'
          ? line.id.trim()
          : ''
    const quantity = readFiniteNumber(line.quantity)
    const price = readFiniteNumber(line.price)
    return productId.length > 0 && quantity != null && quantity > 0 && price != null && price >= 0
  })

  if (validItems.length > 0) {
    return null
  }

  return 'Para preparar el pedido necesito un producto especifico, cantidad y precio. Primero puedo mostrarte productos disponibles.'
}

function readFiniteNumber(value: unknown): number | null {
  const numeric =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(numeric) ? numeric : null
}

function formatDraftSummary(items: Record<string, unknown>): string {
  return Object.entries(items)
    .map(([key, value]) => `${key}: ${formatDraftValue(value)}`)
    .join(', ')
}

function formatDraftValue(value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]'
    }

    return value.map((entry) => formatDraftArrayEntry(entry)).join('; ')
  }

  if (value && typeof value === 'object') {
    return JSON.stringify(value)
  }

  return String(value)
}

function formatDraftArrayEntry(value: unknown): string {
  const record = toRecord(value)
  if (Object.keys(record).length === 0) {
    return String(value)
  }

  return Object.entries(record)
    .map(([key, entry]) => `${key} ${String(entry)}`)
    .join(', ')
}
