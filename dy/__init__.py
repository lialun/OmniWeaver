"""抖音博主投稿抓取 + 站内 AI 转写与总结。

四个模块，各管一件事
====================

    browser   浏览器会话：扫码登录、登录态判定、健康分类、抓作品列表（单屏 / 滚到底）
    analyzer  站内「AI抖音」：iframe + SSE + 两轮 prompt + 验证码冷却
    pipeline  流水线：抓取 → 判定 → 挑新作品 → 下载 → 两轮 AI → Excel（增量 / 全量共用）
    cli       命令行入口

最小用法
========

    from dy import DouyinBrowser, Pipeline

    async with DouyinBrowser("data/profile") as browser:
        p = Pipeline(browser, video_dir="output", store_path="data/state.json")
        await p.round(["MS4wLjABAAAA..."], full=True)   # 全量
        # 或者 p.loop([...], once=False)                # 常驻增量

只想拿一份列表、不做 AI：

    from dy import DouyinBrowser

    async with DouyinBrowser("data/profile") as browser:
        snap = await browser.fetch_posts(sec_uid, scroll_until_done=True)
        for post in snap.posts:
            print(post.create_time, post.desc)
"""

from .analyzer import (DEFAULT_PROMPT, KIND_BUSY, KIND_NOTARGET, KIND_OK,
                       PROMPT_SUMMARY, PROMPT_TRANSCRIPT,
                       Analysis, Analyzer, analyze_once, answer_kind,
                       normalize_transcript, parse_sse, prune_profile_cache)
from .browser import (FATAL, UA, USABLE, DouyinBrowser, Health, Post, Snapshot,
                      classify, cookie_health, parse_sec_uid)
from .pipeline import COLUMNS, Pipeline, download_video, status_text, write_xlsx

__all__ = [
    # browser
    "DouyinBrowser", "Post", "Snapshot", "Health", "classify",
    "cookie_health", "parse_sec_uid", "USABLE", "FATAL", "UA",
    # analyzer
    "Analyzer", "Analysis", "analyze_once", "parse_sse",
    "PROMPT_TRANSCRIPT", "PROMPT_SUMMARY", "DEFAULT_PROMPT",
    "normalize_transcript", "answer_kind", "KIND_OK", "KIND_BUSY", "KIND_NOTARGET",
    "prune_profile_cache",
    # pipeline
    "Pipeline", "write_xlsx", "download_video", "status_text", "COLUMNS",
]

__version__ = "2.0.0"
