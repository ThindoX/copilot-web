import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { LocalWebSocket } from "./ws-client.mjs"

const POLL_MS = 500
const CLOSE_WAIT_MS = 3000

function parseArgs() {
  try {
    const raw = process.env.COPILOT_WATCHDOG_CFG || process.argv[2] || ""
    const cfg = JSON.parse(raw)
    if (!cfg || !Number.isInteger(cfg.parentPid) || !cfg.recordFile || !cfg.token) return null
    return cfg
  } catch {
    return null
  }
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
}

function readRecord(recordFile) {
  try {
    if (!fs.existsSync(recordFile)) return null
    return JSON.parse(fs.readFileSync(recordFile, "utf8"))
  } catch {
    return null
  }
}

function removeRecordIfToken(recordFile, token) {
  try {
    const rec = readRecord(recordFile)
    if (rec && rec.token === token) {
      fs.rmSync(recordFile, { force: true })
    }
  } catch {}
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function isCdpAlive(cdpBase) {
  try {
    const res = await fetch(`${cdpBase}/json/version`, { signal: AbortSignal.timeout(1000) })
    return res.ok
  } catch {
    return false
  }
}

async function sendBrowserClose(cdpBase) {
  const res = await fetch(`${cdpBase}/json/version`, { signal: AbortSignal.timeout(1500) })
  if (!res.ok) return false
  const ver = await res.json().catch(() => null)
  const wsUrl = ver?.webSocketDebuggerUrl
  if (!wsUrl) return false
  const ws = new LocalWebSocket(wsUrl, { timeoutMs: 2000 })
  try {
    await ws.connect()
    ws.send(JSON.stringify({ id: 1, method: "Browser.close", params: {} }))
    await sleep(150)
    return true
  } catch {
    return false
  } finally {
    try {
      ws.close()
    } catch {}
  }
}

function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      })
    } catch {}
    return
  }
  try {
    process.kill(pid, "SIGTERM")
  } catch {}
}

async function shutdownBrowser(cfg) {
  const current = readRecord(cfg.recordFile)
  if (!current || current.token !== cfg.token) return

  const cdpBase = String(current.cdpUrl || cfg.cdpUrl || "").replace(/\/+$/, "")
  const browserPid = Number(current.pid || cfg.browserPid || 0)

  if (cdpBase) {
    await sendBrowserClose(cdpBase).catch(() => false)
  }

  const deadline = Date.now() + CLOSE_WAIT_MS
  while (Date.now() < deadline) {
    const pidUp = browserPid > 0 ? isAlive(browserPid) : false
    const cdpUp = cdpBase ? await isCdpAlive(cdpBase) : false
    if (!pidUp && !cdpUp) {
      removeRecordIfToken(cfg.recordFile, cfg.token)
      return
    }
    await sleep(200)
  }

  // Re-check ownership token before force killing.
  const stillMine = readRecord(cfg.recordFile)
  if (!stillMine || stillMine.token !== cfg.token) return
  if (browserPid > 0 && isAlive(browserPid)) {
    killPidTree(browserPid)
  }
  removeRecordIfToken(cfg.recordFile, cfg.token)
}

async function main() {
  const cfg = parseArgs()
  if (!cfg) process.exit(0)

  while (true) {
    const rec = readRecord(cfg.recordFile)
    if (!rec || rec.token !== cfg.token) {
      // Browser was cleanly closed or adopted by a newer host process.
      process.exit(0)
    }
    if (!isAlive(cfg.parentPid)) {
      await shutdownBrowser(cfg)
      process.exit(0)
    }
    await sleep(POLL_MS)
  }
}

main().catch(() => process.exit(0))
