#!/usr/bin/env python3
"""從 collector events JSON (stdin) 撈 CometNewsFeedPaginationQuery 的 token，輸出 creds JSON。"""
import json, sys

d = json.load(sys.stdin)
target = None
for e in d.get("events", []):
    fd = (e.get("requestBody") or {}).get("formData") or {}
    name = (fd.get("fb_api_req_friendly_name") or [""])[0]
    if name == "CometNewsFeedPaginationQuery":
        target = e
        break

if not target:
    sys.exit("找不到 CometNewsFeedPaginationQuery，先到 FB 滾一下動態牆")

fd = target["requestBody"]["formData"]
hdr = target.get("requestHeaders") or {}
out = {
    "_comment": "auto-extracted by scripts/extract-creds.sh — DO NOT COMMIT",
    "c_user": fd.get("__user", [""])[0],
    "fb_dtsg": fd.get("fb_dtsg", [""])[0],
    "jazoest": fd.get("jazoest", [""])[0],
    "lsd": fd.get("lsd", [""])[0],
    "cookie": hdr.get("cookie", ""),
    "user_agent": hdr.get("user-agent", ""),
}
print(json.dumps(out, ensure_ascii=False, indent=2))
