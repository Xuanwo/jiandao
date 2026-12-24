import type { Config } from "@/types/config/config"
import type { ProviderConfig } from "@/types/config/provider"
import type { WebPagePromptContext } from "@/types/content"
import type { PromptResolver } from "@/utils/host/translate/api/ai"
import { BATCH_SEPARATOR, BATCH_SEPARATOR_LINE_PATTERN } from "@/utils/constants/prompt"
import { DEFAULT_MAX_CHARACTER_PER_BATCH, DEFAULT_MAX_ITEMS_PER_BATCH, INITIAL_REQUEST_RATE, MAX_CONCURRENT_PLAIN_HTTP_REQUESTS, MAX_REQUEST_RATE, MIN_REQUEST_RATE, REQUEST_BURST_SECONDS, STALLED_AFTER_TIMEOUTS } from "@/utils/constants/translate"
import { generateArticleSummary } from "@/utils/content/summary"
import { cleanText } from "@/utils/content/utils"
import { cacheDb } from "@/utils/db/cache-db"
import { sha256Hex, stringHash } from "@/utils/hash"
import { executeTranslate } from "@/utils/host/translate/execute-translate"
import { normalizePromptContextValue } from "@/utils/host/translate/translate-text"
import { logger } from "@/utils/logger"
import { onMessage } from "@/utils/message"
import { getTranslatePrompt } from "@/utils/prompts/translate"
import { resolveBaseURL } from "@/utils/providers/request"
import { BatchQueue } from "@/utils/request/batch-queue"
import { ConnectionSlots } from "@/utils/request/connection-slots"
import { Pace } from "@/utils/request/pace"
import { RequestQueue } from "@/utils/request/request-queue"
import { getRequestErrorMeta } from "@/utils/request/retry-policy"
import { serviceLimitsKey, ServiceLimitsStore } from "@/utils/request/service-limits"
import { pageRequestSignal } from "./page-requests"

export function parseBatchResult(result: string): string[] {
  return result.trim().split(BATCH_SEPARATOR_LINE_PATTERN).map(t => t.trim())
}

export async function executeBatchTranslation<TContext>(
  dataList: TranslateBatchData<TContext>[],
  promptResolver: PromptResolver<TContext>,
  signal?: AbortSignal,
): Promise<string[]> {
  const { langConfig, providerConfig, context } = dataList[0]
  const texts = dataList.map(d => d.text)

  const batchText = texts.join(`\n\n${BATCH_SEPARATOR}\n\n`)
  const result = await executeTranslate(batchText, langConfig, providerConfig, promptResolver, { isBatch: true, context, signal })
  return parseBatchResult(result)
}

async function getOrGenerateWebPageSummary(
  webTitle: string,
  webContent: string,
  providerConfig: ProviderConfig,
  requestQueue: RequestQueue,
  pageSignal: AbortSignal | undefined,
): Promise<string | null> {
  const preparedText = cleanText(webContent)
  if (!preparedText) {
    return null
  }

  const textHash = await sha256Hex(preparedText)
  const cacheKey = await sha256Hex(webTitle, textHash, JSON.stringify(providerConfig))

  const cached = await cacheDb.articleSummaryCache.get(cacheKey)
  if (cached) {
    return cached.summary
  }

  const thunk = async (signal: AbortSignal) => {
    const cachedAgain = await cacheDb.articleSummaryCache.get(cacheKey)
    signal.throwIfAborted()
    if (cachedAgain) {
      return cachedAgain.summary
    }

    const summary = await generateArticleSummary(webTitle, webContent, providerConfig, signal)
    signal.throwIfAborted()
    if (!summary) {
      return ""
    }

    await cacheDb.articleSummaryCache.put({
      key: cacheKey,
      summary,
      createdAt: new Date(),
    })

    return summary
  }

  try {
    // An optional summary failure still informs the shared pace, but must not retry or drain translations.
    const summary = await requestQueue.enqueue(thunk, Date.now(), cacheKey, {
      retryPolicy: { decide: () => ({ action: "fail" }) },
      signals: [pageSignal],
    })
    return summary || null
  }
  catch (error) {
    const { kind, statusCode } = getRequestErrorMeta(error)
    logger.warn("Failed to get/generate summary", { kind, statusCode })
    return null
  }
}

export interface TranslateBatchData<TContext = unknown> {
  text: string
  langConfig: Config["language"]
  providerConfig: ProviderConfig
  hash: string
  scheduleAt: number
  context?: TContext
  /** Aborted when the page that asked no longer needs the translation. */
  signal?: AbortSignal
}

/**
 * One request queue per service and model, each with the pace that service
 * tolerates. The pace and the batch sizes a service handles are learned while
 * translating and kept in `limits`, so the next session starts from them
 * instead of probing again (design/Adaptive.html).
 */
