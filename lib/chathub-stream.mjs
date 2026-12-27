/**
 * SignalR Chathub stream parser / turn tracker.
 *
 * Copilot's web UI talks to `substrate.office.com/m365Copilot/Chathub` over a
 * SignalR JSON Hub Protocol WebSocket (records separated by ASCII RS 0x1E).
 * When a prompt is submitted the page emits an invocation frame:
 *
 *   { type: 4, invocationId: "0", target: "chat", arguments: [{ requestId, message: { text, ... } }] }
 *
 * The server then streams updates (type 1 `update`), a finalised item (type 2)
 * and finally a completion frame (type 3) carrying the invocationId.  The
 * completion frame is an authoritative "turn finished" signal, unlike DOM
 * stability polling which is vulnerable to slow renders and timers.
 */

const RECORD_SEPARATOR = "\u001e"

// Message types that are progress/status/control messages, not the final answer.
const CONTROL_MESSAGE_TYPES = new Set([
  "Progress",
  "EarlyProgress",
  "NetworkInfo",
  "ReferencesListComplete",
  "References",
  "HintInvocation",
  "Throttling",
  "InternalSearchQuery",
  "InternalSearchResult",
  "SemanticSearch",
  "Context",
  "SuggestedFollowups",
  "ActionRequest",
  "Ads",
  "Disengaged",
  "EndOfRequest",
  "ClearConversation",
  "ConversationStarter",
  "FollowUp",
])

export function isChathubUrl(url) {
  return /substrate\.office\.com\/m365Copilot\/Chathub/i.test(String(url || ""))
}

export function parseSignalRPayload(payloadData) {
  if (typeof payloadData !== "string" || !payloadData) return []
  const out = []
  for (const part of payloadData.split(RECORD_SEPARATOR)) {
    if (!part.trim()) continue
    try {
      const obj = JSON.parse(part)
      if (obj && typeof obj === "object") out.push(obj)
    } catch {
      // Ignore malformed / non-JSON frames (keep-alive, handshake noise)
    }
  }
  return out
}

function isAnswerMessage(m) {
  if (!m || typeof m !== "object") return false
  if (m.author !== "bot") return false
  if (typeof m.text !== "string" || !m.text.length) return false
  const mt = m.messageType
  if (mt && CONTROL_MESSAGE_TYPES.has(mt)) return false
  return true
}

export class ChatStreamTracker {
  /**
   * @param {object} [options]
   * @param {(delta: string) => void} [options.onDelta]
   * @param {string} [options.expectedPrompt] optional prompt text used only for diagnostics
   */
  constructor({ onDelta = null, expectedPrompt = "" } = {}) {
    this.onDelta = typeof onDelta === "function" ? onDelta : null
    this.expectedPrompt = String(expectedPrompt || "")
    this.reset()
  }

  reset() {
    this.active = false
    this.promptSent = false
    this.invocationId = null
    this.requestId = null
    this.clientCorrelationId = null
    this.socketRequestId = null
    this.expectedPromptMatched = null
    this.streamText = ""
    this.finalText = null
    this.emittedText = ""
    this.lastUpdateSeen = false
    this.itemReceived = false
    this.completed = false
    this.completionReason = null
    this.frameCount = 0
    this.updateCount = 0
  }

  get text() {
    return this.finalText ?? this.streamText
  }

  _emitAppend(nextText) {
    if (typeof nextText !== "string") return
    if (nextText === this.emittedText) return
    if (nextText.startsWith(this.emittedText)) {
      const delta = nextText.slice(this.emittedText.length)
      this.emittedText = nextText
      if (delta) this.onDelta?.(delta)
      return
    }
    // Text changed non-monotonically (e.g. server replaced a draft). Keep the
    // new value as the stream text but do not emit a bogus delta prefix; if the
    // new value extends nothing we still let the final result carry it.
    this.emittedText = nextText
  }

