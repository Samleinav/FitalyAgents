import type {
  AcceptResponse,
  ApprovalRequest,
  ApprovalResponse,
  IApprovalChannel,
} from '../safety/channels/types.js'

interface Waiting {
  accept: AcceptResponse | undefined
  resolve: (response: ApprovalResponse | null) => void
  timer: ReturnType<typeof setTimeout>
}

/** Approvals somebody reads from a list and answers with a direct call. */
export class InboxChannel implements IApprovalChannel {
  readonly id = 'inbox'
  readonly type = 'webhook' as const
  private readonly waiting = new Map<string, Waiting>()
  private readonly listeners = new Map<string, () => void>()

  async notify(): Promise<void> {}

  waitForResponse(
    request: ApprovalRequest,
    timeoutMs: number,
    accept?: AcceptResponse,
  ): Promise<ApprovalResponse | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finish(request.id, null), timeoutMs)
      timer.unref?.()
      this.waiting.set(request.id, { accept, resolve, timer })
      this.listeners.get(request.id.split(':quorum:')[0]!)?.()
    })
  }

  /** Resolves when an answer to this request can no longer be missed. */
  listening(requestId: string): Promise<void> {
    return new Promise((resolve) => {
      this.listeners.set(requestId, () => {
        this.listeners.delete(requestId)
        // The other copies of a quorum start waiting in this same turn
        setImmediate(resolve)
      })
    })
  }

  cancel(requestId: string): void {
    this.finish(requestId, null)
  }

  /** Returns whether the answer counted. */
  async answer(requestId: string, response: ApprovalResponse): Promise<boolean> {
    const waiting = this.waiting.get(requestId)
    if (!waiting) return false
    if (waiting.accept && !(await waiting.accept(response))) return false

    return this.finish(requestId, response)
  }

  private finish(requestId: string, response: ApprovalResponse | null): boolean {
    const waiting = this.waiting.get(requestId)
    if (!waiting) return false

    clearTimeout(waiting.timer)
    this.waiting.delete(requestId)
    waiting.resolve(response)
    return true
  }
}
