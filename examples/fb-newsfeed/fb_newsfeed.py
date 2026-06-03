#!/usr/bin/env python3
"""
Facebook 動態牆（CometNewsFeedPaginationQuery）request + parse 範例。

警告：
- FB ToS 禁止自動化抓取，這支腳本只適合本機 debug 自己的帳號。
- 用到 cookie / fb_dtsg / lsd 等 session token，不要外流、不要上 git。
- doc_id / GraphQL schema FB 會定期改，hash 失效就重新從 web-log 撈一筆對照。

用法：
    1. 編 creds.json（從 creds.template.json 複製過來）填上你的 token
    2. python3 fb_newsfeed.py fetch              # 抓一頁，dump raw 到 stdout
    3. python3 fb_newsfeed.py parse < raw.txt    # parse raw → 簡化的 feed list
    4. python3 fb_newsfeed.py run --pages 3      # fetch + parse + 自動翻頁

token 怎麼拿：
    - 開 web-log（collector 跑著、extension allow facebook.com），刷一下動態牆
    - 跑：scripts/extract-creds.sh  自動從 buffer 撈出來填好 creds.json
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlencode

import urllib.request

ENDPOINT = "https://www.facebook.com/api/graphql/"
DOC_ID = "26908819108738741"  # CometNewsFeedPaginationQuery — 失效時請從 buffer 撈最新的
FRIENDLY = "CometNewsFeedPaginationQuery"


def load_creds(path: str = "creds.json") -> dict:
    p = Path(path)
    if not p.exists():
        sys.exit(f"找不到 {path} — 從 creds.template.json 複製過去並填好 token")
    return json.loads(p.read_text())


def build_form(creds: dict, *, count: int = 5, cursor: str | None = None) -> dict:
    variables = {
        "RELAY_INCREMENTAL_DELIVERY": True,
        "count": count,
        "cursor": cursor,
        "feedLocation": "NEWSFEED",
        "feedStyle": "DEFAULT",
        "feedbackSource": 1,
        "focusCommentID": None,
        "orderby": ["TOP_STORIES"],
        "privacySelectorRenderLocation": "COMET_STREAM",
        "renderLocation": "homepage_stream",
        "scale": 2,
        "useDefaultActor": False,
    }
    return {
        "av": creds["c_user"],
        "__user": creds["c_user"],
        "__a": "1",
        "__req": "1",
        "__rev": "1",
        "__comet_req": "15",
        "__crn": "comet.fbweb.CometHomeRoute",
        "fb_dtsg": creds["fb_dtsg"],
        "jazoest": creds["jazoest"],
        "lsd": creds["lsd"],
        "fb_api_caller_class": "RelayModern",
        "fb_api_req_friendly_name": FRIENDLY,
        "doc_id": DOC_ID,
        "server_timestamps": "true",
        "variables": json.dumps(variables, separators=(",", ":")),
    }


def fetch(creds: dict, cursor: str | None = None, count: int = 5) -> str:
    form = build_form(creds, count=count, cursor=cursor)
    body = urlencode(form).encode()
    req = urllib.request.Request(
        ENDPOINT,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": creds.get(
                "user_agent",
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
            ),
            "Accept": "*/*",
            "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
            "Origin": "https://www.facebook.com",
            "Referer": "https://www.facebook.com/",
            "X-FB-Friendly-Name": FRIENDLY,
            "X-FB-LSD": creds["lsd"],
            "X-ASBD-ID": "359341",
            "Cookie": creds["cookie"],
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Dest": "empty",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read().decode("utf-8", errors="replace")


def parse_stream(text: str) -> list[dict]:
    """FB Relay streaming：一個 response 含多段 JSON，用 \\n 分隔。"""
    out = []
    for line in text.split("\n"):
        line = line.strip()
        if not line:
            continue
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return out


def iter_edges(chunks: list[dict]) -> Iterator[dict]:
    """從 Relay chunk 群裡撈出 newsfeed edges（含 initial payload + incremental）。"""
    for c in chunks:
        # 主 payload
        data = c.get("data") or {}
        feed = (data.get("viewer") or {}).get("news_feed") or {}
        for e in feed.get("edges") or []:
            yield e
        # incremental payloads（label / path / data）
        if c.get("label") and "data" in c:
            yield c


def get(d: Any, *keys, default=None):
    for k in keys:
        if not isinstance(d, dict):
            return default
        d = d.get(k)
        if d is None:
            return default
    return d


def simplify_edge(edge: dict) -> dict | None:
    """挑常用欄位。動態結構常變，遇到沒有的就 None。"""
    node = edge.get("node") or {}
    story = node if node.get("__typename") in ("Story", None) else node

    actors = get(story, "comet_sections", "context_layout", "story", "actors") or \
             get(story, "actors") or []
    author = (actors[0].get("name") if actors else None) or \
             get(story, "comet_sections", "actor_photo", "story", "actors", default=[{}])[0].get("name") \
             if isinstance(get(story, "comet_sections", "actor_photo", "story", "actors"), list) else None

    msg = get(story, "comet_sections", "content", "story", "message", "text") or \
          get(story, "message", "text")

    permalink = get(story, "wwwURL") or get(story, "url") or \
                get(story, "comet_sections", "content", "story", "wwwURL")

    created = get(story, "creation_time") or \
              get(story, "comet_sections", "context_layout", "story", "creation_time")

    feedback = get(story, "feedback") or get(story, "comet_sections", "feedback", "story", "feedback") or {}
    reactions = get(feedback, "reaction_count", "count") or get(feedback, "reactors", "count")
    comments = get(feedback, "total_comment_count") or get(feedback, "comments_count_summary_renderer", "feedback", "total_comment_count")
    shares = get(feedback, "share_count", "count") or get(feedback, "share_count_reduced")

    if not any([author, msg, permalink]):
        return None

    return {
        "author": author,
        "created_at": created,
        "message": (msg[:300] + "…") if msg and len(msg) > 300 else msg,
        "permalink": permalink,
        "reactions": reactions,
        "comments": comments,
        "shares": shares,
    }


def parse(text: str) -> dict:
    chunks = parse_stream(text)
    stories = []
    for e in iter_edges(chunks):
        s = simplify_edge(e)
        if s:
            stories.append(s)

    # 找下一頁 cursor
    next_cursor = None
    for c in chunks:
        pi = get(c, "data", "viewer", "news_feed", "page_info") or \
             get(c, "data", "news_feed", "page_info")
        if isinstance(pi, dict) and pi.get("end_cursor"):
            next_cursor = pi["end_cursor"]
            break

    return {"stories": stories, "next_cursor": next_cursor, "chunks": len(chunks)}


def cmd_fetch(args):
    creds = load_creds(args.creds)
    print(fetch(creds, cursor=args.cursor, count=args.count))


def cmd_parse(args):
    text = sys.stdin.read()
    print(json.dumps(parse(text), ensure_ascii=False, indent=2))


def cmd_run(args):
    creds = load_creds(args.creds)
    cursor = args.cursor
    for page in range(args.pages):
        sys.stderr.write(f"[page {page + 1}/{args.pages}] cursor={('…' + cursor[-12:]) if cursor else 'INITIAL'}\n")
        text = fetch(creds, cursor=cursor, count=args.count)
        r = parse(text)
        for s in r["stories"]:
            print(json.dumps(s, ensure_ascii=False))
        if not r["next_cursor"]:
            sys.stderr.write("(沒有下一頁 cursor，停止)\n")
            break
        cursor = r["next_cursor"]
        time.sleep(args.sleep)


def main():
    p = argparse.ArgumentParser(description="FB CometNewsFeedPaginationQuery client")
    p.add_argument("--creds", default="creds.json")
    sub = p.add_subparsers(dest="cmd", required=True)

    pf = sub.add_parser("fetch", help="抓一頁原始 response 到 stdout")
    pf.add_argument("--cursor", default=None)
    pf.add_argument("--count", type=int, default=5)
    pf.set_defaults(func=cmd_fetch)

    pp = sub.add_parser("parse", help="從 stdin 讀 raw 並 parse")
    pp.set_defaults(func=cmd_parse)

    pr = sub.add_parser("run", help="fetch + parse + 翻頁")
    pr.add_argument("--cursor", default=None)
    pr.add_argument("--count", type=int, default=5)
    pr.add_argument("--pages", type=int, default=1)
    pr.add_argument("--sleep", type=float, default=2.0, help="頁間延遲秒，別太快")
    pr.set_defaults(func=cmd_run)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