  _setStreamText(nextText, { authoritative = false } = {}) {
    if (typeof nextText !== "string" || !nextText) return
    if (nextText === this.streamText) return
    if (nextText.startsWith(this.streamText)) {
      this.streamText = nextText
      this._emitAppend(nextText)
      return
    }
    if (this.streamText.startsWith(nextText)) {
      // Shorter duplicate/progress snapshot - ignore so streaming never shrinks.
      return
    }
    // Divergent replacement: keep the new value for the final result but do
    // not emit a deltas that would duplicate already-streamed content.
    this.streamText = nextText
    this.emittedText = nextText
  }

  _appendCursor(chunk) {
    if (typeof chunk !== "string" || !chunk) return
    this._setStreamText(this.streamText + chunk)
  }

  _handleSent(obj, context) {
    if (obj.type !== 4) return
    if (String(obj.target || "").toLowerCase() !== "chat") return
    if (this.promptSent) return
    const rawArgs = obj.arguments
    const args = Array.isArray(rawArgs) ? rawArgs : []
    const arg0 = args[0] && typeof args[0] === "object" ? args[0] : {}
    this.invocationId = String(obj.invocationId ?? arg0.invocationId ?? "0")
    this.requestId = arg0.requestId || arg0.clientCorrelationId || null
    this.clientCorrelationId = arg0.clientCorrelationId || null
    this.socketRequestId = context?.requestId || null
    const msgText = arg0.message && typeof arg0.message === "object" ? arg0.message.text : null
    if (this.expectedPrompt && typeof msgText === "string") {
      this.expectedPromptMatched = msgText === this.expectedPrompt || msgText.trim() === this.expectedPrompt.trim()
    }
    this.promptSent = true
    this.active = true
  }

  _handleUpdateArg(arg, context) {
    if (!arg || typeof arg !== "object") return
    if (arg.requestId && this.requestId && arg.requestId !== this.requestId) return
    this.updateCount += 1

    if (typeof arg.writeAtCursor === "string" && arg.writeAtCursor.length) {
      this._appendCursor(arg.writeAtCursor)
    }

    if (Array.isArray(arg.messages)) {
      for (const m of arg.messages) {
        if (!isAnswerMessage(m)) continue
        if (m.requestId && this.requestId && m.requestId !== this.requestId) continue
        this._setStreamText(m.text, { authoritative: Boolean(arg.isLastUpdate) })
        if (arg.isLastUpdate) {
          this.lastUpdateSeen = true
          this.finalText = m.text
        }
      }
    }
  }

  _handleRecv(obj, context) {
    if (!this.active) return
    if (context?.requestId && this.socketRequestId && context.requestId !== this.socketRequestId) return
    this.frameCount += 1

    if (obj.type === 1) {
      const args = Array.isArray(obj.arguments) ? obj.arguments : []
      for (const arg of args) this._handleUpdateArg(arg, context)
      return
    }

    if (obj.type === 2) {
      if (obj.invocationId != null && this.invocationId != null && String(obj.invocationId) !== this.invocationId) return
      const item = obj.item && typeof obj.item === "object" ? obj.item : null
      if (!item) return
      if (item.requestId && this.requestId && item.requestId !== this.requestId) return
      this.itemReceived = true
      if (Array.isArray(item.messages)) {
        let answer = null
        for (const m of item.messages) {
          if (isAnswerMessage(m)) answer = m
        }
        if (answer && typeof answer.text === "string" && answer.text) {
          this.finalText = answer.text
          this._setStreamText(answer.text, { authoritative: true })
        }
      }
      return
    }

    if (obj.type === 3) {
      if (obj.invocationId != null && this.invocationId != null && String(obj.invocationId) !== this.invocationId) return
      this.completed = true
      this.completionReason = "signalr_type3"
    }
  }

  /**
   * Feed one CDP WebSocket frame.
   * @param {"sent"|"recv"} direction
   * @param {string} payloadData
   * @param {{ requestId?: string }} [context]
   */
  handleFrame(direction, payloadData, context = {}) {
    const records = parseSignalRPayload(payloadData)
    for (const obj of records) {
      if (direction === "sent") this._handleSent(obj, context)
      else this._handleRecv(obj, context)
    }
    return this
  }

  /** Mark completed manually (e.g. page navigated away / socket closed fallback). */
  finish(reason = "manual") {
    if (!this.completed) {
      this.completed = true
      this.completionReason = reason
    }
  }
}
