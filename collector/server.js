#!/usr/bin/env node
// Web Log collector — in-memory only
//
// Endpoints:
//   POST /ingest          { events: [...] }     extension 餵資料
//   GET  /events          ?host=&method=&path=&status=&urlContains=&since=&limit=&order=desc
//   GET  /event/:idx                            單筆完整資料
//   GET  /status                                buffer 狀態
//   POST /clear                                 清空 buffer
//   GET  /config                                目前 capture filter（給 extension 拉）
//   POST /config          { rules: [...], maxBytes }
//
// Capacity：default 2 GiB（可用 WEB_LOG_MAX_BYTES 覆寫），ring buffer，超量自動丟最舊。

const http = require("node:http");
const { URL } = require("node:url");

const PORT = Number(process.env.WEB_LOG_PORT || 9999);
const DEFAULT_MAX_BYTES = Number(process.env.WEB_LOG_MAX_BYTES || 2 * 1024 * 1024 * 1024);

const state = {
  events: [],          // [{bytes, event}]
  bytes: 0,
  maxBytes: DEFAULT_MAX_BYTES,
  totalReceived: 0,
  totalDropped: 0,
  startedAt: new Date().toISOString(),
  // capture filter（extension 端會拉）：rule allow/deny by host / pathPrefix / method / urlRegex
  // 空陣列 = 全部允許
  rules: [],
};

function approxBytes(obj) {
  // 粗估：序列化長度
  try {
    return Buffer.byteLength(JSON.stringify(obj), "utf8");
  } catch {
    return 1024;
  }
}

function pushEvent(ev) {
  const b = approxBytes(ev);
  state.events.push({ b, ev });
  state.bytes += b;
  state.totalReceived++;
  while (state.bytes > state.maxBytes && state.events.length > 1) {
    const dropped = state.events.shift();
    state.bytes -= dropped.b;
    state.totalDropped++;
  }
}

function match(ev, q) {
  const url = ev.url || "";
  let host = "";
  let path = "";
  try {
    const u = new URL(url);
    host = u.host;
    path = u.pathname;
  } catch {}
  if (q.host && !host.includes(q.host)) return false;
  if (q.method && (ev.method || "").toUpperCase() !== q.method.toUpperCase()) return false;
  if (q.path && !path.includes(q.path)) return false;
  if (q.urlContains && !url.includes(q.urlContains)) return false;
  if (q.status) {
    const s = String(ev.status ?? "");
    try {
      if (!new RegExp("^" + q.status + "$").test(s)) return false;
    } catch {
      if (s !== q.status) return false;
    }
  }
  if (q.since) {
    const t = ev.capturedAt || "";
    if (t < q.since) return false;
  }
  if (q.source) {
    const evSrc = ev.source || "webRequest";
    if (evSrc !== q.source) return false;
  }
  if (q.kind && ev.kind !== q.kind) return false;
  if (q.direction && ev.direction !== q.direction) return false;
  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      try {
        resolve(b ? JSON.parse(b) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

function send(res, code, body) {
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function fmtMB(n) {
  return (n / (1024 * 1024)).toFixed(1) + " MiB";
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return send(res, 204, "");
  const u = new URL(req.url, "http://x");

  try {
    if (req.method === "GET" && u.pathname === "/status") {
      return send(res, 200, {
        ok: true,
        port: PORT,
        count: state.events.length,
        bytes: state.bytes,
        bytesHuman: fmtMB(state.bytes),
        maxBytes: state.maxBytes,
        maxBytesHuman: fmtMB(state.maxBytes),
        totalReceived: state.totalReceived,
        totalDropped: state.totalDropped,
        startedAt: state.startedAt,
        rules: state.rules,
      });
    }

    if (req.method === "POST" && u.pathname === "/ingest") {
      const body = await readBody(req);
      const events = Array.isArray(body.events) ? body.events : [];
      for (const ev of events) pushEvent(ev);
      return send(res, 200, { ok: true, written: events.length, bytes: state.bytes });
    }

    if (req.method === "GET" && u.pathname === "/events") {
      const q = {
        host: u.searchParams.get("host") || "",
        method: u.searchParams.get("method") || "",
        path: u.searchParams.get("path") || "",
        urlContains: u.searchParams.get("urlContains") || "",
        status: u.searchParams.get("status") || "",
        since: u.searchParams.get("since") || "",
        source: u.searchParams.get("source") || "",
        kind: u.searchParams.get("kind") || "",
        direction: u.searchParams.get("direction") || "",
      };
      const limit = Math.min(Number(u.searchParams.get("limit") || 100), 5000);
      const order = u.searchParams.get("order") || "desc";
      const summary = u.searchParams.get("summary") !== "0";

      const matched = [];
      const iter = order === "asc" ? state.events : [...state.events].reverse();
      for (const { ev } of iter) {
        if (match(ev, q)) {
          matched.push(ev);
          if (matched.length >= limit) break;
        }
      }
      const out = summary ? matched.map(summarize) : matched;
      return send(res, 200, { ok: true, count: out.length, events: out });
    }

    if (req.method === "GET" && u.pathname.startsWith("/event/")) {
      const idx = Number(u.pathname.slice("/event/".length));
      if (Number.isNaN(idx) || idx < 0 || idx >= state.events.length) {
        return send(res, 404, { ok: false, error: "idx out of range" });
      }
      return send(res, 200, { ok: true, event: state.events[idx].ev });
    }

    if (req.method === "POST" && u.pathname === "/clear") {
      state.events = [];
      state.bytes = 0;
      return send(res, 200, { ok: true });
    }

    if (req.method === "GET" && u.pathname === "/config") {
      return send(res, 200, { ok: true, rules: state.rules, maxBytes: state.maxBytes });
    }

    if (req.method === "POST" && u.pathname === "/config") {
      const body = await readBody(req);
      if (Array.isArray(body.rules)) state.rules = body.rules;
      if (typeof body.maxBytes === "number" && body.maxBytes > 0) {
        state.maxBytes = body.maxBytes;
        while (state.bytes > state.maxBytes && state.events.length > 1) {
          const d = state.events.shift();
          state.bytes -= d.b;
          state.totalDropped++;
        }
      }
      return send(res, 200, { ok: true, rules: state.rules, maxBytes: state.maxBytes });
    }

    send(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    send(res, 500, { ok: false, error: String(e) });
  }
});

function summarize(ev) {
  let host = "";
  let path = "";
  try {
    const u = new URL(ev.url || "");
    host = u.host;
    path = u.pathname + (u.search || "");
  } catch {}
  const base = {
    capturedAt: ev.capturedAt,
    host,
    path,
    source: ev.source || "webRequest",
    url: ev.url,
  };
  if (ev.source === "websocket") {
    const payload = ev.payload?.text ?? ev.payload?.base64;
    return {
      ...base,
      kind: ev.kind,                  // open / handshake / frame / close / error
      direction: ev.direction,        // sent / received（frame 才有）
      opcode: ev.opcode,
      status: ev.status,              // handshake 才有
      payloadPreview: typeof payload === "string" ? payload.slice(0, 120) : undefined,
      error: ev.error,
    };
  }
  return {
    ...base,
    method: ev.method,
    status: ev.status,
    type: ev.type,
    hasBody: !!ev.responseBody,
    error: ev.error,
  };
}

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[web-log] listening http://127.0.0.1:${PORT}  max=${fmtMB(state.maxBytes)}`);
});
