import { execFileSync, spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  COPILOT_ALT_HOSTS,
  COPILOT_CHAT_URL,
  DEFAULT_CDP_PORT,
  DEFAULT_TIMEOUT_MS,
  resolveModelMeta,
} from "./constants.mjs"
import { LocalWebSocket } from "./ws-client.mjs"
import { ChatStreamTracker, isChathubUrl } from "./chathub-stream.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WATCHDOG_PATH = path.join(HERE, "browser-watchdog.mjs")

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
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

function normalizeProfilePath(p) {
  const resolved = path.resolve(String(p || ""))
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

const BROWSER_CANDIDATES = {
  darwin: [
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  win32: [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ],
  linux: [
    "/usr/bin/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ],
}

export function findChromeBinary() {
  const explicit = String(process.env.COPILOT_CHROME_BIN || process.env.CHROME_BIN || "").trim()
  if (explicit && fs.existsSync(explicit)) return explicit
  for (const p of BROWSER_CANDIDATES[process.platform] || []) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function sleep(ms, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Request aborted"))
      return
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(new Error("Request aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.eventListeners = new Set()
  }

  onEvent(fn) {
    if (typeof fn !== "function") return () => {}
    this.eventListeners.add(fn)
    return () => this.eventListeners.delete(fn)
  }

  _emitEvent(method, params) {
    for (const fn of this.eventListeners) {
      try {
        fn(method, params || {})
      } catch {}
    }
  }

  async connect(timeoutMs = 10_000) {
    await new Promise((resolve, reject) => {
      const ws = new LocalWebSocket(this.wsUrl, { timeoutMs })
      this.ws = ws
      let settled = false
      const finish = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve()
      }
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {}
        finish(new Error("Timed out connecting to Chrome CDP WebSocket"))
      }, timeoutMs)

      ws.addEventListener("open", () => finish(null))
      ws.addEventListener("error", (ev) => {
        finish(new Error(ev?.message || "Chrome CDP WebSocket error"))
      })
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data))
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id)
            this.pending.delete(msg.id)
            if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)))
            else res(msg.result)
          } else if (msg.method) {
            this._emitEvent(msg.method, msg.params)
          }
        } catch {}
      })
      ws.addEventListener("close", () => {
        finish(new Error("CDP WebSocket closed"))
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error("CDP WebSocket closed"))
        }
        this.pending.clear()
      })
      Promise.resolve(ws.connect()).catch((err) => finish(err))
    })
    return this
  }

  send(method, params = {}, timeoutMs = 15_000) {
    if (!this.ws || this.ws.readyState !== LocalWebSocket.OPEN) {
      return Promise.reject(new Error("CDP session not open"))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP call timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  async evaluate(expression, { awaitPromise = true, timeoutMs = 15_000 } = {}) {
    const res = await this.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise,
      },
      timeoutMs,
    )
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation error"
      throw new Error(desc)
    }
    return res?.result?.value
  }

  close() {
    this.eventListeners.clear()
    if (this.ws) {
      try {
        this.ws.close()
      } catch {}
      this.ws = null
    }
  }
}

function makeBridgeError(message, httpStatus = 502, code = "upstream_error") {
  const err = new Error(message)
  err.httpStatus = httpStatus
  err.code = code
  return err
}

export function buildMcpTriggerPrompt({ fileId, taskId, totalLines, charCount }) {
  return [
    `[Task ${taskId}]`,
    `Please use the connected MCP server "copilot-web" tool \`read_inbox\` with \`file_id="${fileId}"\` to read the complete prompt (${totalLines} lines, ${charCount} chars).`,
    `If \`HAS_MORE\` is true, call \`read_inbox\` again with \`start_line=NEXT_START_LINE\` until all lines are read.`,
    `Then follow the instructions inside completely and deliver your final response by calling \`write_outbox\` with \`task_id="${taskId}"\` and \`content\` set to your full answer.`,
    `Do not summarize or omit anything when calling \`write_outbox\`.`,
  ].join("\n")
}

// Shadow-DOM-aware helper injected into Copilot page evaluations
const DEEP_DOM_HELPER = `
  function queryAllDeep(selector, root = document) {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      try {
        for (const el of node.querySelectorAll(selector)) {
          if (!seen.has(el)) { seen.add(el); out.push(el); }
        }
      } catch {}
      try {
        for (const el of node.querySelectorAll('*')) {
          if (el.shadowRoot) visit(el.shadowRoot);
        }
      } catch {}
    };
    visit(root);
    return out;
  }
  function isVisible(el) {
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function getBtnText(el) {
    if (!el) return '';
    return String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
  }
  function getElementLabelText(el) {
    if (!el) return '';
    const parts = [];
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) parts.push(aria);
    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const root = el.getRootNode && el.getRootNode();
      for (const id of String(labelledBy).trim().split(/\\s+/)) {
        const ref = (root && root.getElementById && root.getElementById(id)) || document.getElementById(id);
        if (ref) parts.push(ref.textContent || '');
      }
    }
    const title = el.getAttribute && el.getAttribute('title');
    if (title) parts.push(title);
    const txt = getBtnText(el);
    if (txt) parts.push(txt);
    return parts.join(' ').replace(/\\s+/g, ' ').trim();
  }
  function findModeSwitcherButton() {
    // 1. Legacy stable ID
    const legacy = document.getElementById('gptModeSwitcher') || queryAllDeep('#gptModeSwitcher')[0];
    if (legacy) return legacy;

    // 2. Semantic data-testid fallbacks
    const testIdBtn = queryAllDeep(
      '[data-testid*="model-switcher" i], [data-testid*="mode-switcher" i], [data-testid*="model-picker" i], [data-testid*="gptMode" i]'
    ).find(isVisible);
    if (testIdBtn) return testIdBtn;

    // 3. Fluent UI menu button whose accessible label identifies the model selector
    const PICKER_RE = /模型选择器|模型切换|切换模型|选择模型|model\\s*(selector|picker|switcher)|select\\s*(a\\s*)?model|switch\\s*model|choose\\s*model/i;
    const menuBtns = queryAllDeep('button[aria-haspopup="menu"], [role="button"][aria-haspopup="menu"]').filter(isVisible);
    const byAria = menuBtns.find((el) => PICKER_RE.test(getElementLabelText(el)));
    if (byAria) return byAria;

    // 4. Header fallback matching known Copilot mode labels
    const MODE_TEXT_RE = /^(自动|快速响应|快速|深度思考|深入思考|auto|quick\\s*response|quick|think\\s*deeper|deep\\s*thinking|reasoning|claude.*|gpt.*)$/i;
    return menuBtns.find((el) => {
      if (!el.closest || !el.closest('header')) return false;
      const txt = getBtnText(el);
      return Boolean(txt && MODE_TEXT_RE.test(txt));
    }) || null;
  }
`

