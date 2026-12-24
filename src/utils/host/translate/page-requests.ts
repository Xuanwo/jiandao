import { logger } from "@/utils/logger"
import { sendMessage } from "@/utils/message"

let controller = new AbortController()

/** Aborted once the page no longer needs the translations requested up to now. */
export function currentPageRequests(): AbortSignal {
  return controller.signal
}

export function cancelPageRequests(): void {
  // The signal also stops requests that still wait for the summary and have not reached the background.
  controller.abort()
  controller = new AbortController()
  void sendMessage("cancelPageTranslationRequests").catch(error => logger.warn("Failed to cancel translation requests", error))
}
