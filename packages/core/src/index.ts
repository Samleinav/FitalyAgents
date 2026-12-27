/**
 * @module fitalyagents
 *
 * Multi-agent framework for async parallel tool orchestration and intelligent task dispatch.
 *
 * @example
 * ```typescript
 * import { StreamAgent, createBus } from 'fitalyagents'
 *
 * const bus = await createBus({ redisUrl: process.env.REDIS_URL })
 * ```
 */

// Types — re-export everything
export type {
  Domain,
  ContextMode,
  AgentRole,
  ContextAccess,
  AgentManifest,
  HeartbeatStatus,
  HeartbeatEvent,
  AgentRegisteredEvent,
  AgentDeregisteredEvent,
  TaskPayloadEvent,
  TaskStatus,
  TaskResultEvent,
  ActionCompletedEvent,
  AgentErrorEvent,
  DraftCreatedEvent,
  DraftConfirmedEvent,
  DraftCancelledEvent,
  ApprovalVoiceRequestEvent,
  ApprovalWebhookRequestEvent,
  ApprovalExternalRequestEvent,
  ApprovalExternalResponseEvent,
  ApprovalResolvedEvent,
  ApprovalResponseRejectedEvent,
  ApprovalNeedsReviewEvent,
  HumanPresenceStatus,
  HumanPresenceChanged,
  OrderQueuedNoApprover,
  SpeechPartialEvent,
  SpeechFinalEvent,
  AmbientContextEvent,
  TargetDetectedEvent,
  TargetQueuedEvent,
  TargetGroupEvent,
  ProactiveTriggerEvent,
  SentimentLevel,
  SessionSentimentAlert,
  TargetGroupChangedEvent,
  AvatarSpeakEvent,
  ResponseStartEvent,
  ResponseEndEvent,
  InteractionPauseEvent,
  InteractionResumeEvent,
  SessionHandoffConversationTurn,
  SessionHandoffMemoryHit,
  SessionHandoff,
  SessionResumed,
  StaffCommandEvent,
  UIUpdateEvent,
  BusHandler,
  PatternBusHandler,
  Unsubscribe,
  BusOptions,
  IEventBus,
} from './types/index.js'

// Schemas — re-export for runtime validation
export {
  DomainSchema,
  ContextModeSchema,
  AgentRoleSchema,
  ContextAccessSchema,
  AgentManifestSchema,
  HeartbeatStatusSchema,
  HeartbeatEventSchema,
  AgentRegisteredEventSchema,
  AgentDeregisteredEventSchema,
  TaskPayloadEventSchema,
  TaskStatusSchema,
  TaskResultEventSchema,
  ActionCompletedEventSchema,
  AgentErrorEventSchema,
  DraftCreatedEventSchema,
  DraftConfirmedEventSchema,
  DraftCancelledEventSchema,
  ApprovalVoiceRequestEventSchema,
  ApprovalWebhookRequestEventSchema,
  ApprovalExternalRequestEventSchema,
  ApprovalExternalResponseEventSchema,
  ApprovalResolvedEventSchema,
  ApprovalResponseRejectedEventSchema,
  ApprovalNeedsReviewEventSchema,
  HumanPresenceStatusSchema,
  HumanPresenceChangedSchema,
  OrderQueuedNoApproverSchema,
  SpeechPartialEventSchema,
  SpeechFinalEventSchema,
  AmbientContextEventSchema,
  TargetDetectedEventSchema,
  TargetQueuedEventSchema,
  TargetGroupEventSchema,
  ProactiveTriggerEventSchema,
  SentimentLevelSchema,
  SessionSentimentAlertSchema,
  TargetGroupChangedEventSchema,
  AvatarSpeakEventSchema,
  ResponseStartEventSchema,
  ResponseEndEventSchema,
  InteractionPauseEventSchema,
  InteractionResumeEventSchema,
  SessionHandoffConversationTurnSchema,
  SessionHandoffMemoryHitSchema,
  SessionHandoffSchema,
  SessionResumedSchema,
  StaffCommandEventSchema,
  UIUpdateEventSchema,
} from './types/index.js'