export const PAGE_INSPECT_SCRIPT = `(() => {
  ${DEEP_DOM_HELPER}
  const url = location.href || "";
  const isLogin = url.includes("login.microsoftonline.com") || url.includes("login.live.com");
  const isCopilot = url.includes("copilot.cloud.microsoft") || url.includes("m365.cloud.microsoft");
  const inputSelectors = [
    '#m365-chat-editor-target-element',
    '[role="textbox"][contenteditable="true"]',
    'textarea[data-testid*="chat"]',
    'textarea[placeholder]',
    'textarea',
    '[contenteditable="true"]'
  ];
  let matchedInputSelector = "";
  for (const sel of inputSelectors) {
    const found = queryAllDeep(sel).find(isVisible);
    if (found) { matchedInputSelector = sel; break; }
  }
  const modeBtn = findModeSwitcherButton();
  const responseSelectors = [
    '[data-testid*="copilot-message"]',
    '[data-testid*="assistant-message"]',
    '.fai-CopilotMessage',
    '[data-author="bot"]',
    '[data-testid="markdown-reply"]',
    'article'
  ];
  let responseCount = 0;
  let matchedResponseSelector = "";
  for (const sel of responseSelectors) {
    const list = queryAllDeep(sel).filter(isVisible);
    if (list.length > responseCount) {
      responseCount = list.length;
      matchedResponseSelector = sel;
    }
  }
  return {
    url,
    title: document.title || "",
    isCopilot,
    isLogin,
    hasInput: Boolean(matchedInputSelector),
    matchedInputSelector,
    matchedResponseSelector,
    responseCount,
    currentModelText: modeBtn ? getBtnText(modeBtn) : "",
  };
})()`

