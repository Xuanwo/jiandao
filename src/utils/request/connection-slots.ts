/**
 * Limits how many requests run at once across every queue that uses the same
 * host. Queues that find no free slot are resumed in turn, so a long backlog
 * in one queue does not keep the others waiting.
 */
export class ConnectionSlots {
  private used = 0
  private readonly blocked = new Set<() => void>()

  constructor(private readonly limit: number) {}

  /** Takes a slot. Without a free one, returns false and calls `resume` once when it is this caller's turn. */
  acquire(resume: () => void): boolean {
    if (this.used >= this.limit) {
      this.blocked.add(resume)
      return false
    }
    this.used++
    return true
  }

  release() {
    this.used--
    // A resumed queue may have nothing to send any more, so go on until the slot is taken.
    for (const resume of [...this.blocked]) {
      if (this.used >= this.limit)
        return
      this.blocked.delete(resume)
      resume()
    }
  }
}
