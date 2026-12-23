import type { CachedWebPageContext } from "./webpage-context"
import type { ProviderConfig } from "@/types/config/provider"
import { sendMessage } from "@/utils/message"

const SUMMARY_WAIT_MS = 5_000
let summaries = new WeakMap<CachedWebPageContext, Map<string, Promise<string | null>>>()

/** Start a new translation session, so an earlier summary failure can be retried. */
export function resetWebPageSummaryWait(): void {
  summaries = new WeakMap()
}

export async function getOrGenerateWebPageSummary(
  webPageContext: CachedWebPageContext | null,
  providerConfig: ProviderConfig,
  enableAIContentAware: boolean,
): Promise<string | null> {
  if (!enableAIContentAware || !webPageContext) {
    return null
  }

  const { webTitle, webContent } = webPageContext
  if (!webTitle.trim() || !webContent.trim()) {
    return null
  }

  let byProvider = summaries.get(webPageContext)
  if (!byProvider) {
    byProvider = new Map()
    summaries.set(webPageContext, byProvider)
  }
  const key = JSON.stringify(providerConfig)
  const existing = byProvider.get(key)
  if (existing)
    return existing

  const pending = sendMessage("getOrGenerateWebPageSummary", {
    webTitle,
    webContent,
    providerConfig,
  }).then(summary => summary || null, () => null)

  // Context is optional. Let visible paragraphs start even if the summary stalls.
  let timer: ReturnType<typeof setTimeout>
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, SUMMARY_WAIT_MS, null)
  })
  const bounded = Promise.race([pending, deadline])
  byProvider.set(key, bounded)

  // Paragraphs encountered later can use the completed summary, if available.
  void pending.then((summary) => {
    clearTimeout(timer)
    byProvider.set(key, Promise.resolve(summary))
  })
  return bounded
}