export function buildModelSwitchScript(selectorMode) {
  return `(async () => {
    ${DEEP_DOM_HELPER}
    const mode = ${JSON.stringify(selectorMode || "auto")};
    if (!mode || mode === "auto") return { switched: false, reason: "auto", verified: true };

    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const readyDeadline = Date.now() + 3000;
    while (document.readyState && document.readyState !== "complete" && Date.now() < readyDeadline) {
      await sleepMs(120);
    }

    const btn = findModeSwitcherButton();
    if (!btn) return { switched: false, reason: "no_switcher", verified: false };

    const TEST_ID_MAP = {
      "gpt-quick": ["gptSubMenuModelTrigger-Chat"],
      "gpt-deep": ["gptSubMenuModelTrigger-Reasoning"],
    };
    const QUICK_MARKS = ['快速', 'quick', 'fast', 'rapid', '即时'];
    const DEEP_MARKS = ['深度思考', '深入思考', 'think deeper', 'deep thinking', 'deeper', 'reasoning'];
    const AUTO_RE = /^(自动|auto)(\\s|$)/i;
    const hasAny = (txt, list) => list.some((m) => txt.includes(m));
    const isDisabled = (el) => el.getAttribute && (el.getAttribute('aria-disabled') === 'true' || el.disabled === true);

    const matchTarget = (txt) => {
      const lower = String(txt || "").toLowerCase();
      if (mode === "gpt-quick") return hasAny(lower, QUICK_MARKS);
      if (mode === "gpt-deep") return !hasAny(lower, QUICK_MARKS) && hasAny(lower, DEEP_MARKS);
      if (mode === "claude-sonnet") return lower.includes("claude") && lower.includes("sonnet");
      if (mode === "claude-opus") return lower.includes("claude") && lower.includes("opus");
      return false;
    };

    const matchesConflictingMode = (txt) => {
      const lower = String(txt || "").trim().toLowerCase();
      if (!lower) return false;
      if (mode === "gpt-deep") return hasAny(lower, QUICK_MARKS) || AUTO_RE.test(lower);
      if (mode === "gpt-quick") return hasAny(lower, DEEP_MARKS) || AUTO_RE.test(lower);
      return false;
    };

    const closeMenu = (targetBtn) => {
      const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
      if (targetBtn && targetBtn.dispatchEvent) targetBtn.dispatchEvent(ev);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    };

    const initialCurrent = getBtnText(btn);
    if (matchTarget(initialCurrent)) {
      return { switched: false, already: initialCurrent, verified: true, matchedBy: "current_text" };
    }

    const ITEM_SEL = '[role="menuitemradio"],[role="menuitemcheckbox"],[role="option"],[role="menuitem"]';
    const getVisibleItems = () => queryAllDeep(ITEM_SEL).filter((el) => isVisible(el) && !isDisabled(el));

    const openDeadline = Date.now() + 3500;
    let activeBtn = btn;
    let lastClickAt = 0;
    let items = getVisibleItems();
    while (items.length === 0 && Date.now() < openDeadline) {
      activeBtn = findModeSwitcherButton() || activeBtn;
      const curText = getBtnText(activeBtn);
      if (matchTarget(curText)) {
        return { switched: false, already: curText, verified: true, matchedBy: "current_text_hydrated" };
      }
      const expanded = activeBtn.getAttribute && activeBtn.getAttribute('aria-expanded') === 'true';
      if (!expanded && Date.now() - lastClickAt >= 400) {
        activeBtn.click();
        lastClickAt = Date.now();
      }
      await sleepMs(120);
      items = getVisibleItems();
    }

    if (items.length === 0) {
      return {
        switched: false,
        reason: "menu_not_opened",
        current: getBtnText(activeBtn),
        expanded: activeBtn.getAttribute ? (activeBtn.getAttribute('aria-expanded') || "") : "",
        verified: false,
      };
    }

    const findMatchItem = () => {
      const testIds = TEST_ID_MAP[mode] || [];
      for (const tid of testIds) {
        const byId = queryAllDeep('[data-testid="' + tid + '"]').find((el) => isVisible(el) && !isDisabled(el));
        if (byId) return { item: byId, matchedBy: "testid" };
      }
      const visibleItems = getVisibleItems();
      for (const item of visibleItems) {
        const txt = getBtnText(item);
        if (matchTarget(txt)) return { item, matchedBy: "text" };
      }
      return null;
    };

    let matched = findMatchItem();
    if (!matched) {
      const visibleItems = getVisibleItems();
      const subTrigger = visibleItems.find((el) => {
        const t = getBtnText(el).toLowerCase();
        if (mode.startsWith("claude")) return t.includes("claude") || t.includes("anthropic");
        return t.includes("gpt") || t.includes("openai") || t.includes("sol");
      });
      if (subTrigger) {
        const prevCount = visibleItems.length;
        subTrigger.click();
        const subDeadline = Date.now() + 1500;
        while (Date.now() < subDeadline) {
          await sleepMs(120);
          matched = findMatchItem();
          if (matched) {
            matched.matchedBy = "submenu_" + matched.matchedBy;
            break;
          }
          if (getVisibleItems().length > prevCount) continue;
        }
      }
    }

    if (!matched) {
      const availableOptions = getVisibleItems()
        .map((el) => {
          const tid = el.getAttribute ? (el.getAttribute('data-testid') || "") : "";
          const txt = getBtnText(el);
          return tid ? tid + ":" + txt : txt;
        })
        .slice(0, 12);
      closeMenu(activeBtn);
      return { switched: false, reason: "option_not_found", current: initialCurrent, availableOptions, verified: false };
    }

    const pickedText = getBtnText(matched.item);
    const alreadyChecked = matched.item.getAttribute && matched.item.getAttribute('aria-checked') === 'true';
    if (alreadyChecked && !matchesConflictingMode(initialCurrent)) {
      closeMenu(activeBtn);
      await sleepMs(150);
      return { switched: false, already: pickedText || initialCurrent, matchedBy: matched.matchedBy, verified: true };
    }

    matched.item.click();
    const verifyDeadline = Date.now() + 1500;
    let afterText = initialCurrent;
    while (Date.now() < verifyDeadline) {
      await sleepMs(100);
      const afterBtn = findModeSwitcherButton() || activeBtn;
      afterText = getBtnText(afterBtn);
      if (matchTarget(afterText)) {
        return {
          switched: true,
          picked: pickedText,
          matchedBy: matched.matchedBy,
          before: initialCurrent,
          after: afterText,
          verified: true,
          verifiedBy: "button_text",
        };
      }
    }

    if (matched.matchedBy.endsWith("testid") && afterText !== initialCurrent && !matchesConflictingMode(afterText)) {
      return {
        switched: true,
        picked: pickedText,
        matchedBy: matched.matchedBy,
        before: initialCurrent,
        after: afterText,
        verified: true,
        verifiedBy: "testid_text_change",
      };
    }

    return {
      switched: true,
      picked: pickedText,
      matchedBy: matched.matchedBy,
      before: initialCurrent,
      after: afterText,
      verified: false,
      reason: "verify_timeout",
    };
  })()`
}

function buildSendPromptScript(promptText) {
  return `(async () => {
    ${DEEP_DOM_HELPER}
    const text = ${JSON.stringify(promptText)};
    const inputSelectors = [
      '#m365-chat-editor-target-element',
      '[role="textbox"][contenteditable="true"]',
      'textarea[data-testid*="chat"]',
      'textarea[placeholder]',
      'textarea',
      '[contenteditable="true"]'
    ];
    let el = null;
    for (const sel of inputSelectors) {
      el = queryAllDeep(sel).find(isVisible);
      if (el) break;
    }
    if (!el) return { ok: false, error: "Copilot chat input box not found on page" };

    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      try {
        el.focus();
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, text);
      } catch {
        el.textContent = text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
      }
    }

    await new Promise((r) => setTimeout(r, 100));
    const sendSelectors = [
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
      'button[aria-label*="提交"]',
      'button[data-testid*="send" i]',
      'button[type="submit"]'
    ];
    let sendBtn = null;
    for (let i = 0; i < 25 && !sendBtn; i++) {
      for (const sel of sendSelectors) {
        const btn = queryAllDeep(sel).find(
          (b) => isVisible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true",
        );
        if (btn) {
          sendBtn = btn;
          break;
        }
      }
      if (!sendBtn) await new Promise((r) => setTimeout(r, 100));
    }
    if (sendBtn) {
      sendBtn.click();
      return { ok: true, method: "button" };
    }

    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    return { ok: true, method: "enter" };
  })()`
}

