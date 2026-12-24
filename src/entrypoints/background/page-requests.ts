import type { Message } from "@/utils/message"
import { browser } from "#imports"
import { onMessage } from "@/utils/message"

/** The requests of each frame, by tab ID and frame ID. Aborted when the frame no longer needs them. */
const framesByTab = new Map<number, Map<number, AbortController>>()

/** The signal for a request from this frame; undefined for a sender outside a tab. */
export function pageRequestSignal(sender: Message<"enqueueTranslateRequest">["sender"]): AbortSignal | undefined {
  const tabId = sender?.tab?.id
  if (tabId === undefined)
    return undefined
  const frameId = sender?.frameId ?? 0
  let frames = framesByTab.get(tabId)
  if (!frames)
    framesByTab.set(tabId, frames = new Map())
  let controller = frames.get(frameId)
  if (!controller)
    frames.set(frameId, controller = new AbortController())
  return controller.signal
}

function abortTab(tabId: number) {
  for (const controller of framesByTab.get(tabId)?.values() ?? [])
    controller.abort()
  framesByTab.delete(tabId)
}

function abortFrame(tabId: number, frameId: number) {
  framesByTab.get(tabId)?.get(frameId)?.abort()
  framesByTab.get(tabId)?.delete(frameId)
}

/** Calls `discardAbandoned` whenever a page stops translating, navigates away or closes. */
export function setupPageRequestCancellation(discardAbandoned: () => void) {
  onMessage("cancelPageTranslationRequests", ({ sender }) => {
    if (sender?.tab?.id === undefined)
      return
    abortFrame(sender.tab.id, sender.frameId ?? 0)
    discardAbandoned()
  })

  // A page that goes away cannot be relied on to send the message above.
  browser.tabs.onRemoved.addListener((tabId) => {
    abortTab(tabId)
    discardAbandoned()
  })
  browser.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
    if (frameId === 0)
      abortTab(tabId)
    else
      abortFrame(tabId, frameId)
    discardAbandoned()
  })
}
