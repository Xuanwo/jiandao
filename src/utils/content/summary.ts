import type { ProviderConfig } from "@/types/config/provider"
import { requestText } from "@/utils/providers/request"
import { getRequestErrorMeta } from "@/utils/request/retry-policy"
import { recordTranslationDiagnostic } from "@/utils/request/translation-diagnostics"
import { cleanText } from "./utils"

/**
 * Generate a brief summary of article content for translation context
 */
export async function generateArticleSummary(
  title: string,
  textContent: string,
  providerConfig: ProviderConfig,
  signal?: AbortSignal,
): Promise<string | null> {
  const preparedText = cleanText(textContent)

  if (!preparedText) {
    return null
  }

  const prompt = `Summarize the following article in 2-3 sentences. Focus on the main topic and key points. Return ONLY the summary, no explanations or formatting.

Title: ${title}

Content:
${preparedText}`

  try {
    const summary = await requestText(providerConfig, { prompt, temperature: providerConfig.temperature }, { signal })
    return summary.trim()
  }
  catch (error) {
    const { statusCode } = getRequestErrorMeta(error)
    recordTranslationDiagnostic("summary-failure", { status: statusCode ?? 0 }, signal)
    signal?.throwIfAborted()
    return null
  }
}