const READ_LATEST_RESPONSE_SCRIPT = `(() => {
  ${DEEP_DOM_HELPER}
  const stopSelectors = [
    'button[aria-label*="Stop" i]',
    'button[aria-label*="停止"]',
    'button[data-testid*="stop" i]'
  ];
  const isGenerating = stopSelectors.some((sel) => queryAllDeep(sel).some(isVisible));

  const responseSelectors = [
    '[data-testid*="copilot-message"]',
    '[data-testid*="assistant-message"]',
    '.fai-CopilotMessage',
    '[data-author="bot"]',
    '[data-testid="markdown-reply"]',
    'article'
  ];
  let best = [];
  for (const sel of responseSelectors) {
    const list = queryAllDeep(sel).filter(isVisible);
    if (list.length > best.length) best = list;
  }
  const texts = best.map((el) => String(el.innerText || el.textContent || "").trim()).filter(Boolean);
  return {
    count: texts.length,
    latest: texts.length ? texts[texts.length - 1] : "",
    isGenerating,
  };
})()`

function buildAutoApproveScript(taskId) {
  return `(() => {
    ${DEEP_DOM_HELPER}
    const taskId = ${JSON.stringify(taskId || "")};
    const bodyText = String(document.body?.innerText || "");
    if (taskId && !bodyText.includes(taskId) && !bodyText.includes("read_inbox") && !bodyText.includes("write_outbox")) {
      return { clicked: false };
    }
    const buttons = queryAllDeep('button').filter(isVisible);
    const target = buttons.find((b) => {
      const t = String(b.innerText || b.textContent || "").trim().toLowerCase();
      return t === "allow once" || t === "允许一次" || t === "confirm" || t === "确认" || t === "allow";
    });
    if (target) {
      target.click();
      return { clicked: true, label: String(target.innerText || target.textContent || "").trim() };
    }
    return { clicked: false };
  })()`
}

export class CopilotBrowserDriver {
  constructor({ store, mcpServer = null, tunnel = null, spawnWatchdog = null } = {}) {
    this.store = store
    this.mcpServer = mcpServer
    this.tunnel = tunnel
    this._queue = Promise.resolve()
    this._chromeChild = null
    this._ownedBrowser = false
    this._browserToken = null
    this._launchPromise = null
    this._spawnWatchdog = spawnWatchdog ?? Boolean(process.env.MAGPIE_PLUGIN_HOST)
  }

  _browserRecordFile() {
    return this.store?.dataDir ? path.join(this.store.dataDir, "browser.json") : null
  }

  _readBrowserRecord() {
    const file = this._browserRecordFile()
    if (!file) return null
    try {
      if (!fs.existsSync(file)) return null
      return JSON.parse(fs.readFileSync(file, "utf8"))
    } catch {
      return null
    }
  }

  _writeBrowserRecord(record) {
    const file = this._browserRecordFile()
    if (!file) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch {}
  }

  _clearBrowserRecord(onlyToken = null) {
    const file = this._browserRecordFile()
    if (!file) return
    try {
      if (onlyToken) {
        const cur = this._readBrowserRecord()
        if (cur && cur.token !== onlyToken) return
      }
      fs.rmSync(file, { force: true })
    } catch {}
  }

  _recordMatchesProfileAndPort(rec, cdpPort) {
    if (!rec || Number(rec.cdpPort) !== Number(cdpPort)) return false
    const expectedProfile = normalizeProfilePath(this.store?.chromeProfileDir || "")
    return Boolean(expectedProfile && normalizeProfilePath(rec.profileDir) === expectedProfile)
  }

  _startWatchdog(record) {
    if (!this._spawnWatchdog || !record?.token || !this._browserRecordFile()) return
    if (!fs.existsSync(WATCHDOG_PATH)) return
    try {
      const cfg = {
        parentPid: process.pid,
        browserPid: record.pid || 0,
        cdpUrl: record.cdpUrl || this._cdpBase(),
        recordFile: this._browserRecordFile(),
        token: record.token,
      }
      const child = spawn(process.execPath, [WATCHDOG_PATH], {
        env: { ...process.env, COPILOT_WATCHDOG_CFG: JSON.stringify(cfg) },
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      })
      child.on("error", () => {})
      child.unref()
    } catch {}
  }

  _adoptOwnedBrowser(cdpPort, browserPid = 0) {
    const prev = this._readBrowserRecord()
    const matchesPrev = this._recordMatchesProfileAndPort(prev, cdpPort)
    if (!this._ownedBrowser && !matchesPrev) return false
    const pid = Number(browserPid || this._chromeChild?.pid || prev?.pid || 0)
    const token = crypto.randomBytes(12).toString("hex")
    const record = {
      pid,
      cdpPort,
      cdpUrl: this._cdpBase(),
      profileDir: path.resolve(this.store.chromeProfileDir),
      ownerPid: process.pid,
      token,
      startedAt: prev?.startedAt || Date.now(),
    }
    this._ownedBrowser = true
    this._browserToken = token
    this._writeBrowserRecord(record)
    this._startWatchdog(record)
    return true
  }

  _isBackgroundMode() {
    return this.store?.get?.().browserMode !== "visible"
  }