// Bus
export { InMemoryBus } from './bus/in-memory-bus.js'
export { RedisBus, createBus } from './bus/redis-bus.js'

// Agent
export { AgentBundle } from './agent/agent-bundle.js'
export type { AgentBundleOptions, Disposable, IAgent } from './agent/agent-bundle.js'
export { StreamAgent } from './agent/stream-agent.js'
export { InteractionAgent } from './agent/interaction-agent.js'
export { StaffAgent } from './agent/staff-agent.js'
export type { StaffAgentConfig, StaffAgentDeps, StaffSpeechPayload } from './agent/staff-agent.js'
export { UIAgent } from './agent/ui-agent.js'
export type { UIUpdatePayload, UIEventHandler, UIAgentDeps } from './agent/ui-agent.js'
export { AmbientAgent } from './agent/ambient-agent.js'
export type {
  AmbientAnalysis,
  AmbientAgentConfig,
  AmbientAgentDeps,
} from './agent/ambient-agent.js'
export { SentimentGuard } from './agent/sentiment-guard.js'
export type {
  SentimentGuardConfig,
  SentimentGuardDeps,
  SentimentSample,
} from './agent/sentiment-guard.js'
export { ContextBuilderAgent } from './agent/context-builder-agent.js'
export type {
  ConversationContext,
  ConversationTurn,
  ContextBuilderConfig,
} from './agent/context-builder-agent.js'
export { ProactiveAgent } from './agent/proactive-agent.js'
export type {
  ProactiveReason,
  ProactiveTrigger,
  ProactiveAgentConfig,
} from './agent/proactive-agent.js'
export type {
  IStreamingLLM,
  LLMStreamChunk,
  InteractionToolDef,
  IToolExecutor,
  ToolExecutionContext,
  ISpeculativeCache,
  ToolCallResult,
  InteractionAgentDeps,
  DraftFlowResult,
  DraftUserIntent,
  ProtectedConfirmResult,
} from './agent/interaction-agent.js'
export { TargetGroupBridge } from './agent/target-group-bridge.js'
export type {
  TargetGroupBridgeConfig,
  TargetGroupSnapshot,
  SpeakerDetectedPayload,
  SpeakerLostPayload,
  SpeakerAmbientPayload,
} from './agent/target-group-bridge.js'
export { AvatarAgent } from './agent/avatar-agent.js'
export type { AvatarAgentDeps } from './agent/avatar-agent.js'
export { retailProfessionalAvatarProfile } from './agent/avatar-profiles.js'
export { AIRIRenderer } from './agent/avatar-renderer-airi.js'
export type {
  AIRIRendererConfig,
  AIRIWebSocketConstructor,
  AIRIWebSocketLike,
} from './agent/avatar-renderer-airi.js'
export { MockAvatarRenderer } from './agent/avatar-renderer-mock.js'
export type {
  AvatarCommand,
  AvatarExpression,
  AvatarGesture,
  AvatarGestureEvent,
  AvatarMotionStyle,
  AvatarPresentationProfile,
  AvatarState,
  IAvatarRenderer,
} from './agent/avatar-types.js'

// Context
export { InMemoryContextStore } from './context/in-memory-context-store.js'
export { AccessDeniedError, enforceAccess } from './context/types.js'
export type { IContextStore, AmbientContext } from './context/types.js'

// Presence
export { InMemoryPresenceManager } from './presence/in-memory-presence-manager.js'
export type { InMemoryPresenceManagerDeps } from './presence/in-memory-presence-manager.js'
export type { IPresenceManager, PresenceEntry } from './presence/types.js'

