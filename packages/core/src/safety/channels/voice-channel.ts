import type { IEventBus, Unsubscribe } from '../../types/index.js'
import type {
  AcceptResponse,
  IApprovalChannel,
  ApprovalRequest,
  ApprovalResponse,
  HumanProfile,
} from './types.js'
import { readYesNo } from '../affirmation.js'

/**
 * VoiceApprovalChannel — asks the approver via voice (TTS on the store speaker).
 *
 * Notify: publishes `bus:APPROVAL_VOICE_REQUEST` with a generated prompt.
 * Listen: subscribes to `bus:SPEECH_FINAL` and waits for a plain yes or no from somebody
 *         who may approve. If the person asked gives an unclear answer, asks again.
 */
export class VoiceApprovalChannel implements IApprovalChannel {
  readonly id: string
  readonly type = 'voice' as const

  private readonly bus: IEventBus
  private activeWaits: Map<
    string,
    {
      resolve: (value: ApprovalResponse | null) => void
      unsub: Unsubscribe
      timer: ReturnType<typeof setTimeout>
    }
  > = new Map()
  private readonly asked: Map<string, { approver: HumanProfile; request: ApprovalRequest }> =
    new Map()

  constructor(deps: { bus: IEventBus; id?: string }) {
    this.bus = deps.bus
    this.id = deps.id ?? 'voice'
  }

  async notify(request: ApprovalRequest, approver: HumanProfile): Promise<void> {
    this.asked.set(request.id, { approver, request })
    await this.ask(request, approver, this.buildPrompt(request, approver))
  }

  waitForResponse(
    request: ApprovalRequest,
    timeoutMs: number,
    accept?: AcceptResponse,
  ): Promise<ApprovalResponse | null> {
    return new Promise<ApprovalResponse | null>((resolve) => {
      const timer = setTimeout(() => {
        this.cleanup(request.id)
        resolve(null)
      }, timeoutMs)

      if (typeof timer === 'object' && 'unref' in timer) {
        timer.unref()
      }

      const unsub = this.bus.subscribe('bus:SPEECH_FINAL', async (data) => {
        const event = data as {
          session_id: string
          text: string
          speaker_id?: string
        }

        // Check if the speaker matches the expected approver
        if (!event.speaker_id) return
        const expectedApproverId = request.context.expected_approver_id
        if (typeof expectedApproverId === 'string' && event.speaker_id !== expectedApproverId) {
          return
        }

        const answer = readYesNo(event.text)
        if (answer === 'none') return
        if (answer === 'unclear') {
          const asked = this.asked.get(request.id)
          if (asked?.approver.id === event.speaker_id) {
            const prompt = this.buildPrompt(asked.request, asked.approver)
            await this.ask(asked.request, asked.approver, `No entendí. ${prompt} Diga sí o no.`)
          }
          return
        }

        const response: ApprovalResponse = {
          approved: answer === 'yes',
          approver_id: event.speaker_id,
          channel_used: 'voice',
          reason: answer === 'no' ? event.text : undefined,
          timestamp: Date.now(),
        }
        if (accept && !(await accept(response))) return

        this.cleanup(request.id)
        resolve(response)
      })

      this.activeWaits.set(request.id, { resolve, unsub, timer })
    })
  }

  cancel(requestId: string): void {
    const wait = this.activeWaits.get(requestId)
    if (wait) {
      this.cleanup(requestId)
      wait.resolve(null)
    }
  }

  // ── Private ──────────────────────────────────────────────────────────

  private async ask(
    request: ApprovalRequest,
    approver: HumanProfile,
    promptText: string,
  ): Promise<void> {
    await this.bus.publish('bus:APPROVAL_VOICE_REQUEST', {
      event: 'APPROVAL_VOICE_REQUEST',
      request_id: request.id,
      draft_id: request.draft_id,
      approver_id: approver.id,
      prompt_text: promptText,
    })
  }

  private buildPrompt(request: ApprovalRequest, approver: HumanProfile): string {
    const amountStr = request.amount != null ? ` de ₡${request.amount.toLocaleString()}` : ''
    const details = Object.entries(request.params ?? {})
      .filter(([key, value]) => key !== 'amount' && value != null)
      .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`)
      .join(', ')
    return `${approver.name}, ¿aprueba ${request.action}${amountStr}${details ? ` (${details})` : ''}?`
  }

  private cleanup(requestId: string): void {
    this.asked.delete(requestId)
    const wait = this.activeWaits.get(requestId)
    if (wait) {
      clearTimeout(wait.timer)
      wait.unsub()
      this.activeWaits.delete(requestId)
    }
  }
}
