---
name: web-log-watch
description: 監聽 Web Log Capture collector，等到指定條件的封包出現後返回匹配的 events，讓 Claude 可以繼續往下開發。當 user 提到「等到」、「監聽封包」、「watch」、「等 request」、「等 API 觸發」、「等 ws message」、「直到出現」、「trigger 後繼續」時自動啟用。
---

# web-log-watch

阻塞式等待，直到 Web Log Capture buffer 出現符合條件的封包，就返回該批 events，讓你接著做下一步（解析、繼續實作、跑下一個動作）。

## 使用情境

- 「等使用者點 login 後拿到那筆 `/login` 回應再繼續」
- 「直到 WebSocket 收到 `kind=ready` 的 frame 才開始接著實作 client」
- 「等到 `/checkout` 出現 5xx，幫我看是哪個欄位壞了」
- 「等 30 秒看有沒有人在打這個 endpoint」

## 用法（給 Claude 看的）

呼叫 `scripts/wait-for.sh`，把要等的條件用 `--key value` 傳進去。它會 **阻塞輪詢** collector 的 `/events`，直到至少一筆命中或 timeout。

```bash
scripts/wait-for.sh --host api.foo.com --method POST --path /login
```

支援的 flag（對應 collector `/events` query）：

| flag | 範例 | 說明 |
|---|---|---|
| `--host` | `api.foo.com` | host 子字串 |
| `--method` | `POST` | HTTP method |
| `--path` | `/login` | pathname 子字串 |
| `--url` | `/v1/` | 完整 URL 子字串（給 urlContains）|
| `--status` | `5..` | status regex |
| `--source` | `websocket` | webRequest / debugger / websocket |
| `--kind` | `frame` | ws 專用：open/handshake/frame/close/error |
| `--direction` | `received` | ws frame 專用：sent/received |
| `--contains` | `error_code` | 命中後再 grep response body / ws payload 文本 |
| `--timeout` | `120` | 秒，預設 120；`0` 表示永遠等 |
| `--interval` | `1` | poll 間隔秒，預設 1 |
| `--limit` | `10` | 命中後最多回幾筆，預設 5 |
| `--collector` | `http://127.0.0.1:9999` | collector URL |

腳本行為：
1. 啟動時記錄目前時間 `t0`
2. 每 `interval` 秒打一次 `/events?since=t0&...`（只看新進來的）
3. 第一次有命中 → 印出 JSON（match array）並 exit 0
4. 超時 → 印 `{"ok":false,"reason":"timeout"}` 並 exit 124
5. Collector offline → exit 2 並提示啟動方式

## 你（Claude）該怎麼用

1. **先確認 user 真的要等**。「等到 X 出現再繼續」這類就是；「看一下最近的封包」應該用 [[web-log-parse]] 不是這個。

2. **先檢查 collector 在跑 + capture filter 允許這類封包**。若 filter 設成 `deny` 且沒 allow 這個 host，永遠等不到。
   ```bash
   curl -s http://127.0.0.1:9999/status | jq '{rules, count}'
   ```
   - **collector 沒在跑**（連不到，或 `wait-for.sh` 回 exit 2 / `collector offline`）：別不問就跑下去。先明確告訴 user collector 沒啟動，再**主動詢問**要不要幫他在背景啟動：「collector 沒在跑，要我幫你跑起來再開始等嗎？」得到同意後以 `run_in_background` 啟動 `node <repo>/collector/server.js`（`<repo>` 是這個 skill 往上三層的 repo 根，預設 `~/project/web-log`；exit 2 的 JSON 裡 `collectorDir` 也會直接給路徑），等約 1 秒 `curl /status` 確認起來，並提醒 user 還要載入 extension 按「Start capturing」，之後再開始 watch。user 不要代勞就給手動指令。
   - 若 filter 會擋掉要等的東西，提醒 user 改 popup rule（或主動幫他用 `POST /config` 改）。

3. **設合理 timeout**。預設 120 秒。長流程（user 要去操作 UI）給 300+；CI 場景給 30。`--timeout 0` 等到天荒地老，少用。

4. **執行並等**：
   ```bash
   bash scripts/wait-for.sh --host api.foo.com --method POST --path /login --timeout 180
   ```
   執行時告訴 user 你在等什麼、會等多久，**不要悶頭跑** — user 看不到 progress 會以為當掉。

5. **拿到結果就繼續**。返回的 JSON 是 events 摘要 array。要看 body 就照常拉 `/events?...&summary=0` 或 `/event/:idx`。

6. **沒等到（timeout）**：照實告訴 user 「等 N 秒沒看到符合條件的封包」，**不要硬說有**。問 user 是要繼續等、放寬條件、還是檢查 filter。

## 範例

等使用者完成登入：
```bash
bash scripts/wait-for.sh --host api.foo.com --path /login --method POST --timeout 300
```

等 ws ready 訊息：
```bash
bash scripts/wait-for.sh --source websocket --kind frame --direction received --contains '"type":"ready"'
```

等任何 5xx：
```bash
bash scripts/wait-for.sh --status '5..' --timeout 60
```

## 注意

- 一次只等**一個條件組合**。要等 A 或 B 兩種情境，請開兩次 watch（或在外層 loop / parallel）。
- Buffer 滿時舊資料會被丟。腳本用 `since=t0` 只看新封包，所以不會誤判舊資料。
- 命中後腳本就退出 — 不會持續監聽。要連續監聽請搭配 `/loop`。