  async _connectBrowserCdp(timeoutMs = 3000) {
    const res = await fetch(`${this._cdpBase()}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) throw new Error(`CDP /json/version returned HTTP ${res.status}`)
    const ver = await res.json()
    if (!ver?.webSocketDebuggerUrl) throw new Error("CDP /json/version missing webSocketDebuggerUrl")
    return new CdpSession(ver.webSocketDebuggerUrl).connect(timeoutMs)
  }

  async _getBrowserPid(browserCdp) {
    try {
      const info = await browserCdp.send("SystemInfo.getProcessInfo", {}, 2500)
      const proc = (info?.processInfo || []).find((p) => p.type === "browser")
      return Number(proc?.id) || 0
    } catch {
      return 0
    }
  }

  async _getWindowForTargets(browserCdp, targets = null) {
    const list = Array.isArray(targets) ? targets : await this.listTargets()
    const pages = list.filter((t) => t.type === "page")
    const page =
      pages.find((t) => COPILOT_ALT_HOSTS.some((h) => String(t.url || "").includes(h))) ||
      pages[0]
    if (!page?.id) return null
    const info = await browserCdp.send("Browser.getWindowForTarget", { targetId: page.id }, 2500)
    return { windowId: info?.windowId, bounds: info?.bounds || null, page }
  }

  async setWindowState(targetState = "minimized", { bringToFront = false } = {}) {
    let browserCdp = null
    try {
      browserCdp = await this._connectBrowserCdp(3000)
      const win = await this._getWindowForTargets(browserCdp)
      if (!win?.windowId) return { ok: false, error: "No browser window found" }
      const desired = targetState === "normal" ? "normal" : "minimized"
      if (win.bounds?.windowState !== desired) {
        await browserCdp.send(
          "Browser.setWindowBounds",
          { windowId: win.windowId, bounds: { windowState: desired } },
          2500,
        )
      }
      if (bringToFront && win.page?.webSocketDebuggerUrl) {
        const pageCdp = await new CdpSession(win.page.webSocketDebuggerUrl).connect(3000)
        try {
          await pageCdp.send("Page.bringToFront", {}, 2500)
        } finally {
          pageCdp.close()
        }
      }
      const after = await browserCdp.send("Browser.getWindowBounds", { windowId: win.windowId }, 2500).catch(() => null)
      return { ok: true, windowState: after?.bounds?.windowState || desired }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    } finally {
      browserCdp?.close()
    }
  }

  _cdpBase() {
    const raw = String(this.store?.get?.().cdpUrl || `http://127.0.0.1:${DEFAULT_CDP_PORT}`).trim()
    return raw.replace(/\/+$/, "")
  }

  async listTargets() {
    const res = await fetch(`${this._cdpBase()}/json/list`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) throw new Error(`CDP /json/list returned HTTP ${res.status}`)
    const data = await res.json()
    return Array.isArray(data) ? data : []
  }

  async getStatus() {
    const bin = findChromeBinary()
    const browserMode = this._isBackgroundMode() ? "background" : "visible"
    const rec = this._readBrowserRecord()
    const managed = Boolean(
      (this._chromeChild && this._chromeChild.exitCode == null) ||
        this._recordMatchesProfileAndPort(rec, this._cdpPort()),
    )
    try {
      const targets = await this.listTargets()
      const pages = targets.filter((t) => t.type === "page")
      const copilotTab = pages.find((t) =>
        COPILOT_ALT_HOSTS.some((h) => String(t.url || "").includes(h)),
      )
      let pageInfo = null
      if (copilotTab?.webSocketDebuggerUrl) {
        const cdp = await new CdpSession(copilotTab.webSocketDebuggerUrl).connect(5000)
        try {
          pageInfo = await cdp.evaluate(PAGE_INSPECT_SCRIPT, { timeoutMs: 5000 })
        } finally {
          cdp.close()
        }
      }
      let windowState = null
      let browserCdp = null
      try {
        browserCdp = await this._connectBrowserCdp(1500)
        const win = await this._getWindowForTargets(browserCdp, targets)
        windowState = win?.bounds?.windowState || null
      } catch {} finally {
        browserCdp?.close()
      }
      return {
        cdpConnected: true,
        chromeInstalled: Boolean(bin),
        cdpUrl: this._cdpBase(),
        tabCount: pages.length,
        hasCopilotTab: Boolean(copilotTab),
        copilotUrl: copilotTab?.url || "",
        page: pageInfo,
        windowState,
        managed,
        browserMode,
      }
    } catch (err) {
      return {
        cdpConnected: false,
        chromeInstalled: Boolean(bin),
        cdpUrl: this._cdpBase(),
        tabCount: 0,
        hasCopilotTab: false,
        copilotUrl: "",
        page: null,
        windowState: null,
        managed,
        browserMode,
        error: err?.message || String(err),
      }
    }
  }

  async inspectDom() {
    const status = await this.getStatus()
    if (!status.cdpConnected) {
      return { ok: false, error: status.error || "Chrome CDP not connected" }
    }
    if (!status.hasCopilotTab) {
      return { ok: false, error: "No Copilot tab open (https://copilot.cloud.microsoft/chat/)" }
    }
    return { ok: true, page: status.page }
  }

  async _openCopilotTab(url) {
    try {
      const res = await fetch(`${this._cdpBase()}/json/new?${encodeURIComponent(url)}`, {
        method: "PUT",
        signal: AbortSignal.timeout(5000),
      })
      return res.ok
    } catch {
      return false
    }
  }

  _autoLaunchEnabled() {
    return this.store?.get?.().autoLaunchBrowser !== false
  }

  _cdpPort() {
    try {
      return Number(new URL(this._cdpBase()).port) || DEFAULT_CDP_PORT
    } catch {
      return DEFAULT_CDP_PORT
    }
  }

  _hasCopilotPage(targets) {
    return (Array.isArray(targets) ? targets : []).some(
      (t) => t.type === "page" && COPILOT_ALT_HOSTS.some((h) => String(t.url || "").includes(h)),
    )
  }

  async launchBrowser(opts = {}) {
    if (!this._launchPromise) {
      this._launchPromise = this._launchBrowserInternal(opts).finally(() => {
        this._launchPromise = null
      })
    } else if (opts?.show) {
      await this._launchPromise.catch(() => null)
      await this.setWindowState("normal", { bringToFront: true })
      return this.getStatus()
    }
    return this._launchPromise
  }

  async _launchBrowserInternal({ show = false, background = undefined } = {}) {
    const targetUrl = this.store?.get?.().copilotUrl || COPILOT_CHAT_URL
    const cdpPort = this._cdpPort()
    const explicitBackground = typeof background === "boolean"
    const wantBackground = show ? false : explicitBackground ? background : this._isBackgroundMode()

    let targets = null
    try {
      targets = await this.listTargets()
    } catch {
      targets = null
    }

    // Browser is already running with remote debugging; adopt if it belongs to
    // our profile, ensure a Copilot tab exists, and adjust window visibility
    // only when requested explicitly (so we never yank focus or re-minimize a
    // window the user brought forward to sign in).
    if (Array.isArray(targets)) {
      if (this._recordMatchesProfileAndPort(this._readBrowserRecord(), cdpPort) || this._ownedBrowser) {
        let browserPid = 0
        const browserCdp = await this._connectBrowserCdp(1500).catch(() => null)
        if (browserCdp) {
          try {
            browserPid = await this._getBrowserPid(browserCdp)
          } finally {
            browserCdp.close()
          }
        }
        this._adoptOwnedBrowser(cdpPort, browserPid)
      }
      if (!this._hasCopilotPage(targets)) await this._openCopilotTab(targetUrl)
      if (show) {
        await this.setWindowState("normal", { bringToFront: true })
      } else if (explicitBackground && background) {
        await this.setWindowState("minimized")
      }
      return this.getStatus()
    }

    const bin = findChromeBinary()
    if (!bin) {
      throw makeBridgeError("未找到 Chrome 或 Edge 浏览器，请先安装或设置 COPILOT_CHROME_BIN。", 503, "chrome_not_found")
    }
    fs.mkdirSync(this.store.chromeProfileDir, { recursive: true })
    const args = [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${this.store.chromeProfileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
    ]
    if (wantBackground) args.push("--start-minimized")
    args.push(targetUrl)

    const token = crypto.randomBytes(12).toString("hex")
    const child = spawn(bin, args, { detached: true, stdio: "ignore", windowsHide: wantBackground })
    child.on("error", () => {})
    child.once("exit", () => {
      if (this._chromeChild !== child) return
      this._chromeChild = null
      // On Windows the initial msedge.exe process can hand off to another
      // browser process and exit while the browser keeps running; only give up
      // ownership if CDP is actually gone.
      setTimeout(async () => {
        if (this._browserToken !== token) return
        let alive = false
        try {
          const t = await this.listTargets()
          alive = Array.isArray(t)
        } catch {}
        if (alive || this._browserToken !== token) return
        this._ownedBrowser = false
        this._browserToken = null
        this._clearBrowserRecord(token)
      }, 1500).unref?.()
    })
    child.unref()
    this._chromeChild = child
    this._ownedBrowser = true
    this._browserToken = token
    this._lastLaunchAt = Date.now()

    const initialRecord = {
      pid: child.pid || 0,
      cdpPort,
      cdpUrl: this._cdpBase(),
      profileDir: path.resolve(this.store.chromeProfileDir),
      ownerPid: process.pid,
      token,
      startedAt: this._lastLaunchAt,
    }
    this._writeBrowserRecord(initialRecord)
    this._startWatchdog(initialRecord)

    // Wait for CDP port to come up (up to 20s). Do not bail out merely
    // because the spawned launcher process exited: Edge on Windows may hand
    // off to another browser process that keeps the same CDP port.
    let up = false
    for (let i = 0; i < 40; i++) {
      await sleep(500)
      try {
        const next = await this.listTargets()
        if (Array.isArray(next)) {
          up = true
          targets = next
          break
        }
      } catch {}
    }
    if (!up) {
      if (this._browserToken === token) {
        this._ownedBrowser = false
        this._browserToken = null
        this._chromeChild = null
        this._clearBrowserRecord(token)
      }
      return this.getStatus()
    }

    // Give the initial tab time to appear, then explicitly open one if needed.
    if (up) {
      for (let i = 0; i < 16 && !this._hasCopilotPage(targets); i++) {
        await sleep(500)
        try {
          targets = await this.listTargets()
        } catch {}
      }
      if (!this._hasCopilotPage(targets)) await this._openCopilotTab(targetUrl)
      // Edge may restore prior normal window bounds despite --start-minimized,
      // or expose its initial window slightly after the first target appears.
      if (wantBackground) {
        const minRes = await this.setWindowState("minimized")
        if (!minRes?.ok || minRes.windowState !== "minimized") {
          await sleep(400)
          await this.setWindowState("minimized")
        }
      } else if (show) {
        await this.setWindowState("normal", { bringToFront: true })
      }

      // Refresh stored PID with the real browser process PID if available.
      const browserCdp = await this._connectBrowserCdp(1500).catch(() => null)
      if (browserCdp) {
        try {
          const realPid = await this._getBrowserPid(browserCdp)
          if (realPid > 0 && realPid !== initialRecord.pid && this._browserToken === token) {
            this._writeBrowserRecord({ ...initialRecord, pid: realPid })
          }
        } finally {
          browserCdp.close()
        }
      }
    }
    return this.getStatus()
  }

  /**
   * Gracefully close the managed browser when this plugin stops. Never closes
   * a user-launched browser unless it was spawned by or previously recorded
   * for this plugin's profile and CDP port.
   */
  async closeBrowser({ onlyOwned = true, timeoutMs = 4000 } = {}) {
    const cdpPort = this._cdpPort()
    const rec = this._readBrowserRecord()
    // Another live host (e.g. Magpie hot-reloading the plugin) may have
    // adopted this browser and rewritten the record with its own token.
    // Leave that instance alone instead of racing it with Browser.close.
    if (
      rec?.token &&
      this._browserToken !== rec.token &&
      Number(rec.ownerPid) > 0 &&
      Number(rec.ownerPid) !== process.pid &&
      isPidAlive(Number(rec.ownerPid))
    ) {
      return { closed: false, reason: "owned_by_other_host" }
    }
    const recOwned = this._recordMatchesProfileAndPort(rec, cdpPort)
    const liveChild = Boolean(this._chromeChild && this._chromeChild.exitCode == null)
    let browserCdp = await this._connectBrowserCdp(1500).catch(() => null)
    let browserPid = 0
    if (browserCdp) {
      browserPid = await this._getBrowserPid(browserCdp)
    }

    const owned = this._ownedBrowser || liveChild || recOwned
    if (onlyOwned && !owned) {
      browserCdp?.close()
      return { closed: false, reason: "not_owned" }
    }

    const targetPid = Number(browserPid || this._chromeChild?.pid || rec?.pid || 0)
    const ownedToken = this._browserToken || rec?.token || null
    // Clear ownership token first so any watchdog knows we are handling shutdown.
    if (ownedToken) this._clearBrowserRecord(ownedToken)
    else this._clearBrowserRecord()
    this._browserToken = null
    this._ownedBrowser = false
    this._chromeChild = null

    let method = "none"
    if (browserCdp) {
      method = "cdp"
      await browserCdp.send("Browser.close", {}, 2000).catch(() => {})
      browserCdp.close()
      browserCdp = null
    }

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const pidUp = targetPid > 0 ? isPidAlive(targetPid) : false
      const cdpUp = await this.listTargets()
        .then(() => true)
        .catch(() => false)
      if (!pidUp && !cdpUp) {
        return { closed: true, method: method === "none" ? "already_stopped" : method }
      }
      await sleep(200)
    }

    if (targetPid > 0 && isPidAlive(targetPid)) {
      killPidTree(targetPid)
      return { closed: true, method: "kill" }
    }
    return { closed: true, method: method === "none" ? "already_stopped" : method }
  }

  /**
   * Resolve a usable Copilot tab, auto-launching / reopening the browser when
   * configured to do so. Never called from status polling so the UI can inspect
   * a stopped browser without side effects.
   */
  async ensureReady() {
    let firstErr = null
    try {
      return await this._findCopilotTab()
    } catch (err) {
      firstErr = err
    }
    if (!this._autoLaunchEnabled()) throw firstErr

    const status = await this.launchBrowser()
    if (!status?.cdpConnected) {
      throw makeBridgeError(
        `Copilot 浏览器未启动或 CDP 不可用（${this._cdpBase()}）：${status?.error || "unknown error"}`,
        503,
        "cdp_unavailable",
      )
    }

    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const tab = await this._findCopilotTab().catch(() => null)
      if (tab) return tab
      await this._openCopilotTab(this.store?.get?.().copilotUrl || COPILOT_CHAT_URL)
      await sleep(500)
    }
    throw firstErr
  }

