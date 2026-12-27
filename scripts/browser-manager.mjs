import { spawn } from "node:child_process"
import fs from "node:fs"
import { LocalWebSocket } from "../lib/ws-client.mjs"

const DEFAULT_CDP_PORT = 29230
const CHROME_PROFILE_DIR = "C:/Users/Xyn/.copilot-mcp-bridge/chrome-profile"

export class BrowserManager {
  constructor() {
    this._chromeChild = null
  }

  async  launch() {
    const bin = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
    if (!fs.existsSync(bin)) throw new Error("Browser not found")

    fs.mkdirSync(CHROME_PROFILE_DIR, { recursive: true })
    
    const args = [
      `--remote-debugging-port=${DEFAULT_CDP_PORT}`,
      `--user-data-dir=${CHROME_PROFILE_DIR}`,
      "--no-first-run",
      "--no-default-browser-check",
      "https://copilot.cloud.microsoft/chat/",
    ]
    
    this._chromeChild = spawn(bin, args, { detached: true, stdio: "ignore" })
    this._chromeChild.unref()
    console.log(`Browser launched with PID: ${this._chromeChild.pid}`)
  }

  async getCdpTargets() {
    const res = await fetch(`http://127.0.0.1:${DEFAULT_CDP_PORT}/json/list`)
    return await res.json()
  }
}
