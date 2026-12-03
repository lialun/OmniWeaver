"""统一流水线：抓取 → 判定 → 增量 → 下载 → 两轮 AI → Excel。

只有一条链路，两个模式
====================
- **增量模式**（默认）：只读第一屏，只处理"比上次见过的最新一条还新"的作品。
  适合常驻轮询，看有没有发新视频。
- **全量模式**（`full=True`）：一直滚到底拿到全部作品，逐条补齐。
  适合第一次把历史扒下来。

两者共用同一份状态（`data/state.json`）、同一个视频目录、同一张 Excel。
所以"全量跑一半断了"和"日常增量"是同一套恢复逻辑：已经做完的直接跳过。

每条作品的两轮对话
================
1. `analyzer.transcribe()` —— 逐字语音转写
2. `analyzer.summarize()`  —— 内容纪要

为什么两轮都做、而不是只做总结：转写是全量信息源（一条 4 分钟视频约 1000 字），
而 AI 的总结被平台锁死在 200~300 字（见 DESIGN §10.3）。要细节只能靠转写。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import random
import re
import time
from pathlib import Path
from typing import Sequence

import httpx
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from .analyzer import Analyzer, normalize_transcript
from .browser import (UA, USABLE, DouyinBrowser, Health, Post, classify,
                      cookie_health)


# -------------------------------------------------------------------- 下载
def make_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        follow_redirects=True, timeout=180,
        headers={"User-Agent": UA, "Referer": "https://www.douyin.com/"})


async def download_video(client: httpx.AsyncClient, post: Post, video_dir: Path,
                         log=print) -> Path | None:
    """把一条视频下到 video_dir，返回本地路径；失败返回 None。

    - 直链有时效，必须用当轮响应里的 url_list
    - 用 .part 临时文件 + replace 原子落盘，避免中断留下半截文件被当成已下载
    """
    if not post.video_urls:
        log("   ❌ 没有直链（可能是图文，不是视频）")
        return None

    video_dir.mkdir(parents=True, exist_ok=True)
    day = time.strftime("%Y%m%d", time.localtime(post.create_time or time.time()))
    safe = re.sub(r'[\\/:*?"<>|#@\s]+', "_", post.desc)[:40].strip("_") or "video"
    dest = video_dir / f"{day}_{post.aweme_id}_{safe}.mp4"
    if dest.exists() and dest.stat().st_size > 20 * 1024:
        log(f"   ⏭ 已存在 {dest.name}")
        return dest

    for url in post.video_urls:
        try:
            r = await client.get(url)
            if r.status_code == 200 and len(r.content) > 20 * 1024:
                part = dest.with_suffix(".part")
                part.write_bytes(r.content)
                part.replace(dest)
                log(f"   ✅ {dest.name} ({len(r.content) / 1048576:.2f}MB)")
                return dest
            log(f"   直链返回 status={r.status_code} len={len(r.content)}")
        except Exception as e:
            log(f"   下载尝试失败: {type(e).__name__}: {str(e)[:80]}")
    log("   ❌ 下载失败")
    return None

# (表头, 列宽) —— 列宽单位约等于一个 ASCII 字符，中文要占两格
COLUMNS = [
    ("序号", 6),
    ("博主", 16),
    ("发布时间", 18),
    ("标题（描述）", 42),
    ("视频地址", 46),
    ("时长(秒)", 9),
    ("点赞", 9),
    ("评论", 9),
    ("话题标签", 30),
    ("本地文件", 42),
    ("语音原文（AI 逐字转写）", 72),
    ("原文字数", 10),
    ("AI 总结", 72),
    ("总结字数", 10),
    ("状态", 22),
    ("aweme_id", 22),
]

_HASHTAG_RE = re.compile(r"#([^#\s]+)")


def _hashtags(desc: str) -> str:
    return " ".join(_HASHTAG_RE.findall(desc or ""))


def _clip(text: str, limit: int = 32000) -> str:
    """Excel 单元格上限 32767 字符，超了会被截断且文件可能打不开"""
    text = text or ""
    return text if len(text) <= limit else text[:limit] + "…（已截断）"


def _fmt_time(ts: int) -> str:
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(ts)) if ts else ""


def status_text(item: dict) -> str:
    """把两个阶段的状态压成一句人话，方便在表里一眼看出哪条没跑通"""
    t, s = item.get("t_state"), item.get("s_state")
    if t == "blocked" or s == "blocked":
        return "⏸ 风控冷却中"
    if t == "busy" or s == "busy":
        return "⏳ 平台排队中（可重跑）"
    if t == "notarget" or s == "notarget":
        return "⚠️ AI 未拿到视频（重试无效）"
    if t is None and s is None:
        return "待分析"
    if t == "ok" and s == "ok":
        return "✅ 完成" if item.get("targeted", True) else "⚠️ 完成（AI 未定位到视频）"
    if t == "ok" and s is None:
        return "◐ 只有转写"
    if t is None and s is not None:
        return "◐ 只有总结"
    if (item.get("tries") or 0) >= 3:
        return f"❌ 已放弃：{(item.get('error') or '')[:40]}"
    return f"❌ 失败：{(item.get('error') or '')[:40]}"


class Pipeline:
    """一条流水线，管住"抓取 → 下载 → 分析 → 导出"的全过程。"""

    def __init__(self, browser: DouyinBrowser, *,
                 video_dir: str | Path = "output",
                 store_path: str | Path = "data/state.json",
                 profile: str | Path = "data/profile",
                 captcha_path: str | Path = "data/captcha_state.json",
                 interval: int = 1200,
                 max_fail: int = 3,
                 max_tries: int = 3,
                 delay: tuple[float, float] = (8, 15),
                 auto_export: bool = True,
                 export_dir: str | Path | None = None,
                 log=print):
        self.browser = browser
        self.video_dir = Path(video_dir)
        self.store_path = Path(store_path)
        # Excel 默认跟着视频目录走（单博主时代就是这样）。多博主时视频在
        # `creators/<博主>/videos/`，表要放到上一层的博主目录里，不然清单混进
        # 视频堆里既难找、也会被 `*.mp4` 的清理脚本误伤。
        self.export_dir = Path(export_dir) if export_dir else None
        self.profile = str(profile)
        self.captcha_path = Path(captcha_path)
        self.interval = interval
        self.max_fail = max_fail          # 连续多少轮全失败 → 判定要重新登录
        self.max_tries = max_tries        # 单条失败多少次后放弃
        self.delay = delay                # 两次 AI 调用之间的随机间隔
        self.log = log

        self.status: Health = Health.OK
        self.fails = 0
        self.cycles = 0
        # 平台"排队中"不是风控、也不该算这条失败，但它是整体限流的信号：
        # 连续撞上就说明额度还没恢复，下一轮要越等越久，别每 10 分钟白滚 30 屏再撞一次。
        # 0=正常；1 次→10min，2 次→20min，3 次→40min，4 次及以上→60min 封顶。
        self.busy_streak = 0
        # 每条做完顺手刷新 Excel。和 round(export=) 是两件事：那个管轮末导出，
        # 这个管过程中的增量刷新（--loop 时轮末几乎永远不到，只能靠这个）。
        self.auto_export = auto_export
        self._export_fails = 0
        self.state: dict = self._load()

        # 本轮真正处理完的作品（aweme_id）。`dy sync` 结束时用它渲染"新增摘要"，
        # 定时任务只要原样转述就行 —— 不让模型自己去 1200+ 条 state 里筛，
        # 那样既慢，又容易漏条或者把总结配错标题。
        self.processed: list[str] = []

    # ---------------------------------------------------------------- 状态文件
    def _load(self) -> dict:
        if self.store_path.exists():
            with contextlib.suppress(Exception):
                d = json.loads(self.store_path.read_text(encoding="utf-8"))
                if "items" in d:
                    return d
        return {"creators": {}, "items": {}}

    def _save(self) -> None:
        self.store_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.store_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=1),
                       encoding="utf-8")
        tmp.replace(self.store_path)       # 原子写：被 kill 也不会留坏 JSON

    @property
    def items(self) -> dict:
        return self.state["items"]

    def _creator(self, sec_uid: str) -> dict:
        return self.state["creators"].setdefault(
            sec_uid, {"newest_ts": 0, "last_count": 0, "nickname": ""})

    # ---------------------------------------------------------------- 单轮
    async def sync(self, sec_uid: str, *, full: bool = False, limit: int = 0,
                   download: bool = True, analyze: bool = True,
                   redo: bool = False) -> tuple[Health, str]:
        """处理一位博主：抓取 → 判定健康 → 挑出要做的事 → 逐条下载和分析。

        返回 (健康状态, 说明)，说明会打到日志里。
        """
        ck = cookie_health(self.profile)
        self.processed = []            # 每轮重新计，摘要只反映这一轮
        snap = await self.browser.fetch_posts(sec_uid, scroll_until_done=full)
        ent = self._creator(sec_uid)
        # "条数骤降"只在全量模式下才有意义：增量模式本来就只读第一屏，
        # 拿 36 条去比全量的 1234 条会天天误报。
        prev = (ent.get("last_count") or None) if full else None
        status, detail = classify(snap, ck, prev)

        who = snap.nickname or f"…{sec_uid[-8:]}"
        self.log(f"{who} 状态={status.value} :: {detail}"
                 + (f"；滚了 {snap.scrolls_done} 屏，has_more={snap.api_has_more}"
                    if full else ""))
        if status not in USABLE:
            return status, detail

        ent["nickname"] = snap.nickname or ent.get("nickname", "")
        if full:
            ent["last_count"] = len(snap.posts)   # 只有全量拿到的才是真实作品总数
        ent["last_ok_at"] = int(time.time())

        # 水位线要在落盘**之前**算好并写进 ent，否则中断后会留下"记录已经进来了、
        # 水位还停在旧值"的状态，下一轮会把这一整批当成新作品再走一遍。
        newest = max((p.create_time for p in snap.posts), default=0)
        mark = ent.get("newest_ts") or 0

        # 挑待办放在水位判断之前算 —— 因为"有没有被 --limit 截断"会影响水位怎么写。
        if full:
            targets = list(snap.posts)
        else:
            # 只认"比上次见过的最新一条还新"的作品。
            # 页面每次返回条数并不固定（20~57 条），多出来的是更旧的历史作品。
            targets = [p for p in snap.posts if p.create_time >= mark]
            if mark:
                stale = len(snap.posts) - len(targets)
                if stale:
                    self.log(f"   忽略 {stale} 条更旧的作品（翻页深度变化带出来的历史）")

        truncated = False
        if limit:
            n_before = len(targets)
            targets = targets[:limit]
            if n_before > limit:
                truncated = True
                self.log(f"   ⚠️ --limit {limit} 截掉 {n_before - limit} 条，"
                         f"本轮不推进水位（下轮接着补）")

        # 水位**先不动**，等本轮确认跑干净了再推进。
        #
        # 增量判定只认 `create_time >= 水位`，所以水位一旦高过某条未完成的作品，
        # 它就永久出局。中断（Ctrl-C / OOM）、撞风控提前结束、`--limit` 截断，
        # 都会留下"水位很高、一堆记录没做"的状态，而症状是「状态正常、0 条要处理」
        # —— 看着像没事，数据再也补不回来。2026-10-24 一次 `--limit 2` 的试跑
        # 就这样吞掉了付鹏的 55 条（水位被推到最新一条，剩下 56 条全被判成历史）。
        #
        # 推迟的代价只是下一轮把已完成的再枚举一遍，`_needs_work()` 会把它们跳掉，
        # 几乎不花钱 —— 拿这点开销换"绝不静默丢数据"，很值。
        ent["newest_ts"] = mark

        # 先把元数据全部并进状态（即使不下载，列表也要是全的）
        for p in snap.posts:
            self._merge(p)
        # ⚠️ 立刻落盘，别等后面。
        #
        # 这里曾经是个数据一致性坑：`_merge` 只改内存，而 `_save()` 原先只在
        # "每条处理完" 和 "本轮结束" 时才调。中间这段窗口一旦被 kill（Ctrl-C、
        # OOM、断电、或者手动停任务），刚枚举到的新作品就只在内存里 ——
        # 结果是视频下载了、记录却查不到，成了孤儿文件（2026-10-24 那条 11:15
        # 的视频就这么丢过，靠 `sync --full` 重新枚举才补回来）。
        #
        # 代价：一次 `_save()` 实测 18ms（5.4MB JSON + 原子改名），相对枚举本身
        # 几十秒完全可以忽略。**先落盘，再干活** —— 宁可多写一次也不能丢记录。
        self._save()

        todo = [p for p in targets if self._needs_work(p, download, analyze, redo)]
        if not todo:
            self.log("   没有要处理的作品")
            # 没有待办 = 该做的都做完了，可以推进水位（被 --limit 截断时除外）
            if not truncated:
                ent["newest_ts"] = max(mark, newest)
            self._save()
            return status, detail
        self.log(f"   本轮处理 {len(todo)} 条（下载={'开' if download else '关'}，"
                 f"分析={'开' if analyze else '关'}）")

        client = make_client()
        analyzer = None
        interrupted = False             # 撞风控 / 平台排队导致提前收工
        try:
            if analyze:
                analyzer = Analyzer(self.profile, cooldown_path=self.captcha_path,
                                    log=self.log)
            for i, post in enumerate(todo, 1):
                item = self.items[post.aweme_id]
                self.log(f"[{i}/{len(todo)}] {_fmt_time(post.create_time)} "
                         f"{post.desc[:34] or '(无描述)'}")
                if download and not item.get("file"):
                    # 先看磁盘上是不是已经有了。`file` 字段有可能因为历史的数据清洗
                    # 被清空，这时直接重下就会**再存一份**：文件名是
                    # `<日期>_<aweme_id>_<描述>.mp4`，描述改过之后新旧两个名字不同，
                    # 于是同一作品在 output/ 里出现两个 17MB 的文件（2026-10-24 实测
                    # 出现过一个）。aweme_id 是唯一的，按它找回来即可。
                    reused = self._existing_video(post.aweme_id)
                    if reused:
                        item["file"] = reused.name
                        self.log(f"   ↺ 磁盘上已有这个视频，直接复用：{reused.name[-40:]}")
                        self._save()
                    else:
                        path = await download_video(client, post, self.video_dir, self.log)
                        item["file"] = path.name if path else ""
                        # 下载完立刻记下来。不然"文件已经在磁盘上、state 里却没这个字段"
                        # 就是孤儿：下次跑还会重下一遍（占磁盘、白花带宽），Excel 那列也是空的。
                        # 分析可能要好几分钟，这中间被 kill 的窗口必须堵住。
                        self._save()
                if analyze and self._should_analyze(item, redo):
                    if not await self._two_turns(analyzer, item, redo):
                        # 两种情况都会让本轮停下，但原因不同，日志别混着写：
                        # busy=平台排队（额度问题，等就完了），blocked=真风控（要处理验证码）
                        if item.get("t_state") == "busy" or item.get("s_state") == "busy":
                            self.log("   ⏸ 平台排队，本轮提前结束，稍后自动重试")
                        else:
                            self.log("   ⏸ 触发风控，本轮提前结束，稍后会自动重试")
                        interrupted = True
                        break
                self._save()               # 每条落盘 = 断点续跑
                self.processed.append(post.aweme_id)   # 记进本轮摘要
                self._refresh_export()     # 顺带刷新 Excel，让人随时能看到进度
        finally:
            await client.aclose()
            if analyzer is not None:
                await analyzer.close()

        # 只有整轮没被打断、也没被 --limit 截断，才敢把水位推到最新。
        # 否则宁可让下一轮把这一批重新枚举一遍（`_needs_work` 会跳过已完成的）。
        if not interrupted and not truncated:
            ent["newest_ts"] = max(mark, newest)
        self._save()
        return status, detail

    def _existing_video(self, aweme_id: str) -> Path | None:
        """磁盘上是否已经有这条作品的视频文件。

        文件名是 `<日期>_<aweme_id>_<描述>.mp4`，所以用 `*_<aweme_id>_*.mp4` 就能
        精确命中，跟描述改没改过无关。有多个就取最新的那个（正常不该有，出现过说明
        早先产生过重复，这里顺手把它当成"已下载"，别再下一份）。
        """
        try:
            hits = list(self.video_dir.glob(f"*_{aweme_id}_*.mp4"))
        except OSError:
            return None
        if not hits:
            return None
        return max(hits, key=lambda p: p.stat().st_mtime)

    def render_digest(self, *, nickname: str = "", budget: int = 6000) -> str:
        """把这一轮真正处理过的作品渲染成一段能直接转给人看的摘要。

        给 `dy sync` 结束时打印用。定时任务的 agent 只要原样转述 —— 不让模型自己
        去 1200+ 条 state 里挑，那样既慢、又容易漏条或者把总结配到错的标题上。

        条数多时每条少给一点原文；总量另有硬上限，避免一条长视频把整条消息撑爆。

        注意这里**不过滤**没有内容的条目：AI 偶尔拿不到某条视频（notarget），但
        "有新视频但读不到内容"本身就是要让人知道的事，只给标题也比静默略过好，
        否则会出现"日志说处理 3 条、摘要只列 2 条"的对不上。
        """
        rows = [self.items[i] for i in self.processed if i in self.items]
        if not rows:
            return ""
        rows.sort(key=lambda v: v.get("create_time") or 0, reverse=True)

        keep = 600 if len(rows) <= 3 else 250      # 每条原文最多展示多少字
        out = [f"════ {nickname or '本轮'}：新增 {len(rows)} 条 ════"]
        for v in rows:
            secs = int((v.get("duration_ms") or 0) / 1000)
            when = time.strftime("%m-%d %H:%M",
                                time.localtime(v.get("create_time") or 0))
            title = (v.get("desc") or "(无描述)").strip()
            out.append("")
            out.append(f"【{when} · {secs // 60:02d}:{secs % 60:02d}】{title}")
            # 链接紧跟标题，方便直接点进去看；老数据没这个字段时按 aweme_id 拼
            url = (v.get("page_url")
                   or f"https://www.douyin.com/video/{v.get('aweme_id')}")
            out.append(f"▸ 视频：{url}")

            summary = (v.get("summary") or "").strip()
            trans = (v.get("transcript") or "").strip()
            if not summary and not trans:
                out.append("▸ 内容：（AI 没拿到这条视频，建议直接点开看）")
                continue
            if summary:
                out.append(f"▸ AI 总结：{summary}")
            if trans == "【本视频无语音】":
                out.append("▸ 语音原文：（这条视频没有语音）")
            elif trans:
                if len(trans) <= keep:
                    out.append(f"▸ 语音原文：{trans}")
                else:
                    out.append(f"▸ 语音原文（前 {keep} 字，共 {len(trans)} 字）："
                               f"{trans[:keep]}……")
            elif not summary:
                out.append("▸ 语音原文：（AI 没拿到这条视频的转写）")

        text = "\n".join(out)
        if len(text) > budget:
            text = (text[:budget].rstrip()
                    + "\n……（内容较长，完整原文见对应博主的 Excel）")
        return text

    def _merge(self, post: Post) -> None:
        item = self.items.setdefault(post.aweme_id, {})
        item.update(post.to_dict())        # 元数据每次刷新，分析结果保留
        item.setdefault("t_state", None)
        item.setdefault("s_state", None)
        item.setdefault("f_state", None)
        item.setdefault("tries", 0)

    def _needs_work(self, post: Post, download: bool, analyze: bool,
                    redo: bool) -> bool:
        item = self.items.get(post.aweme_id) or {}
        if download and not item.get("file"):
            return True
        return bool(analyze and self._should_analyze(item, redo))

    def _should_analyze(self, item: dict, redo: bool) -> bool:
        if redo:
            return True
        if item.get("t_state") == "ok" and item.get("s_state") == "ok":
            return False
        if (item.get("tries") or 0) >= self.max_tries:
            return False                   # 反复失败的别再耗配额
        # AI 明确说拿不到这个视频，重试是纯浪费。实测这类占了"排队"的 11/19，
        # 不排除掉的话每轮都会从它开始、撞一次、停一轮，永远卡死在同一批上。
        # 想重来只能显式 --redo。
        if item.get("t_state") == "notarget" or item.get("s_state") == "notarget":
            return False
        return True

    async def _two_turns(self, analyzer: Analyzer, item: dict,
                         redo: bool = False) -> bool:
        """一条视频的两轮对话。返回 False 表示该停下本轮（撞风控 / 平台排队）。

        `redo=True` 时不去看 item 里已有的 t_state / s_state —— 那是"上次做完了"的
        标记，但 redo 的语义就是"不管上次，重做一遍"。两个状态都靠 `done` 标志判断，
        不然 --redo 会静默什么都不做。
        """
        aid = item["aweme_id"]
        # notarget 也算"不用再做"：AI 明确说拿不到这条视频，再做一遍还是同样的结果
        done_t = item.get("t_state") in ("ok", "notarget") and not redo
        done_s = item.get("s_state") in ("ok", "notarget") and not redo

        if not done_t:
            r = await analyzer.transcribe(aid)
            item["t_state"] = "ok" if r.ok else ("blocked" if r.blocked else "fail")
            item["t_elapsed"] = r.elapsed
            item["t_raw"] = r.raw_bytes
            if r.ok:
                self.busy_streak = 0        # 拿到真答案，说明额度已恢复
                item["transcript"] = r.text
                item["targeted"] = r.targeted
                self.log(f"   ① 转写 {len(r.text)} 字 / {r.elapsed}s "
                         f"（流 {r.raw_bytes / 1048576:.2f}MB）")
                await asyncio.sleep(random.uniform(*self.delay))
            else:
                item["t_state"] = "busy" if r.busy else item["t_state"]
                item["error"] = r.error
                if r.notarget:
                    # 整条放弃：转写拿不到，总结也一定拿不到，别再浪费一次调用
                    item["t_state"] = "notarget"
                    item["s_state"] = item.get("s_state") or "notarget"
                    self.log(f"   ⚠️ AI 没拿到视频，整条跳过：{r.error[:50]}")
                    return True                 # 不停本轮，后面的还能跑
                if r.busy:      # 平台限流，不算这条的失败，别烧重试次数
                    self.busy_streak += 1
                    self.log(f"   ⏳ 平台排队：{r.error[:60]}")
                    return False
                item["tries"] = (item.get("tries") or 0) + 1
                self.log(f"   ① 转写失败：{r.error[:80]}")
                return not r.blocked

        if not done_s:
            r = await analyzer.summarize(aid)
            item["s_state"] = "ok" if r.ok else ("blocked" if r.blocked else "fail")
            item["s_elapsed"] = r.elapsed
            item["s_raw"] = r.raw_bytes
            if r.ok:
                self.busy_streak = 0
                item["summary"] = r.text
                item["targeted"] = item.get("targeted", True) and r.targeted
                item["analyzed_at"] = _fmt_time(int(time.time()))
                self.log(f"   ② 总结 {len(r.text)} 字 / {r.elapsed}s")
            else:
                item["s_state"] = "busy" if r.busy else item["s_state"]
                item["error"] = r.error
                if r.notarget:
                    item["s_state"] = "notarget"
                    self.log(f"   ⚠️ AI 没拿到视频，跳过总结：{r.error[:50]}")
                    return True
                if r.busy:
                    self.busy_streak += 1
                    self.log(f"   ⏳ 平台排队：{r.error[:60]}")
                    return False
                item["tries"] = (item.get("tries") or 0) + 1
                self.log(f"   ② 总结失败：{r.error[:80]}")
                return not r.blocked
        return True

    # ---------------------------------------------------------------- 排版回补
    def fix(self, *, limit: int = 0) -> tuple[int, int]:
        """把已有记录的转写稿重新排一次版（"一逗一行" → 段落）。**不联网。**。

        只动排版，不动一个字：不猜词、不纠错、不替换同音字。转写里听错的地方
        一律原样保留 —— 要改只能人工在 Excel 里改，程序不去猜（见 DESIGN §10.4）。

        幂等，顺便可以在改了 `para_chars` 之后重排历史数据。
        返回 (处理条数, 真的变了的条数)。
        """
        todo = [it for it in self.items.values() if it.get("transcript")]
        if limit:
            todo = todo[:limit]

        changed = 0
        for item in todo:
            before = item["transcript"]
            item["transcript"] = normalize_transcript(before)
            item["f_state"] = "ok"
            item["f_at"] = _fmt_time(int(time.time()))
            if item["transcript"] != before:
                changed += 1
        self._save()
        return len(todo), changed

    # ---------------------------------------------------------------- 纯补跑（不枚举）
    def todo_items(self, redo: bool = False) -> list[dict]:
        """还没做完、且值得再做的条目，按发布时间从新到旧。

        排除三类：已完成的、`notarget`（AI 拿不到视频，再做也一样）、
        重试次数用完的。
        """
        out = []
        for it in self.items.values():
            if not redo:
                t, s = it.get("t_state"), it.get("s_state")
                if t == "ok" and s == "ok":
                    continue
                if t == "notarget" or s == "notarget":
                    continue
                if (it.get("tries") or 0) >= self.max_tries:
                    continue
            out.append(it)
        out.sort(key=lambda e: (e.get("create_time") or 0, e.get("aweme_id") or ""),
                 reverse=True)
        return out

    async def retry_todo(self, *, limit: int = 0, redo: bool = False) -> dict:
        """只补做待办分析，**完全不碰作品列表接口**。

        为什么单开这条路径：`sync()` 每一轮都要 `--full` 滚三十来屏重新枚举，
        撞限流后重试又从头枚举一遍。实测 25 轮里有 11 轮只跑了不到 5 条 ——
        枚举的请求和耗时全白花，还多给风控送了信号。
        而 AI 分析只需要 `aweme_id`，根本不需要列表。

        代价：不刷新直链，所以这里不下载视频。要下载走 `sync`。
        """
        todo = self.todo_items(redo)
        total = len(todo)
        if limit:
            todo = todo[:limit]
        if not todo:
            self.log("没有待办，全部完成")
            return {"done": 0, "remaining": 0, "stopped": "", "total": 0}

        self.log(f"待补 {len(todo)} 条（不枚举列表，直接用已有 aweme_id）")
        analyzer = Analyzer(self.profile, cooldown_path=self.captcha_path,
                            log=self.log)
        done, stopped = 0, ""
        try:
            for i, item in enumerate(todo, 1):
                self.log(f"[{i}/{len(todo)}] {_fmt_time(item.get('create_time') or 0)} "
                         f"{(item.get('desc') or '(无描述)')[:30]}")
                if not await self._two_turns(analyzer, item, redo):
                    kept = item.get("t_state") == "busy" or item.get("s_state") == "busy"
                    stopped = "平台排队" if kept else "风控"
                    self.log(f"   ⏸ {stopped}，本轮提前结束")
                    break
                done += 1
                self._save()               # 每条落盘 = 断了能续
                self._refresh_export()
        finally:
            await analyzer.close()
            self._save()
            self._refresh_export()

        remaining = len(self.todo_items(redo))
        self.log(f"本轮补完 {done} 条，剩余 {remaining} 条"
                 + (f"（{stopped}中断）" if stopped else ""))
        return {"done": done, "remaining": remaining, "stopped": stopped,
                "total": total}

    async def retry_loop(self, *, max_cycles: int = 0, **kw) -> None:
        """反复补跑直到没有待办。撞限流按 `busy_streak` 指数退避。

        因为一轮的准备成本是 0（不枚举），这里的重试比 `sync --loop` 便宜得多：
        同样的 10 分钟等待，那边要额外付三十屏枚举，这边只需一次 AI 调用。
        """
        cycles = 0
        while True:
            stats = await self.retry_todo(**kw)
            cycles += 1
            if stats["remaining"] == 0:
                self.log("✅ 待办已全部补完")
                return
            if max_cycles and cycles >= max_cycles:
                self.log(f"已跑 {cycles} 轮，剩余 {stats['remaining']} 条")
                return
            delay = self.next_delay()
            why = f"（连续 {self.busy_streak} 次平台排队）" if self.busy_streak else ""
            self.log(f"⏳ {delay / 60:.1f} 分钟后继续，还剩 {stats['remaining']} 条{why}")
            await asyncio.sleep(delay)

    # ---------------------------------------------------------------- 一轮（多博主）
    async def round(self, sec_uids: Sequence[str], *, export: bool = True,
                    **kw) -> dict:
        uids = [u for u in dict.fromkeys(sec_uids) if u]     # 去重保序
        statuses = {}
        for uid in uids:
            try:
                statuses[uid], _ = await self.sync(uid, **kw)
            except Exception as e:
                self.log(f"❌ […{uid[-8:]}] 异常: {type(e).__name__}: {str(e)[:160]}")
                await self.browser.restart()                 # 脏状态，重建
                statuses[uid] = Health.BLOCKED
        self._aggregate(statuses)
        self._save()
        if export:
            self.export()
        return statuses

    def _aggregate(self, statuses: dict) -> None:
        """多位博主汇总成一个全局状态，决定"要不要告警 / 要不要重新登录"""
        good = [s for s in statuses.values() if s in USABLE]
        bad = [s for s in statuses.values() if s not in USABLE]

        if not bad:
            if self.fails:
                self.log(f"✅ 连续 {self.fails} 轮失败后恢复正常")
            self.fails = 0
            self.status = (Health.EXPIRING if Health.EXPIRING in statuses.values()
                           else Health.ANON if Health.ANON in statuses.values()
                           else Health.OK)
        elif good:
            # 部分失败但还有数据在流动：不算整体故障，避免误触发重登
            self.log(f"⚠️ {len(bad)}/{len(statuses)} 位博主失败，其余正常，不判整体故障")
            self.fails = 0
            self.status = Health.PARTIAL
        else:
            # 全军覆没才是真出问题（大概率登录态失效）
            self.fails += 1
            if self.fails >= self.max_fail:
                self.status = Health.NEED_RELOGIN
                self.log(f"🚨 连续 {self.fails} 轮全部失败 → 需要重新扫码。"
                         f"服务不退出，{max(1, self.interval // 600)} 分钟后继续探测")
            else:
                self.status = (Health.NO_COOKIE if Health.NO_COOKIE in bad
                               else Health.AUTH_INVALID)
                self.log(f"⚠️ 第 {self.fails} 轮全部失败（{self.status.value}），下一轮重试")

    # ---------------------------------------------------------------- 常驻
    def next_delay(self) -> float:
        """正常带抖动，异常指数退避，待重登时低频探测"""
        if self.status is Health.NEED_RELOGIN:
            return max(600, self.interval // 2)
        if self.busy_streak:
            # 平台排队要等几小时才放开，固定 10 分钟探一次纯属浪费
            return min(3600.0, 600.0 * 2 ** min(self.busy_streak - 1, 3))
        base = self.interval
        if self.status is Health.BLOCKED and self.fails:
            base = min(self.interval, 120 * 2 ** (self.fails - 1))
        return base * random.uniform(0.9, 1.1)   # ±10% 抖动，避免固定节奏被识别

    async def loop(self, sec_uids: Sequence[str], *, once: bool = False,
                   max_cycles: int | None = None, recycle_after: int = 12,
                   **kw) -> None:
        uids = [u for u in dict.fromkeys(sec_uids) if u]
        self.log(f"开始监控 {len(uids)} 位博主，间隔 {self.interval / 60:.0f} 分钟")
        try:
            while True:
                if self.cycles and recycle_after and self.cycles % recycle_after == 0:
                    self.log("♻️ 定期重启浏览器")
                    await self.browser.restart()
                await self.round(uids, **kw)
                self.cycles += 1
                if once or (max_cycles and self.cycles >= max_cycles):
                    break
                delay = self.next_delay()
                why = f"（连续 {self.busy_streak} 次平台排队，冷却中）" if self.busy_streak else ""
                self.log(f"⏳ 下一轮 {delay / 60:.1f} 分钟后{why}")
                await asyncio.sleep(delay)
        finally:
            self._save()

    # ---------------------------------------------------------------- 导出
    def export(self, path: str | Path | None = None, quiet: bool = False) -> Path:
        """把状态文件写成 Excel。不联网、不调 AI，随时可重跑。"""
        nickname = next((c.get("nickname") for c in self.state["creators"].values()
                         if c.get("nickname")), "") or "douyin"
        out = Path(path) if path else (self.export_dir or self.video_dir) / f"{nickname}_视频清单.xlsx"
        meta = {
            "nickname": nickname,
            "sec_uids": list(self.state["creators"].keys()),
            "total": len(self.items),
            "fetched_at": _fmt_time(int(time.time())),
            "followers": [c.get("follower") for c in self.state["creators"].values()],
            # sec_uid → 昵称，写表时逐条查，多博主才不会串
            "nicks": {uid: c.get("nickname") or ""
                      for uid, c in self.state["creators"].items()},
        }
        write_xlsx(self.items, out, meta)
        if not quiet:
            self.log(f"📄 Excel 已导出 {out.resolve()}")
        return out

    def _refresh_export(self) -> None:
        """每条做完顺手重写一次 Excel，让人打开表就能看到进度。

        写 1234 行实测 0.2 秒，相对单条 ~100 秒的采集可以忽略。表被 Excel/Numbers
        独占打开时写盘可能失败 —— 连续失败 3 次就自动关掉这个功能，
        进度展示不能反过来把采集搞挂。
        """
        if not self.auto_export or self._export_fails >= 3:
            return
        try:
            self.export(quiet=True)
            self._export_fails = 0
        except Exception as e:
            self._export_fails += 1
            extra = "，已关闭自动更新，采集继续" if self._export_fails >= 3 else ""
            self.log(f"   ⚠️ Excel 更新失败（第 {self._export_fails} 次）"
                     f"{type(e).__name__}: {str(e)[:60]}{extra}")


# -------------------------------------------------------------------- Excel
HEAD_FILL = PatternFill("solid", fgColor="1F4E79")
HEAD_FONT = Font(color="FFFFFF", bold=True, size=11)
WRAP_TOP = Alignment(wrap_text=True, vertical="top")
CENTER_TOP = Alignment(horizontal="center", vertical="top")


def write_xlsx(items: dict, path: str | Path, meta: dict) -> Path:
    """把状态里的条目写成表格。

    原文/总结是长文本，所以开了自动换行并按内容估算行高 —— 否则单元格里只能看到
    第一行，等于白存。第二个 sheet 放元信息和 prompt 原文，方便别人复现。
    """
    from .analyzer import PROMPT_SUMMARY, PROMPT_TRANSCRIPT

    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)

    wb = Workbook()
    ws = wb.active
    ws.title = "视频清单"

    for col, (title, width) in enumerate(COLUMNS, 1):
        c = ws.cell(row=1, column=col, value=title)
        c.fill, c.font = HEAD_FILL, HEAD_FONT
        c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        ws.column_dimensions[get_column_letter(col)].width = width
    ws.row_dimensions[1].height = 30

    text_cols = {11, 13}          # 原文、总结：需要换行 + 撑高行
    # 博主名按条目自带的 sec_uid 查；老数据没有 sec_uid 时退回单博主时的名字
    nicks = meta.get("nicks") or {}
    default_nick = meta.get("nickname") or ""
    # 明确按发布时间倒序：最新的一条在最上面。
    # 不能依赖 items 的插入顺序 —— 全量枚举是倒序进来，增量轮次又是正序，多轮混跑
    # 之后顺序就乱了（实测出现过"最新跑到表格最后一行"）。aweme_id 是雪花 ID，
    # 越大越新，拿它做次级键保证同秒发布的几条也是稳定的。
    ordered = sorted(items.values(),
                     key=lambda e: (e.get("create_time") or 0, e.get("aweme_id") or ""),
                     reverse=True)
    for r, ent in enumerate(ordered, start=2):
        transcript, summary = ent.get("transcript", ""), ent.get("summary", "")
        row = [
            r - 1,
            nicks.get(ent.get("sec_uid") or "", default_nick),
            _fmt_time(ent.get("create_time") or 0),
            ent.get("desc", ""),
            ent.get("page_url", ""),
            round((ent.get("duration_ms") or 0) / 1000) or "",
            ent.get("digg", 0),
            ent.get("comment", 0),
            _hashtags(ent.get("desc", "")),
            ent.get("file", ""),
            _clip(transcript),
            len(transcript),
            _clip(summary),
            len(summary),
            status_text(ent),
            ent.get("aweme_id", ""),
        ]
        for col, value in enumerate(row, 1):
            c = ws.cell(row=r, column=col, value=value)
            c.alignment = WRAP_TOP if col in text_cols else CENTER_TOP

        # 行高按最长那列估算：列宽 72 ≈ 34 个汉字/行，每行 15 磅
        longest = max(len(transcript), len(summary))
        if longest:
            ws.row_dimensions[r].height = min(400, max(30, (longest / 34) * 15))

    ws.freeze_panes = "B2"                        # 冻结表头 + 序号列
    ws.auto_filter.ref = f"A1:{get_column_letter(len(COLUMNS))}{len(items) + 1}"

    info = wb.create_sheet("说明")
    info.column_dimensions["A"].width = 20
    info.column_dimensions["B"].width = 110
    done = sum(1 for e in items.values()
               if e.get("t_state") == "ok" and e.get("s_state") == "ok")
    rows = [
        ("博主", meta.get("nickname") or ""),
        ("sec_uid", "、".join(meta.get("sec_uids") or [])),
        ("粉丝数", "、".join(str(x) for x in (meta.get("followers") or []) if x)),
        ("作品总数", meta.get("total")),
        ("已完成分析", done),
        ("待分析", (meta.get("total") or 0) - done),
        ("导出时间", meta.get("fetched_at")),
        ("", ""),
        ("第一轮 prompt（语音转写）", PROMPT_TRANSCRIPT),
        ("第二轮 prompt（内容总结）", PROMPT_SUMMARY),
    ]
    for r, (k, v) in enumerate(rows, 1):
        info.cell(row=r, column=1, value=k).font = Font(bold=True)
        c = info.cell(row=r, column=2, value=v)
        c.alignment = Alignment(wrap_text=True, vertical="top")
    for r in (9, 10):
        info.row_dimensions[r].height = 130

    wb.save(path)
    return path