// Session
export { InMemorySessionManager } from './session/in-memory-session-manager.js'
export { TargetGroupStateMachine } from './session/target-group.js'
export { HandoffBuilder } from './session/handoff-builder.js'
export type {
  HandoffBuilderDeps,
  HandoffMemoryQueryOptions,
  HandoffMemoryStore,
} from './session/handoff-builder.js'
export type { TargetState, TargetEvent, SpeakerEntry } from './session/target-group.js'
export type {
  ISessionManager,
  Session,
  PriorityGroup,
  OnSessionTerminated,
} from './session/types.js'

// Audio Queue
export { InMemoryAudioQueueService } from './audio/in-memory-audio-queue-service.js'
export type {
  IAudioQueueService,
  AudioSegment,
  PushResult,
  PlaybackState,
  OnSegmentReady,
  AudioQueueServiceDeps,
} from './audio/types.js'

// Approval Queue (v1 — backwards compat)
export { InMemoryApprovalQueue } from './approval/in-memory-approval-queue.js'
export { ApprovalNotFoundError, ApprovalAlreadyResolvedError } from './approval/types.js'
export type {
  IApprovalQueue,
  ApprovalRecord,
  ApprovalStatus,
  ApprovalQueueDeps,
} from './approval/types.js'

// Safety Module (v2)
export type {
  SafetyLevel,
  ActionLimit,
  HumanRole,
  HumanProfile,
  ApprovalLimits,
  ApprovalChannelType,
  ApprovalStrategy,
  ApprovalRequest,
  ApprovalResponse,
  QuorumConfig,
  ChannelConfig,
  IApprovalChannel,
  AcceptResponse,
  SafetyDecision,
  ApprovalOrchestratorDeps,
} from './safety/channels/types.js'
export {
  SafetyGuard,
  composeContextualSafetyResolvers,
  defaultLimits,
} from './safety/safety-guard.js'
export type {
  ContextualSafetyInput,
  ContextualSafetyResolver,
  SafetyEvaluationContext,
  SafetyGuardDeps,
  ToolSafetyConfig,
} from './safety/safety-guard.js'
export { canApprove, findInvalidInput } from './safety/permission-rules.js'
export type { InvalidInput } from './safety/permission-rules.js'
export { InMemoryDraftStore } from './safety/draft-store.js'
export type { IDraftStore, Draft, DraftInput, DraftStatus } from './safety/draft-store.js'
export { VoiceApprovalChannel } from './safety/channels/voice-channel.js'
export { WebhookApprovalChannel } from './safety/channels/webhook-channel.js'
export { ExternalToolChannel } from './safety/channels/external-tool-channel.js'
export type { ExternalToolChannelConfig } from './safety/channels/external-tool-channel.js'
export { ApprovalOrchestrator } from './safety/approval-orchestrator.js'
export type { ApproverProblem } from './safety/approval-orchestrator.js'
export { InMemoryApprovalStore } from './safety/approval-store.js'
export type { ApprovalState, IApprovalStore, StoredApproval } from './safety/approval-store.js'
export { InMemoryApproverDirectory } from './safety/approver-directory.js'
export type { IApproverDirectory } from './safety/approver-directory.js'
export { readYesNo } from './safety/affirmation.js'
export type { YesNo } from './safety/affirmation.js'
export type { ResumeSummary } from './safety/restricted-action-runner.js'
export { ActionGateway } from './gateway/action-gateway.js'
export type {
  ActionGatewayDeps,
  ApprovalAnswerProblem,
  ConfirmationAnswer,
  GatewayContext,
  GatewayTool,
} from './gateway/action-gateway.js'
export { InMemoryActionStore } from './gateway/action-store.js'
export type {
  ActionDecision,
  ActionRecord,
  ActionRequest,
  ActionState,
  Actor,
  DenialReason,
  IActionStore,
} from './gateway/action-store.js'

// Tracing
export type {
  ITracer,
  ITrace,
  ISpan,
  GenerationParams,
  TracerStartParams,
} from './tracing/types.js'
export { NoopTracer, NoopTrace, NoopSpan } from './tracing/noop-tracer.js'
export { LangfuseTracer } from './tracing/langfuse-tracer.js'
export type { LangfuseClientLike } from './tracing/langfuse-tracer.js'
