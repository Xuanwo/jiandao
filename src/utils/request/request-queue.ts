import type { Pace } from "./pace"
import type { RequestErrorMeta, RequestRetryPolicy } from "./retry-policy"
import { getRandomUUID } from "@/utils/crypto-polyfill"
import { BinaryHeapPQ } from "./priority-queue"
import { attachRequestErrorMeta, defaultRequestRetryPolicy, getRequestErrorMeta } from "./retry-policy"

/** Limits concurrent requests across queues sharing a host, resuming blocked queues in turn. */
export class ConnectionSlots {
  private used = 0
  private readonly blocked = new Set<() => void>()

  constructor(private readonly limit: number) {}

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
    for (const resume of [...this.blocked]) {
      if (this.used >= this.limit)
        return
      this.blocked.delete(resume)
      resume()
    }
  }
}

export interface RequestTask {
  id: string
  thunk: (signal: AbortSignal) => Promise<any>
  controller?: AbortController
  promise: Promise<any>
  resolve: (value: any) => void
  reject: (error: any) => void
  scheduleAt: number
  createdAt: number
  retryCount: number
  drained: boolean
}

export interface EnqueueOptions {
  retryPolicy?: RequestRetryPolicy
  /**
   * One entry per caller that waits for the result. The task is abandoned once
   * all of them are aborted; an undefined entry never is.
   */
  signals?: (AbortSignal | undefined)[]
}

type QueuedRequestTask = RequestTask & { hash: string, retryPolicy?: RequestRetryPolicy, signals: (AbortSignal | undefined)[] }

function isAbandoned(signals: (AbortSignal | undefined)[]): boolean {
  return signals.every(signal => signal?.aborted)
}

function abandonedError(): Error {
  return new DOMException("The page no longer needs this request", "AbortError")
}

export interface QueueOptions {
  rate: number // tokens/sec
  capacity: number // token bucket size
  timeoutMs: number
  maxRetries: number
  baseRetryDelayMs: number
  /** Tasks without a slot wait in the queue, where `timeoutMs` does not run yet. Unlimited when omitted. */
  slots?: ConnectionSlots
  /** After this many timeouts in a row, waiting tasks fail too instead of each waiting for its own. */
  stalledAfter?: number
  retryPolicy?: RequestRetryPolicy
  /**
   * Lets the service set the pace: `rate` and `capacity` then come from it,
   * and every success or throttled request is reported to it.
   */
  pace?: Pace
}

export class RequestQueue {
  private waitingQueue: BinaryHeapPQ<QueuedRequestTask>
  private waitingTasks = new Map<string, QueuedRequestTask>()
  private executingTasks = new Map<string, QueuedRequestTask>()
  private nextScheduleTimer: NodeJS.Timeout | null = null
  private retryPolicy: RequestRetryPolicy
  private timeoutsInARow = 0
  private readonly resume = () => this.schedule()

  // token bucket
  private bucketTokens: number
  private lastRefill: number

  constructor(private options: QueueOptions) {
    this.options = { ...options }
    this.retryPolicy = options.retryPolicy ?? defaultRequestRetryPolicy
    this.bucketTokens = this.capacity
    this.lastRefill = Date.now()
    this.waitingQueue = new BinaryHeapPQ<QueuedRequestTask>()
  }

