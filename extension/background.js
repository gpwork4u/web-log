// Web Log Capture - background service worker
// 抓 webRequest + chrome.debugger 的 response body，批次 POST 到本地 collector。
// 不寫硬碟；collector 用 in-memory ring buffer。
// Filter rules：由 collector /config 或 popup 編輯，存在 chrome.storage.local。

const COLLECTOR = "http://127.0.0.1:9999";
const INGEST = COLLECTOR + "/ingest";
const CONFIG = COLLECTOR + "/config";
const FLUSH_INTERVAL_MS = 1500;
const SYNC_INTERVAL_MS = 5000;
const MAX_BATCH = 50;
const MAX_QUEUE = 500;
const MAX_BODY_KB = 256; // 單筆 body 上限，超過 truncate

const state = {
  enabled: false,
  rules: [],                    // [{action:"allow"|"deny", host, pathPrefix, method, urlRegex}]
  defaultAction: "allow",       // 無 rule 命中時的預設
  attachedTabs: new Set(),
  queue: [],
  pending: new Map(),
  dbgPending: new Map(),
};

// ---------- 初始化 ----------
chrome.storage.local.get(["enabled", "rules", "defaultAction"], (s) => {
  state.enabled = !!s.enabled;
  state.rules = Array.isArray(s.rules) ? s.rules : [];
  state.defaultAction = s.defaultAction || "allow";
  if (state.enabled) attachAllTabs();
});

// ---------- 訊息（給 popup） ----------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === "getState") {
      sendResponse({
        enabled: state.enabled,
        queued: state.queue.length,
        rules: state.rules,
        defaultAction: state.defaultAction,
      });
    } else if (msg?.type === "toggle") {
      state.enabled = !state.enabled;
      await chrome.storage.local.set({ enabled: state.enabled });
      if (state.enabled) attachAllTabs();
      else detachAllTabs();
      sendResponse({ enabled: state.enabled });
    } else if (msg?.type === "setRules") {
      state.rules = msg.rules || [];
      state.defaultAction = msg.defaultAction || "allow";
      await chrome.storage.local.set({ rules: state.rules, defaultAction: state.defaultAction });
      // 同步到 collector，讓 skill 也看得到目前 filter
      try {
        await fetch(CONFIG, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rules: state.rules, defaultAction: state.defaultAction }),
        });
      } catch {}
      sendResponse({ ok: true });
    } else if (msg?.type === "flushNow") {
      await flush();
      sendResponse({ ok: true, queued: state.queue.length });
    } else if (msg?.type === "clearCollector") {
      try {
        await fetch(COLLECTOR + "/clear", { method: "POST" });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    } else if (msg?.type === "collectorStatus") {
      try {
        const r = await fetch(COLLECTOR + "/status");
        sendResponse({ ok: true, status: await r.json() });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    }
  })();
  return true; // async
});

// ---------- Filter ----------
function shouldCapture(url, method) {
  if (!state.rules.length) return state.defaultAction === "allow";
  let host = "", path = "";
  try {
    const u = new URL(url);
    host = u.host;
    path = u.pathname;
  } catch {}
  for (const r of state.rules) {
    if (r.host && !host.includes(r.host)) continue;
    if (r.pathPrefix && !path.startsWith(r.pathPrefix)) continue;
    if (r.method && method && r.method.toUpperCase() !== method.toUpperCase()) continue;
    if (r.urlRegex) {
      try {
        if (!new RegExp(r.urlRegex).test(url)) continue;
      } catch {
        continue;
      }
    }
    return r.action !== "deny";
  }
  return state.defaultAction === "allow";
}

// ---------- webRequest ----------
const FILTER = { urls: ["<all_urls>"] };

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (!state.enabled) return;
    if (!shouldCapture(d.url, d.method)) return;
    const r = ensure(d.requestId);
    r.requestId = d.requestId;
    r.url = d.url;
    r.method = d.method;
    r.type = d.type;
    r.tabId = d.tabId;
    r.startedAt = d.timeStamp;
    if (d.requestBody) {
      try {
        r.requestBody = serializeRequestBody(d.requestBody);
      } catch (e) {
        r.requestBody = { error: String(e) };
      }
    }
  },
  FILTER,
  ["requestBody"]
);

chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    if (!state.enabled) return;
    if (!state.pending.has(d.requestId)) return;
    state.pending.get(d.requestId).requestHeaders = headersToObj(d.requestHeaders);
  },
  FILTER,
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (!state.enabled) return;
    if (!state.pending.has(d.requestId)) return;
    const r = state.pending.get(d.requestId);
    r.status = d.statusCode;
    r.statusLine = d.statusLine;
    r.responseHeaders = headersToObj(d.responseHeaders);
  },
  FILTER,
  ["responseHeaders", "extraHeaders"]
);

chrome.webRequest.onCompleted.addListener(
  (d) => {
    if (!state.pending.has(d.requestId)) return;
    const r = state.pending.get(d.requestId);
    r.completedAt = d.timeStamp;
    r.fromCache = d.fromCache;
    r.ip = d.ip;
    finalize(d.requestId);
  },
  FILTER,
  ["responseHeaders", "extraHeaders"]
);

chrome.webRequest.onErrorOccurred.addListener((d) => {
  if (!state.pending.has(d.requestId)) return;
  const r = state.pending.get(d.requestId);
  r.error = d.error;
  r.completedAt = d.timeStamp;
  finalize(d.requestId);
}, FILTER);

function ensure(id) {
  let r = state.pending.get(id);
  if (!r) {
    r = { capturedAt: new Date().toISOString() };
    state.pending.set(id, r);
  }
  return r;
}

function finalize(id) {
  const r = state.pending.get(id);
  if (!r) return;
  state.pending.delete(id);
  enqueue(r);
}

function headersToObj(arr) {
  if (!arr) return {};
  const o = {};
  for (const h of arr) {
    const k = h.name.toLowerCase();
    if (o[k]) o[k] += ", " + (h.value ?? "");
    else o[k] = h.value ?? "";
  }
  return o;
}

function serializeRequestBody(body) {
  if (body.raw) {
    const parts = body.raw.map((r) => {
      if (r.bytes) {
        try {
          return new TextDecoder().decode(r.bytes);
        } catch {
          return `<binary ${r.bytes.byteLength}>`;
        }
      }
      return null;
    });
    return { raw: truncate(parts.join("")) };
  }
  if (body.formData) return { formData: body.formData };
  return body;
}

function truncate(s) {
  if (typeof s !== "string") return s;
  const max = MAX_BODY_KB * 1024;
  return s.length > max ? s.slice(0, max) + `\n…[truncated ${s.length - max} bytes]` : s;
}

// ---------- debugger ----------
async function attachAllTabs() {
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) if (t.id && /^https?:/.test(t.url || "")) attachTab(t.id);
}
async function detachAllTabs() {
  for (const tabId of [...state.attachedTabs]) {
    try { await chrome.debugger.detach({ tabId }); } catch {}
    state.attachedTabs.delete(tabId);
  }
}
async function attachTab(tabId) {
  if (state.attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    await chrome.debugger.sendCommand({ tabId }, "Network.enable", {});
    state.attachedTabs.add(tabId);
  } catch (e) {
    // chrome:// 或 devtools 開著
  }
}
chrome.tabs.onCreated.addListener((t) => { if (state.enabled && t.id) attachTab(t.id); });
chrome.tabs.onUpdated.addListener((id, info) => { if (state.enabled && info.status === "loading") attachTab(id); });
chrome.tabs.onRemoved.addListener((id) => state.attachedTabs.delete(id));
chrome.debugger.onDetach.addListener(({ tabId }) => { if (tabId) state.attachedTabs.delete(tabId); });