  async _findCopilotTab() {
    const targets = await this.listTargets()
    const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl)
    const tab = pages.find((t) => COPILOT_ALT_HOSTS.some((h) => String(t.url || "").includes(h)))
    if (!tab) {
      throw makeBridgeError(
        `未找到已打开的 Microsoft 365 Copilot 标签页（${COPILOT_CHAT_URL}）。请在控制台点击「打开 Copilot」并登录。`,
        503,
        "copilot_tab_missing",
      )
    }
    return tab
  }

  ask(fullPrompt, opts = {}) {
    const run = this._queue.then(() => this._askInternal(fullPrompt, opts))
    this._queue = run.catch(() => {})
    return run
  }

  async _askInternal(fullPrompt, { model = "copilot-web-auto", mode = "dom", timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, onDelta = null } = {}) {
    const effectiveMode =
      mode === "auto"
        ? this.tunnel?.getStatus?.().running && this.mcpServer?.listening && fullPrompt.length > 6000
          ? "mcp"
          : "dom"
        : mode

    const tab = await this.ensureReady()
    const cdp = await new CdpSession(tab.webSocketDebuggerUrl).connect(10_000)
    const socketUrls = new Map()
    let tracker = null
    let resolveNetworkDone = null
    let networkDone = null
    let detachNetwork = null
    try {
      // Never call Page.bringToFront (steals user focus); enable focus emulation instead.
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {})
      await cdp.send("Network.enable", {}).catch(() => {})

      networkDone = new Promise((resolve) => {
        resolveNetworkDone = resolve
      })
      detachNetwork = cdp.onEvent((method, params) => {
        if (method === "Network.webSocketCreated") {
          if (params?.requestId) socketUrls.set(params.requestId, params.url || "")
          return
        }
        if (method === "Network.webSocketClosed") {
          socketUrls.delete(params?.requestId)
          return
        }
        if (method !== "Network.webSocketFrameSent" && method !== "Network.webSocketFrameReceived") return
        if (!tracker) return
        const requestId = params?.requestId
        const url = socketUrls.get(requestId)
        if (url && !isChathubUrl(url)) return
        const payloadData = params?.response?.payloadData
        if (typeof payloadData !== "string" || !payloadData) return
        tracker.handleFrame(method === "Network.webSocketFrameSent" ? "sent" : "recv", payloadData, { requestId })
        if (tracker.completed) resolveNetworkDone?.()
      })

      let info = null
      let lastEvalError = null
      const readyDeadline = Date.now() + 10_000
      while (Date.now() < readyDeadline) {
        if (signal?.aborted) throw new Error("Request aborted")
        try {
          info = await cdp.evaluate(PAGE_INSPECT_SCRIPT, { timeoutMs: 8000 })
          lastEvalError = null
        } catch (err) {
          lastEvalError = err
          info = null
        }
        if (info?.isLogin) {
          throw makeBridgeError("Copilot 标签页处于登录界面，请先在浏览器窗口中完成 Microsoft 账号登录。", 401, "authentication_error")
        }
        if (info?.hasInput) break
        await sleep(600, signal)
      }
      if (!info?.hasInput) {
        const suffix = lastEvalError?.message ? `（${lastEvalError.message}）` : ""
        throw makeBridgeError(`未在 Copilot 页面检测到聊天输入框，请确认页面已加载完成。${suffix}`, 503, "copilot_input_missing")
      }

      // Switch Copilot web model mode when a non-auto model is requested.
      // Fail loudly instead of silently sending on the page's default mode (e.g. Auto).
      const meta = resolveModelMeta(model)
      if (meta?.selectorMode && meta.selectorMode !== "auto") {
        let switchRes = null
        let switchErr = null
        for (let attempt = 0; attempt < 2; attempt++) {
          if (signal?.aborted) throw new Error("Request aborted")
          try {
            switchRes = await cdp.evaluate(buildModelSwitchScript(meta.selectorMode), { timeoutMs: 12_000 })
            switchErr = null
          } catch (err) {
            switchRes = null
            switchErr = err
          }
          if (switchRes?.verified) break
          if (attempt === 0) await sleep(800, signal)
        }
        if (!switchRes?.verified) {
          const current = switchRes?.after || switchRes?.current || ""
          const options = Array.isArray(switchRes?.availableOptions) && switchRes.availableOptions.length
            ? ` (options=${switchRes.availableOptions.join(", ")})`
            : ""
          const detail = switchErr
            ? switchErr.message
            : `${switchRes?.reason || "unverified"}${current ? ` (current="${current}")` : ""}${options}`
          throw makeBridgeError(
            `无法将 Copilot 网页切换到目标模型档位 ${meta.id}（${meta.selectorMode}）：${detail}。如需沿用网页当前档位，请改用 copilot-web-auto。`,
            503,
            "model_switch_failed",
          )
        }
      }

      if (effectiveMode === "mcp" && this.mcpServer?.listening) {
        const task = this.mcpServer.createTask(fullPrompt)
        const trigger = buildMcpTriggerPrompt(task)
        try {
          const sent = await cdp.evaluate(buildSendPromptScript(trigger), { timeoutMs: 10_000 })
          if (!sent?.ok) throw makeBridgeError(sent?.error || "Failed to send MCP trigger prompt", 502)

          const autoApprove = Boolean(this.store?.get?.().autoApproveTools)
          const deadline = Date.now() + timeoutMs
          const outboxPromise = task.promise
          let resolvedText = null
          const watcher = (async () => {
            while (Date.now() < deadline) {
              if (signal?.aborted) throw new Error("Request aborted")
              if (autoApprove) {
                await cdp.evaluate(buildAutoApproveScript(task.taskId), { timeoutMs: 3000 }).catch(() => {})
              }
              await sleep(1000, signal)
            }
            throw makeBridgeError("Timed out waiting for Copilot MCP write_outbox", 504, "timeout")
          })()

          resolvedText = await Promise.race([outboxPromise, watcher])
          return { text: String(resolvedText || ""), mode: "mcp" }
        } finally {
          task.cleanup()
        }
      }

      // Direct DOM mode
      const before = await cdp.evaluate(READ_LATEST_RESPONSE_SCRIPT, { timeoutMs: 5000 })
      const beforeCount = Number(before?.count || 0)
      const beforeLatest = String(before?.latest || "")

      tracker = new ChatStreamTracker({
        onDelta: (delta) => {
          if (delta) onDelta?.(delta)
        },
        expectedPrompt: fullPrompt,
      })

      const sent = await cdp.evaluate(buildSendPromptScript(fullPrompt), { timeoutMs: 10_000 })
      if (!sent?.ok) {
        throw makeBridgeError(sent?.error || "Failed to send prompt to Copilot page", 502)
      }

      const deadline = Date.now() + timeoutMs
      const domFallbackStreamAt = Date.now() + 5000
      let lastText = ""
      let stableTicks = 0
      let sawNewResponse = false

      const networkFinalText = () => {
        const netText = tracker.text || ""
        return netText || lastText
      }

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("Request aborted")
        if (tracker.completed) {
          const text = networkFinalText()
          if (text) return { text, mode: "dom", completion: tracker.completionReason || "signalr_type3" }
          throw makeBridgeError("Copilot 返回了空回复。", 502, "empty_response")
        }
        await Promise.race([sleep(600, signal), networkDone])
        if (signal?.aborted) throw new Error("Request aborted")
        if (tracker.completed) continue

        let snap = null
        try {
          snap = await cdp.evaluate(READ_LATEST_RESPONSE_SCRIPT, { timeoutMs: 5000 })
        } catch {
          // Navigation may tear down the execution context briefly (e.g. the
          // home composer sending the prompt navigates to /chat/conversation/...).
          await sleep(300, signal)
          continue
        }
        const count = Number(snap?.count || 0)
        const latest = String(snap?.latest || "")
        const generating = Boolean(snap?.isGenerating)

        if (count > beforeCount || (latest && latest !== beforeLatest)) {
          sawNewResponse = true
        }

        if (sawNewResponse && latest) {
          if (latest.startsWith(lastText) && latest.length > lastText.length) {
            // When the Chathub stream is active it owns onDelta; DOM polling
            // streams only as a fallback when no invocation frame was observed.
            if (!tracker.promptSent && Date.now() >= domFallbackStreamAt) {
              onDelta?.(latest.slice(lastText.length))
            }
            lastText = latest
            stableTicks = 0
          } else if (latest !== lastText) {
            lastText = latest
            stableTicks = 0
          } else if (!generating) {
            stableTicks += 1
            if (stableTicks >= 3) {
              const netText = tracker.completed ? tracker.text : ""
              return { text: netText || lastText, mode: "dom", completion: "dom_stable" }
            }
          }
        }
      }

      const finalText = tracker.text || lastText
      if (finalText) return { text: finalText, mode: "dom", completion: "partial_timeout" }
      throw makeBridgeError("等待 Copilot 网页回复超时。", 504, "timeout")
    } finally {
      try {
        detachNetwork?.()
      } catch {}
      cdp.close()
    }
  }
}
