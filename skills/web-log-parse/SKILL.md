---
name: web-log-parse
description: 查詢由 Web Log Capture extension 抓下來的 HTTP 流量（in-memory），協助 user 過濾、解析、debug 封包。當 user 提到「web log」、「抓封包」、「parse 封包」、「看 request」、「看 response」、「captured」、「web-log」、「collector」時自動啟用。
---

# web-log-parse

協助 user 分析 [Web Log Capture extension](file:///Users/chunping.wang/project/web-log) 持續抓取的 HTTP(S) 封包。

**資料只在記憶體**：collector 跑在 `http://127.0.0.1:9999`，預設 ring buffer 上限 2 GiB，超過丟最舊。**不要嘗試讀檔案**。

## 第一步永遠先檢查 collector 狀態

```bash
curl -s http://127.0.0.1:9999/status | jq .
```

回應內容：
```json
{
  "count": 1234, "bytes": 12345678, "bytesHuman": "11.8 MiB",
  "maxBytes": 2147483648, "maxBytesHuman": "2048.0 MiB",
  "totalReceived": 5000, "totalDropped": 100,
  "rules": [...]
}
```

### Collector 沒在跑時（curl 連不到）

**不要默默略過，也不要不問就自己啟動。** 照這個流程走：

1. 明確告訴 user：Web Log collector（`localhost:9999`）目前沒在跑，所以現在沒有封包可查。
2. **主動詢問**要不要幫他啟動，例如：「collector 沒啟動，要我幫你在背景把它跑起來嗎？」
3. **得到 user 同意後**才啟動 —— 以背景方式跑（用 `run_in_background`，不要前景卡住對話）：
   ```bash
   node <repo>/collector/server.js
   ```
   `<repo>/collector/` 是 repo 根目錄下、與 `skills/` 同層的目錄。從這個 skill 往上兩層即 repo 根（`skills/web-log-parse/` → repo）；可用 `realpath` 解析這個 SKILL.md 的位置推得。預設安裝路徑為 `~/project/web-log`。
4. 啟動後等約 1 秒再 `curl -s http://127.0.0.1:9999/status` 確認起來了。
5. 提醒 user：collector 只是 buffer，還要到 `chrome://extensions` 載入 `<repo>/extension` 並按 popup「**Start capturing**」，才會有封包進來。
6. 若 user 不要你代勞，就把手動指令給他：
   ```bash
   cd ~/project/web-log/collector && node server.js
   ```

## API 一覽

| Method | Path | 用途 |
|---|---|---|
| GET | `/status` | buffer 狀態 + 目前 capture rules |
| GET | `/events?...` | 查詢，預設回 summary |
| GET | `/event/:idx` | 拿單筆完整資料（含 body） |
| POST | `/clear` | 清空 buffer |
| GET | `/config` | 目前 capture rules |
| POST | `/config` | 改 rules / maxBytes |

`/events` query params：
- `host` — host 子字串
- `method` — 精確比對（GET/POST/...）
- `path` — pathname 子字串
- `urlContains` — 完整 URL 子字串
- `status` — regex（如 `5..` 找 5xx）
- `since` — ISO 時間
- `source` — `webRequest` / `debugger`（HTTP response body）/ `websocket`
- `kind` — websocket 專用：`open` / `handshake` / `frame` / `close` / `error`
- `direction` — websocket frame 專用：`sent` / `received`
- `limit` — 預設 100、上限 5000
- `order` — `desc`（預設）或 `asc`
- `summary` — `0` 才回完整資料

## Event schema

webRequest（無 response body）：
```json
{
  "capturedAt": "ISO", "requestId": "...", "url": "...", "method": "GET",
  "type": "xmlhttprequest", "tabId": 12, "startedAt": 1716800000000,
  "completedAt": 1716800000500, "requestHeaders": {...},
  "requestBody": {"raw": "..."} 或 {"formData": {...}},
  "responseHeaders": {...}, "status": 200, "statusLine": "HTTP/1.1 200 OK",
  "fromCache": false, "ip": "1.2.3.4", "error": "net::ERR_..."
}
```

websocket frame：
```json
{
  "capturedAt": "ISO", "source": "websocket", "kind": "frame",
  "direction": "sent" | "received", "tabId": 12, "requestId": "...",
  "url": "wss://...", "opcode": 1,
  "payload": {"text": "..."} 或 {"base64": "..."}
}
```
`kind` 還會有 `open`、`handshake`（含 status/responseHeaders）、`close`、`error`。
opcode：1=text、2=binary、8=close、9=ping、10=pong。

debugger（**有 HTTP response body**，靠 url + 時間配對 webRequest）：
```json
{
  "capturedAt": "ISO", "source": "debugger", "tabId": 12,
  "url": "...", "status": 200, "mimeType": "application/json",
  "responseBody": {"text": "..."} 或 {"base64": "..."}
}
```

## 操作流程

1. **檢查 status**（上面）
2. **依 user 描述選 query**，例：
   - 「最近 20 筆」→ `curl -s 'http://127.0.0.1:9999/events?limit=20' | jq '.events[]'`
   - 「某 host 的 POST」→ `...?host=api.example.com&method=POST`
   - 「5xx」→ `...?status=5..`
   - 「看完整內容含 body」→ `...?urlContains=/foo&summary=0&source=debugger`
   - 「看 WebSocket 訊息」→ `...?source=websocket&kind=frame&summary=0`
   - 「只看 client 送出的 ws」→ `...?source=websocket&direction=sent`
3. **挑出 user 要的那筆**後展示 / 解析。常見：
   - JSON body：`jq` 直接 parse
   - SSE：拆 `data: ...\n\n` 逐行
   - base64：`base64 -d` 還原；若是 protobuf，先列 hex preview 並問 user .proto
   - grpc-web：前 5 bytes 是 flag+length，後面才是 protobuf payload

## 改 capture filter

User 想改抓什麼（例如「只抓 api.foo.com 的 POST」）有兩條路：
- 推薦：請 user 開 extension popup 用 UI 加 rule
- 也可直接打 collector：
  ```bash
  curl -s -X POST http://127.0.0.1:9999/config \
    -H 'Content-Type: application/json' \
    -d '{"rules":[{"action":"allow","host":"api.foo.com","method":"POST"}],"defaultAction":"deny"}'
  ```
  Extension 每 5 秒會 sync 一次 rules。

Rule 欄位：`action`(allow|deny)、`host`(substr)、`pathPrefix`、`method`、`urlRegex`，全部 AND；多條規則由上往下第一個命中為準；沒命中走 `defaultAction`。

## 回報原則

- 量大時**先摘要**（host / method / status 分布），再 drill-down
- Sensitive headers（`authorization`、`cookie`、`set-cookie`）預設 mask 成 `***`，user 明確要看才展開
- 主動提醒 `totalDropped > 0`（代表 buffer 滿了在丟舊資料）
- 不要 cache 結果 — 每次重新 query，buffer 隨時在變