// WebSocket / WebTransport 事件暫存：requestId -> {url, tabId}
const wsMeta = new Map();

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  if (!state.enabled) return;

  // ---- WebSocket ----
  if (method === "Network.webSocketCreated") {
    const url = params.url || "";
    if (!shouldCapture(url, "WS")) return;
    wsMeta.set(params.requestId, { url, tabId: source.tabId });
    enqueue({
      capturedAt: new Date().toISOString(),
      source: "websocket",
      kind: "open",
      tabId: source.tabId,
      requestId: params.requestId,
      url,
      initiator: params.initiator,
    });
    return;
  }
  if (method === "Network.webSocketHandshakeResponseReceived") {
    const meta = wsMeta.get(params.requestId);
    if (!meta) return;
    enqueue({
      capturedAt: new Date().toISOString(),
      source: "websocket",
      kind: "handshake",
      tabId: source.tabId,
      requestId: params.requestId,
      url: meta.url,
      status: params.response?.status,
      responseHeaders: params.response?.headers,
      requestHeaders: params.response?.requestHeaders,
    });
    return;
  }
  if (method === "Network.webSocketFrameSent" || method === "Network.webSocketFrameReceived") {
    const meta = wsMeta.get(params.requestId);
    if (!meta) return;
    const frame = params.response || {};
    // opcode: 1=text, 2=binary, 8=close, 9=ping, 10=pong
    const dir = method === "Network.webSocketFrameSent" ? "sent" : "received";
    enqueue({
      capturedAt: new Date().toISOString(),
      source: "websocket",
      kind: "frame",
      direction: dir,
      tabId: source.tabId,
      requestId: params.requestId,
      url: meta.url,
      opcode: frame.opcode,
      mask: frame.mask,
      payload: frame.opcode === 2
        ? { base64: truncate(frame.payloadData || "") }   // binary 由 CDP base64 編碼
        : { text: truncate(frame.payloadData || "") },
    });
    return;
  }
  if (method === "Network.webSocketClosed") {
    const meta = wsMeta.get(params.requestId);
    if (!meta) return;
    wsMeta.delete(params.requestId);
    enqueue({
      capturedAt: new Date().toISOString(),
      source: "websocket",
      kind: "close",
      tabId: source.tabId,
      requestId: params.requestId,
      url: meta.url,
    });
    return;
  }
  if (method === "Network.webSocketFrameError") {
    const meta = wsMeta.get(params.requestId);
    if (!meta) return;
    enqueue({
      capturedAt: new Date().toISOString(),
      source: "websocket",
      kind: "error",
      tabId: source.tabId,
      requestId: params.requestId,
      url: meta.url,
      error: params.errorMessage,
    });
    return;
  }

  // ---- HTTP response body ----
  if (method === "Network.responseReceived") {
    const url = params.response?.url || "";
    if (!shouldCapture(url, params.response?.requestHeaders?.[":method"] || "")) return;
    state.dbgPending.set(params.requestId, {
      tabId: source.tabId,
      url,
      status: params.response?.status,
      mimeType: params.response?.mimeType,
    });
  } else if (method === "Network.loadingFinished") {
    const meta = state.dbgPending.get(params.requestId);
    if (!meta) return;
    state.dbgPending.delete(params.requestId);
    try {
      const body = await chrome.debugger.sendCommand(
        { tabId: source.tabId },
        "Network.getResponseBody",
        { requestId: params.requestId }
      );
      enqueue({
        capturedAt: new Date().toISOString(),
        source: "debugger",
        tabId: source.tabId,
        url: meta.url,
        status: meta.status,
        mimeType: meta.mimeType,
        responseBody: body?.base64Encoded
          ? { base64: truncate(body.body) }
          : { text: truncate(body?.body || "") },
      });
    } catch {
      /* body 已釋放或太大 */
    }
  }
});

// ---------- 送出 ----------
function enqueue(rec) {
  state.queue.push(rec);
  if (state.queue.length > MAX_QUEUE) state.queue.splice(0, state.queue.length - MAX_QUEUE);
  if (state.queue.length >= MAX_BATCH) flush();
}

async function flush() {
  if (!state.queue.length) return;
  const batch = state.queue.splice(0, state.queue.length);
  try {
    await fetch(INGEST, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: batch }),
    });
  } catch {
    state.queue = batch.concat(state.queue).slice(0, MAX_QUEUE);
  }
}

setInterval(flush, FLUSH_INTERVAL_MS);

// ---------- 同步 rules（讓 skill 透過 collector 改 filter） ----------
setInterval(async () => {
  try {
    const r = await fetch(CONFIG);
    if (!r.ok) return;
    const data = await r.json();
    if (Array.isArray(data.rules) && JSON.stringify(data.rules) !== JSON.stringify(state.rules)) {
      state.rules = data.rules;
      chrome.storage.local.set({ rules: state.rules });
    }
  } catch {}
}, SYNC_INTERVAL_MS);
