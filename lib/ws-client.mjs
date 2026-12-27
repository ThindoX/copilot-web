import crypto from "node:crypto"
import net from "node:net"
import tls from "node:tls"

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
const MAX_FRAME_BYTES = 64 * 1024 * 1024

function buildFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeUInt32BE(Math.floor(len / 2 ** 32), 2)
    header.writeUInt32BE(len >>> 0, 6)
  }
  header[0] = 0x80 | (opcode & 0x0f)
  const mask = crypto.randomBytes(4)
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3]
  return Buffer.concat([header, mask, masked])
}

/**
 * Minimal RFC 6455 WebSocket client with zero dependencies.
 *
 * Node's global WebSocket (undici) routes through the environment HTTP proxy when
 * NODE_USE_ENV_PROXY=1 is set (common on this host with a local Clash-style proxy),
 * which breaks plain `ws://127.0.0.1` CDP connections with a 1006 handshake error.
 * This client speaks directly over node:net / node:tls so loopback CDP always works.
 *
 * Supports: text/binary frames, fragmented messages, masked client frames,
 * ping/pong, close handshake. Browser-like surface: readyState, addEventListener,
 * removeEventListener, send(), close().
 */
export class LocalWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  constructor(url, { timeoutMs = 10_000, headers = {} } = {}) {
    this.url = String(url)
    this.timeoutMs = timeoutMs
    this.extraHeaders = headers
    this.readyState = LocalWebSocket.CONNECTING
    this._socket = null
    this._listeners = new Map()
    this._buffer = Buffer.alloc(0)
    this._fragments = []
    this._fragmentOpcode = 0
    this._handshakeDone = false
    this._connected = false
  }

  addEventListener(type, fn) {
    if (typeof fn !== "function") return
    if (!this._listeners.has(type)) this._listeners.set(type, new Set())
    this._listeners.get(type).add(fn)
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn)
  }

  _emit(type, event = {}) {
    for (const fn of this._listeners.get(type) || []) {
      try {
        fn(event)
      } catch {}
    }
  }

  _fail(err) {
    this._emit("error", { message: err?.message || String(err), error: err })
    this._teardown()
  }

  _teardown() {
    if (this.readyState !== LocalWebSocket.CLOSED) {
      this.readyState = LocalWebSocket.CLOSED
      try {
        this._socket?.destroy()
      } catch {}
      this._socket = null
      this._emit("close", { code: 1006, reason: "" })
    }
  }

  connect() {
    return new Promise((resolve, reject) => {
      let parsed
      try {
        parsed = new URL(this.url)
      } catch {
        reject(new Error(`Invalid WebSocket URL: ${this.url}`))
        return
      }
      if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
        reject(new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`))
        return
      }
      const secure = parsed.protocol === "wss:"
      const host = parsed.hostname.replace(/^\[|\]$/g, "")
      const port = Number(parsed.port) || (secure ? 443 : 80)
      const path = `${parsed.pathname || "/"}${parsed.search || ""}`
      const key = crypto.randomBytes(16).toString("base64")
      const expectedAccept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64")

      let settled = false
      const finishOk = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.readyState = LocalWebSocket.OPEN
        this._emit("open", {})
        resolve()
      }
      const finishErr = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this._fail(err)
        reject(err)
      }

      const socket = secure
        ? tls.connect({ host, port, servername: host, rejectUnauthorized: false })
        : net.connect({ host, port })
      this._socket = socket
      socket.setNoDelay(true)

      const timer = setTimeout(() => {
        finishErr(new Error(`Timed out connecting to WebSocket ${this.url}`))
        try {
          socket.destroy()
        } catch {}
      }, this.timeoutMs)

      socket.on("error", (err) => {
        if (!settled) finishErr(err)
        else this._fail(err)
      })
      socket.on("close", () => {
        if (!settled) finishErr(new Error("WebSocket closed before handshake completed"))
        else if (this.readyState !== LocalWebSocket.CLOSED) {
          this.readyState = LocalWebSocket.CLOSED
          this._emit("close", { code: 1006, reason: "" })
        }
      })

      socket.on("connect", () => {
        const hostHeader = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
        const lines = [
          `GET ${path} HTTP/1.1`,
          `Host: ${hostHeader}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
        ]
        for (const [k, v] of Object.entries(this.extraHeaders || {})) lines.push(`${k}: ${v}`)
        lines.push("", "")
        socket.write(lines.join("\r\n"))
      })

      socket.on("data", (chunk) => {
        this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk
        if (!this._handshakeDone) {
          const idx = this._buffer.indexOf("\r\n\r\n")
          if (idx === -1) {
            if (this._buffer.length > 64 * 1024) finishErr(new Error("Invalid WebSocket handshake response"))
            return
          }
          const head = this._buffer.subarray(0, idx).toString("utf8")
          this._buffer = this._buffer.subarray(idx + 4)
          const statusLine = head.split("\r\n")[0] || ""
          if (!/^HTTP\/1\.1 101\b/.test(statusLine)) {
            finishErr(new Error(`WebSocket handshake failed: ${statusLine}`))
            return
          }
          const headerMap = new Map()
          for (const line of head.split("\r\n").slice(1)) {
            const i = line.indexOf(":")
            if (i > 0) headerMap.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim())
          }
          const accept = headerMap.get("sec-websocket-accept")
          if (accept && accept !== expectedAccept) {
            finishErr(new Error("WebSocket handshake failed: invalid Sec-WebSocket-Accept"))
            return
          }
          this._handshakeDone = true
          finishOk()
        }
        this._drainFrames()
      })
    })
  }

  _drainFrames() {
    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0]
      const b1 = this._buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) {
        if (this._buffer.length < 4) return
        len = this._buffer.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (this._buffer.length < 10) return
        const hi = this._buffer.readUInt32BE(2)
        const lo = this._buffer.readUInt32BE(6)
        len = hi * 2 ** 32 + lo
        offset = 10
      }
      if (len > MAX_FRAME_BYTES) {
        this._fail(new Error(`WebSocket frame too large: ${len} bytes`))
        return
      }
      let maskKey = null
      if (masked) {
        if (this._buffer.length < offset + 4) return
        maskKey = this._buffer.subarray(offset, offset + 4)
        offset += 4
      }
      if (this._buffer.length < offset + len) return
      let payload = this._buffer.subarray(offset, offset + len)
      this._buffer = this._buffer.subarray(offset + len)
      if (maskKey) {
        const copy = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) copy[i] = payload[i] ^ maskKey[i & 3]
        payload = copy
      }
      this._handleFrame(fin, opcode, payload)
      if (this.readyState === LocalWebSocket.CLOSED) return
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      // Close
      this._sendFrame(0x8, payload.subarray(0, 2))
      this.readyState = LocalWebSocket.CLOSING
      try {
        this._socket?.end()
      } catch {}
      this.readyState = LocalWebSocket.CLOSED
      this._emit("close", { code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString("utf8") })
      this._socket?.destroy()
      return
    }
    if (opcode === 0x9) {
      // Ping -> Pong
      this._sendFrame(0xa, payload)
      return
    }
    if (opcode === 0xa) return // Pong
    if (opcode === 0x0) {
      if (this._fragmentOpcode === 0) return
      this._fragments.push(payload)
      if (fin) {
        const full = Buffer.concat(this._fragments)
        const op = this._fragmentOpcode
        this._fragments = []
        this._fragmentOpcode = 0
        this._emitMessage(op, full)
      }
      return
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) {
        this._fragmentOpcode = opcode
        this._fragments = [payload]
        return
      }
      this._emitMessage(opcode, payload)
    }
  }

  _emitMessage(opcode, payload) {
    const data = opcode === 0x1 ? payload.toString("utf8") : payload
    this._emit("message", { data })
  }

  _sendFrame(opcode, payload) {
    if (!this._socket || this._socket.destroyed) throw new Error("WebSocket not connected")
    this._socket.write(buildFrame(opcode, payload))
  }

  send(data) {
    if (this.readyState !== LocalWebSocket.OPEN) throw new Error("WebSocket is not open")
    const payload = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data)
    this._sendFrame(0x1, payload)
  }

  close(code = 1000, reason = "") {
    if (this.readyState === LocalWebSocket.CLOSED || this.readyState === LocalWebSocket.CLOSING) return
    this.readyState = LocalWebSocket.CLOSING
    try {
      const r = Buffer.from(String(reason || ""), "utf8")
      const body = Buffer.alloc(2 + r.length)
      body.writeUInt16BE(code, 0)
      r.copy(body, 2)
      this._sendFrame(0x8, body)
    } catch {}
    try {
      this._socket?.end()
    } catch {}
    this.readyState = LocalWebSocket.CLOSED
    this._emit("close", { code, reason })
    try {
      this._socket?.destroy()
    } catch {}
  }
}