function createTranslationQueues<TContext>(promptResolver: PromptResolver<TContext>, limits: ServiceLimitsStore) {
  const requestQueues = new Map<string, RequestQueue>()
  const slotsByOrigin = new Map<string, ConnectionSlots>()

  /** The browser shares its connections to a host between all services and models on it. */
  const connectionSlotsFor = (providerConfig: ProviderConfig): ConnectionSlots | undefined => {
    const baseURL = resolveBaseURL(providerConfig) ?? ""
    const origin = URL.canParse(baseURL) ? new URL(baseURL).origin : ""
    if (!origin.startsWith("http://"))
      return undefined
    let slots = slotsByOrigin.get(origin)
    if (!slots) {
      slots = new ConnectionSlots(MAX_CONCURRENT_PLAIN_HTTP_REQUESTS)
      slotsByOrigin.set(origin, slots)
    }
    return slots
  }

  const requestQueueFor = (providerConfig: ProviderConfig): RequestQueue => {
    const key = serviceLimitsKey(providerConfig)
    let queue = requestQueues.get(key)
    if (!queue) {
      const pace = new Pace(
        { minRate: MIN_REQUEST_RATE, maxRate: MAX_REQUEST_RATE, burstSeconds: REQUEST_BURST_SECONDS },
        limits.get(key)?.pace ?? { rate: INITIAL_REQUEST_RATE, ceiling: null },
        state => limits.update(key, { pace: state }),
      )
      queue = new RequestQueue({
        rate: pace.rate,
        capacity: pace.capacity,
        // Allow slow non-streaming responses while bounding a stalled request.
        timeoutMs: 60_000,
        maxRetries: 2,
        baseRetryDelayMs: 1_000,
        slots: connectionSlotsFor(providerConfig),
        stalledAfter: STALLED_AFTER_TIMEOUTS,
        pace,
      })
      requestQueues.set(key, queue)
    }
    return queue
  }

  const batchQueue = new BatchQueue<TranslateBatchData<TContext>, string>({
    maxCharactersPerBatch: DEFAULT_MAX_CHARACTER_PER_BATCH,
    maxItemsPerBatch: DEFAULT_MAX_ITEMS_PER_BATCH,
    batchDelay: 100,
    enableFallbackToIndividual: true,
    getBatchKey: (data) => {
      return stringHash(
        `${data.langConfig.sourceCode}-${data.langConfig.targetCode}-${data.providerConfig.id}`,
        data.context ? JSON.stringify(data.context) : "",
      )
    },
    // Batch sizes a service has shown it cannot handle stay small for that service, across sessions.
    getLimitKey: data => serviceLimitsKey(data.providerConfig),
    learnedLimits: key => limits.get(key)?.batch,
    onLimitsLearned: (key, batch) => limits.update(key, { batch }),
    getCharacters: data => data.text.length,
    executeBatch: async (dataList) => {
      const hash = await sha256Hex(...dataList.map(d => d.hash))
      const earliestScheduleAt = Math.min(...dataList.map(d => d.scheduleAt))

      const batchThunk = async (signal: AbortSignal): Promise<string[]> => {
        return await executeBatchTranslation(dataList, promptResolver, signal)
      }

      return requestQueueFor(dataList[0].providerConfig).enqueue(batchThunk, earliestScheduleAt, hash, { signals: dataList.map(d => d.signal) })
    },
    executeIndividual: async (data) => {
      const { text, langConfig, providerConfig, hash, scheduleAt, context } = data
      const thunk = async (signal: AbortSignal) => {
        return executeTranslate(text, langConfig, providerConfig, promptResolver, { context, signal })
      }
      return requestQueueFor(providerConfig).enqueue(thunk, scheduleAt, hash, { signals: [data.signal] })
    },
    onError: (error, context) => {
      if (error.name === "AbortError")
        return
      const errorType = context.isFallback ? "Individual request" : "Batch request"
      const { kind, statusCode } = getRequestErrorMeta(error)
      logger.error(`${errorType} failed`, { retry: context.retryCount, kind, statusCode })
    },
  })

  const discardAbandoned = () => {
    for (const queue of requestQueues.values())
      queue.discardAbandoned()
  }

  return { requestQueueFor, batchQueue, discardAbandoned }
}

/** Returns the function that cancels the requests whose pages no longer need them. */
export function setUpWebPageTranslationQueue(): () => void {
  const limits = new ServiceLimitsStore()
  const { requestQueueFor, batchQueue, discardAbandoned } = createTranslationQueues(getTranslatePrompt, limits)

  onMessage("enqueueTranslateRequest", async (message) => {
    const { data: { text, langConfig, providerConfig, scheduleAt, hash, lateSummaryHash, webTitle, webDescription, webContent, webSummary } } = message
    // Before any await: a cancellation that arrives while the cache is read must reach this request.
    const signal = pageRequestSignal(message.sender)

    // Check cache first
    if (hash) {
      const cached = await cacheDb.translationCache.get(hash)
        ?? (lateSummaryHash ? await cacheDb.translationCache.get(lateSummaryHash) : undefined)
      if (cached) {
        return cached.translation
      }
    }

    let result = ""
    const context: WebPagePromptContext = {
      webTitle: normalizePromptContextValue(webTitle),
      webDescription: normalizePromptContextValue(webDescription),
      webContent: normalizePromptContextValue(webContent),
      webSummary: normalizePromptContextValue(webSummary),
    }

    // Learned limits decide the first batch size and pace, so they must be read before the first request.
    await limits.load()
    const data = { text, langConfig, providerConfig, hash, scheduleAt, context, signal }
    result = await batchQueue.enqueue(data)

    // Cache the translation result if successful
    if (result && hash) {
      const createdAt = new Date()
      await cacheDb.translationCache.put({ key: hash, translation: result, createdAt })
      if (lateSummaryHash && !context.webSummary)
        await cacheDb.translationCache.put({ key: lateSummaryHash, translation: result, createdAt })
    }

    return result
  })

  onMessage("getOrGenerateWebPageSummary", async (message) => {
    const { webTitle, webContent, providerConfig } = message.data
    const signal = pageRequestSignal(message.sender)

    if (!webTitle || !webContent) {
      return null
    }

    await limits.load()
    return await getOrGenerateWebPageSummary(webTitle, webContent, providerConfig, requestQueueFor(providerConfig), signal)
  })

  return discardAbandoned
}
