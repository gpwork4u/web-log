# Facebook 動態牆抓取範例

從 web-log buffer 看到 FB 動態牆是用 `CometNewsFeedPaginationQuery` 這支 GraphQL doc 在抓，
配對應的 doc_id (`26908819108738741`) 與 token 就能在 Python 重現呼叫。

## ⚠️ 警告

- **FB ToS 禁止自動化抓取**，這只是學術/個人 debug 用，不要拿去 production 或公開發佈
- 用到 `fb_dtsg` / `cookie` 等 session token，**不要 commit、不要外流**
- doc_id 與 schema FB 會改，定期重新抓對照

## 用法

```bash
cd ~/project/web-log/examples/fb-newsfeed

# 1) 確保 collector 跑著、extension 在抓 facebook.com，
#    去 https://www.facebook.com/ 滾一下動態牆讓 API 被呼叫

# 2) 從 buffer 自動抽 token
bash scripts/extract-creds.sh > creds.json

# 3) 跑單頁
python3 fb_newsfeed.py fetch > raw.txt
python3 fb_newsfeed.py parse < raw.txt

# 4) 翻頁版（fetch + parse + 自動帶 cursor）
python3 fb_newsfeed.py run --pages 3 --sleep 2

# 輸出每行一筆 jsonl，欄位：
#   author / created_at / message / permalink / reactions / comments / shares
```

## 檔案

- `fb_newsfeed.py` — request + parse 主程式
- `creds.template.json` — token 範本
- `scripts/extract-creds.sh` — 從 web-log buffer 自動抽 token
- `creds.json` — 你的實際 token（已加 .gitignore）

## doc_id / friendly_name 失效時

```bash
# 從 buffer 找最新的
curl -s 'http://127.0.0.1:9999/events?urlContains=graphql&method=POST&summary=0&limit=20' \
  | python3 -c "
import json,sys
for e in json.load(sys.stdin)['events']:
  fd=(e.get('requestBody') or {}).get('formData') or {}
  n=(fd.get('fb_api_req_friendly_name') or [''])[0]
  d=(fd.get('doc_id') or [''])[0]
  if 'Feed' in n: print(n, d)
"
```

把回傳的 `doc_id` 更新到 `fb_newsfeed.py` 頂部的 `DOC_ID` 常數。
