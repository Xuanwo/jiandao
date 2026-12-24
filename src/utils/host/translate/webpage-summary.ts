import type { CachedWebPageContext } from "./webpage-context"
import type { ProviderConfig } from "@/types/config/provider"
import { sendMessage } from "@/utils/message"

const SUMMARY_WAIT_MS = 5_000
let summaries = new WeakMap<CachedWebPageContext, Map<string, Promise<string | null>>>()

export function resetWebPageSummaryWait(): void {
  summaries = new WeakMap()
}

export async function getOrGenerateWebPageSummary(
  webPageContext: CachedWebPageContext | null,
  providerConfig: ProviderConfig,
  enableAIContentAware: boolean,
): Promise<string | null> {
  if (!enableAIContentAware || !webPageContext)
    return null

  const { webTitle, webContent } = webPageContext
  if (!webTitle.trim() || !webContent.trim())
    return null

  const byProvider = summaries.get(webPageContext) ?? new Map<string, Promise<string | null>>()
  summaries.set(webPageContext, byProvider)
  const key = JSON.stringify(providerConfig)
  const existing = byProvider.get(key)
  if (existing)
    return existing

  const pending = sendMessage("getOrGenerateWebPageSummary", { webTitle, webContent, providerConfig })
    .then(summary => summary || null, () => null)
  let timer: ReturnType<typeof setTimeout>
  const bounded = Promise.race([pending, new Promise<null>(resolve => void (timer = setTimeout(resolve, SUMMARY_WAIT_MS, null)))])
  byProvider.set(key, bounded)
  void pending.then((summary) => {
    clearTimeout(timer)
    byProvider.set(key, Promise.resolve(summary))
  })
  return bounded
}