  enqueue<T>(thunk: (signal: AbortSignal) => Promise<T>, scheduleAt: number, hash: string, { retryPolicy, signals = [undefined] }: EnqueueOptions = {}): Promise<T> {
    if (isAbandoned(signals))
      return Promise.reject(abandonedError())

    const duplicateTask = this.duplicateTask(hash)
    if (duplicateTask) {
      duplicateTask.signals.push(...signals)
      // console.info(`🔄 Found duplicate task for hash: ${hash}, returning existing promise`)
      return duplicateTask.promise
    }

    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })

    const task: QueuedRequestTask = {
      id: getRandomUUID(),
      hash,
      thunk,
      promise,
      resolve,
      reject,
      scheduleAt,
      createdAt: Date.now(),
      retryCount: 0,
      drained: false,
      retryPolicy,
      signals: [...signals],
    }

    this.waitingTasks.set(hash, task)
    this.waitingQueue.push(task, scheduleAt)

    // console.info(`✅ Task ${task.id} added to queue. Queue size: ${this.waitingQueue.size()}, waiting: ${this.waitingTasks.size}, executing: ${this.executingTasks.size}`)

    this.schedule()
    return promise
  }

  private get rate(): number {
    return this.options.pace?.rate ?? this.options.rate
  }

  private get capacity(): number {
    return this.options.pace?.capacity ?? this.options.capacity
  }

  /** Cancels every task that no caller waits for any more. */
  discardAbandoned() {
    const abandoned = this.takeWaiting(task => isAbandoned(task.signals))
    for (const task of this.executingTasks.values()) {
      if (isAbandoned(task.signals)) {
        this.executingTasks.delete(task.hash)
        abandoned.push(task)
      }
    }
    for (const task of abandoned)
      this.rejectDrainedTask(task, abandonedError())
  }

  private schedule() {
    this.refillTokens()

    let blocked = false
    while (this.bucketTokens >= 1 && this.waitingQueue.size() > 0) {
      const now = Date.now()

      const task = this.waitingQueue.peek()
      if (task && task.scheduleAt <= now) {
        blocked = this.options.slots?.acquire(this.resume) === false
        if (blocked)
          break
        this.waitingQueue.pop()
        this.waitingTasks.delete(task.hash)
        this.executingTasks.set(task.hash, task)
        this.bucketTokens--
        void this.executeTask(task)
      }
      else {
        break
      }
    }

    if (this.nextScheduleTimer) {
      clearTimeout(this.nextScheduleTimer)
      this.nextScheduleTimer = null
    }

    // Without a free slot, `resume` schedules again; a timer would only spin.
    if (!blocked && this.waitingQueue.size() > 0) {
      const nextTask = this.waitingQueue.peek()
      if (nextTask) {
        const now = Date.now()
        const delayUntilScheduled = Math.max(0, nextTask.scheduleAt - now)
        const msUntilNextToken = this.bucketTokens >= 1 ? 0 : Math.ceil((1 - this.bucketTokens) / this.rate * 1000)
        const delay = Math.max(delayUntilScheduled, msUntilNextToken)

        this.nextScheduleTimer = setTimeout(() => {
          this.nextScheduleTimer = null
          this.schedule()
        }, delay)
      }
    }
  }

  private async executeTask(task: QueuedRequestTask) {
    // console.info(`🏃 Starting execution of task ${task.id} (attempt ${task.retryCount + 1}) at ${Date.now()}`)

    let timeoutId: NodeJS.Timeout | null = null
    const controller = new AbortController()
    task.controller = controller

    try {
      // Create a timeout promise
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          // console.info(`⏰ Task ${task.id} timed out after ${this.options.timeoutMs}ms`)
          // Retrying an expired local deadline would prolong a stalled translation.
          reject(attachRequestErrorMeta(new Error(`Task ${task.id} timed out after ${this.options.timeoutMs}ms`), { kind: "timeout", isRetryable: false }))
          controller.abort()
        }, this.options.timeoutMs)
      })

      // Race between the actual task and timeout
      const result = await Promise.race([
        task.thunk(controller.signal),
        timeoutPromise,
      ])

      // Clear timeout if task completed successfully
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = null
      }

      // console.info(`✅ Task ${task.id} completed successfully at ${Date.now()}`)
      if (!task.drained) {
        this.recordSuccess()
        task.resolve(result)
      }
    }
    catch (error) {
      // Clear timeout if it hasn't fired yet
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = null
      }

      // console.error(`❌ Task ${task.id} failed at ${Date.now()}:`, error)

      if (task.drained) {
        return
      }

      const timedOut = controller.signal.aborted
      this.timeoutsInARow = timedOut ? this.timeoutsInARow + 1 : 0
      this.recordFailure(getRequestErrorMeta(error), timedOut)

      const now = Date.now()
      const decision = (task.retryPolicy ?? this.retryPolicy).decide(error, {
        retryCount: task.retryCount,
        maxRetries: this.options.maxRetries,
        baseRetryDelayMs: this.options.baseRetryDelayMs,
        now,
      })

      // Check if we should retry
      if (decision.action === "retry") {
        task.retryCount++
        // Schedule retry
        const retryAt = now + decision.delayMs
        task.scheduleAt = retryAt

        // console.warn(`🔄 Retrying task ${task.id} (attempt ${task.retryCount}/${this.options.maxRetries}) after ${Math.round(decision.delayMs)}ms`)

        // Move task back to waiting queue for retry
        this.waitingTasks.set(task.hash, task)
        this.waitingQueue.push(task, retryAt)
      }
      else {
        // Max retries exceeded, reject the promise
        // console.error(`💀 Task ${task.id} failed permanently after ${this.options.maxRetries} retries`)
        if (decision.failQueue) {
          this.failCurrentBacklog(error)
        }
        else {
          task.reject(error)
          if (this.timeoutsInARow >= (this.options.stalledAfter ?? Infinity)) {
            for (const waiting of this.takeWaiting(() => true))
              this.rejectDrainedTask(waiting, error)
          }
        }
      }
    }
    finally {
      // Ensure timeout is always cleared
      if (timeoutId) {
        clearTimeout(timeoutId)
      }

      task.controller = undefined
      if (this.executingTasks.get(task.hash) === task) {
        this.executingTasks.delete(task.hash)
      }
      this.options.slots?.release()
      this.schedule()
    }
  }

  /** Removes the matching tasks from the waiting queue and returns them. */
  private takeWaiting(matches: (task: QueuedRequestTask) => boolean): QueuedRequestTask[] {
    const taken = [...this.waitingTasks.values()].filter(matches)
    for (const task of taken)
      this.waitingTasks.delete(task.hash)
    this.waitingQueue.clear()
    for (const task of this.waitingTasks.values())
      this.waitingQueue.push(task, task.scheduleAt)
    return taken
  }

  private duplicateTask(hash: string) {
    const duplicateTask = this.waitingTasks.get(hash) ?? this.executingTasks.get(hash)
    if (duplicateTask) {
      return duplicateTask
    }
    return undefined
  }

  private failCurrentBacklog(error: unknown) {
    // Abort listeners can enqueue synchronously. Detach the old backlog first.
    const backlog = [...this.takeWaiting(() => true), ...this.executingTasks.values()]
    this.executingTasks.clear()
    if (this.nextScheduleTimer) {
      clearTimeout(this.nextScheduleTimer)
      this.nextScheduleTimer = null
    }

    for (const task of backlog) {
      this.rejectDrainedTask(task, error)
    }
  }

  private rejectDrainedTask(task: QueuedRequestTask, error: unknown) {
    if (task.drained) {
      return
    }

    task.drained = true
    task.reject(error)
    task.controller?.abort()
  }

  private recordSuccess() {
    this.timeoutsInARow = 0
    this.options.pace?.recordSuccess()
  }

  private recordFailure({ kind, statusCode }: RequestErrorMeta, localDeadline: boolean) {
    const pace = this.options.pace
    if (!pace)
      return
    if (localDeadline || kind === "rate-limit" || kind === "timeout" || statusCode === 429) {
      this.refillTokens()
      if (localDeadline)
        pace.recordLocalDeadline()
      else
        pace.recordThrottle()
      this.bucketTokens = Math.min(this.bucketTokens, this.capacity)
    }
  }

  private refillTokens() {
    const now = Date.now()
    const timeSinceLastRefill = now - this.lastRefill
    const tokensToAdd = (timeSinceLastRefill / 1000) * this.rate
    this.bucketTokens = Math.min(this.bucketTokens + tokensToAdd, this.capacity)

    // if (tokensToAdd > 0.01) { // Only log if meaningful tokens were added
    //   console.log(`🪣 Token bucket refilled: ${oldTokens.toFixed(2)} -> ${this.bucketTokens.toFixed(2)} (+${tokensToAdd.toFixed(2)}) after ${timeSinceLastRefill}ms`)
    // }

    this.lastRefill = now
  }
}
