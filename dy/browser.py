"""浏览器会话层：扫码登录、登录态判定、抓取博主主页作品。

三个关键设计决定
================

1. **不逆向 a_bogus 签名。**
   抖音的投稿列表接口带签名，签不出来就返回 200 + 空 body。
   这里让页面自己的 JS 去发请求，我们在网络层截响应 —— 签名问题自然消失，
   而且平台改签名算法也不用跟着改。

2. **登录态不自己管。**
   cookie 由 Chromium 写进 `profile/Default/Cookies`，程序既不导出也不注入。
   重启只要 profile 目录还在，就不用重新扫码。
   （唯一坑：Chrome 不把会话级 cookie（expires=-1）落盘。真实扫码下发的
   sessionid 自带约两个月过期时间，碰不到这个坑；但从 `ctx.cookies()` 导出
   再注入的做法会碰到。）

3. **登录态是否有效，只认一个信号：投稿接口有没有返回非空 body。**
   不能靠"cookie 里有没有 sessionid"判断 —— `sid_guard` 的值里内嵌了
   sessionid，只删 sessionid 服务端会原样重新下发，看着有其实早断了。
"""

from __future__ import annotations

import asyncio
import contextlib
import datetime
import json
import random
import re
import shutil
import sqlite3
import tempfile
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path

from playwright.async_api import async_playwright

BASE = "https://www.douyin.com"
AI_PAGE = f"{BASE}/aisearch"

UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

POST_API = "/aweme/v1/web/aweme/post/"
PROFILE_API = "/aweme/v1/web/user/profile/other/"

# 会话锚点：sid_guard 的值里内嵌 sessionid，是真正的锚点，不能只认 sessionid
SESSION_COOKIES = ("sessionid", "sessionid_ss", "sid_tt", "sid_guard", "uid_tt")
# 设备指纹：决定接口会不会给数据；没有它连匿名读取都做不到
DEVICE_COOKIES = ("ttwid", "UIFID", "s_v_web_id")

_SEC_UID_RE = re.compile(r"(MS4wLjABAAAA[\w\-]+)")


def parse_sec_uid(raw: str) -> str:
    """从主页链接或裸 sec_uid 里取出 sec_uid"""
    raw = (raw or "").strip()
    m = _SEC_UID_RE.search(raw)
    return m.group(1) if m else raw


@dataclass(slots=True)
class Post:
    """一条投稿。只保留监控要用的字段，接口原始结构太大。"""

    aweme_id: str
    desc: str
    create_time: int
    digg: int = 0
    comment: int = 0
    duration_ms: int = 0
    video_urls: list[str] = field(default_factory=list)
    # 这条作品属于哪个博主。接口返回的 aweme 里没有这个字段，得由调用方带上 ——
    # 没有它，多博主的数据落进同一个 items 后就分不清出处了。
    sec_uid: str = ""

    @property
    def page_url(self) -> str:
        return f"{BASE}/video/{self.aweme_id}"

    @classmethod
    def from_aweme(cls, a: dict, sec_uid: str = "") -> "Post":
        v = a.get("video") or {}
        st = a.get("statistics") or {}
        play = v.get("play_addr") or {}
        return cls(
            aweme_id=str(a.get("aweme_id") or ""),
            desc=(a.get("desc") or "").strip(),
            create_time=int(a.get("create_time") or 0),
            digg=int(st.get("digg_count") or 0),
            comment=int(st.get("comment_count") or 0),
            duration_ms=int(v.get("duration") or 0),
            video_urls=list(play.get("url_list") or [])[:3],
            sec_uid=sec_uid,
        )

    def to_dict(self) -> dict:
        d = {k: getattr(self, k) for k in self.__slots__}
        d["page_url"] = self.page_url      # property，不会自动出现在 slots 里
        return d


@dataclass(slots=True)
class Snapshot:
    """一次抓取的结果 + 诊断信息。

    诊断字段是能不能发现"登录态失效"的关键，缺了就只能静默漏更新。
    """

    sec_uid: str
    posts: list[Post] = field(default_factory=list)
    nickname: str | None = None
    follower: int | None = None
    api_calls: int = 0      # 观察到投稿接口被调用了几次
    api_bodies: int = 0     # 其中拿到非空 body 的次数
    api_empty: int = 0      # 拿到空 body 的次数（= 服务端拒绝）
    api_status: int | None = None  # 业务状态码，0 才是成功
    api_has_more: int | None = None  # 最后一页的 has_more，0 表示确实到底了
    scrolls_done: int = 0          # 全量模式下实际滚了几屏（诊断用）


class DouyinBrowser:
    """一个进程只开一个 persistent context，所有操作串行。

    Playwright 的 context 不是线程安全的，也不是并发安全的：
    同一个 context 上同时开多个 page 会导致 cookie 竞争和风控。
    所以这里用一把 asyncio.Lock 把一切串起来。
    """

    def __init__(self, profile_dir: str | Path = "data/profile",
                 headless: bool = True, channel: str | None = "chrome"):
        self.profile_dir = Path(profile_dir).expanduser()
        self.headless = headless
        self.channel = channel
        self._pw = None
        self._ctx = None
        self._lock = asyncio.Lock()
        self._qr_page = None

    # ---------------------------------------------------------------- 生命周期
    async def start(self) -> None:
        if self._ctx is not None:
            return
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        self._pw = await async_playwright().start()

        kwargs = dict(
            headless=self.headless,
            viewport={"width": 1440, "height": 900},
            locale="zh-CN",
            timezone_id="Asia/Shanghai",
            user_agent=UA,
            args=[
                "--disable-blink-features=AutomationControlled",  # 去掉 navigator.webdriver
                "--disable-dev-shm-usage",
                "--no-first-run",
                "--no-default-browser-check",
                # 这个进程是**唯一**直接读写 data/profile 的，磁盘缓存全记在这。
                # 不设上限时实测一个月长到 1.2G：既吃磁盘，又让每次启动变慢
                # （Chrome 开机要扫 cache 索引）。抓列表只看接口 JSON，缓存本来也没价值。
                # 50MB 足够应付单轮的静态资源，登录态不受影响。
                "--disk-cache-size=52428800",
                "--media-cache-size=52428800",
            ],
        )
        try:
            # 用本机 Chrome 更接近真实用户；服务器上没装则回落到自带 chromium
            self._ctx = await self._pw.chromium.launch_persistent_context(
                str(self.profile_dir), channel=self.channel or None, **kwargs)
        except Exception:
            self._ctx = await self._pw.chromium.launch_persistent_context(
                str(self.profile_dir), **kwargs)
        self._ctx.set_default_timeout(45_000)

    async def close(self) -> None:
        await self.close_qr_page()
        if self._ctx is not None:
            with contextlib.suppress(Exception):
                await self._ctx.close()
            self._ctx = None
        if self._pw is not None:
            with contextlib.suppress(Exception):
                await self._pw.stop()
            self._pw = None

    async def restart(self) -> None:
        await self.close()
        await self.start()

    async def __aenter__(self) -> "DouyinBrowser":
        await self.start()
        return self

    async def __aexit__(self, *exc) -> None:
        await self.close()

    # ---------------------------------------------------------------- 登录态
    async def cookie_names(self) -> set[str]:
        if self._ctx is None:
            return set()
        return {c.get("name") for c in await self._ctx.cookies()}

    async def is_logged_in(self) -> bool:
        # passport_csrf_token 匿名访客也有，不能用来判断
        return bool(await self.cookie_names() & set(SESSION_COOKIES))

    # ---------------------------------------------------------------- 二维码
    async def login_qr_png(self, refresh: bool = False) -> bytes:
        """把登录弹窗里那张二维码截图成 PNG 返回。

        不逆向生成二维码：页面里本来就是一张 data URI 的 <img>，
        截它永远有效，也不怕平台改二维码生成规则。
        """
        await self.start()
        async with self._lock:
            page = self._qr_page
            if page is None or page.is_closed():
                page = await self._ctx.new_page()
                self._qr_page = page

            if refresh or not page.url.startswith(BASE):
                await page.goto(BASE, wait_until="domcontentloaded")
            else:
                await page.reload(wait_until="domcontentloaded")
            await page.wait_for_timeout(4000)

            el = await self._find_qr_element(page)
            if el is None:
                # 弹窗没自动出现，主动点登录按钮（force 绕过遮罩拦截）
                for sel in ('[data-e2e="login-button"]', "text=登录",
                            'button:has-text("登录")'):
                    with contextlib.suppress(Exception):
                        loc = page.locator(sel).first
                        if await loc.count():
                            await loc.click(force=True, timeout=3000)
                            break
                await page.wait_for_timeout(3500)
                el = await self._find_qr_element(page)

            if el is None:
                raise RuntimeError(
                    "未能定位到二维码元素：页面结构可能已变更，或当前 profile 已登录")
            return await el.screenshot(type="png")

    async def _find_qr_element(self, page):
        """二维码 = data URI 的方形 <img>，边长 150~240"""
        imgs = page.locator('img[src^="data:image/png"]')
        for i in range(await imgs.count()):
            el = imgs.nth(i)
            with contextlib.suppress(Exception):
                bb = await el.bounding_box()
                if bb and 150 <= bb["width"] <= 240 and abs(bb["width"] - bb["height"]) <= 12:
                    return el
        return None

    async def close_qr_page(self) -> None:
        if self._qr_page is not None and not self._qr_page.is_closed():
            with contextlib.suppress(Exception):
                await self._qr_page.close()
        self._qr_page = None

    # ---------------------------------------------------------------- 抓作品
    async def fetch_posts(self, sec_uid: str, scrolls: int = 0,
                          timeout: float = 30.0,
                          scroll_until_done: bool = False,
                          max_scrolls: int = 200,
                          on_progress=None) -> Snapshot:
        """打开博主主页，截接口响应，返回按时间倒序的投稿列表。

        两种模式：
        - 默认只等第一屏（监控用）：条数少但快，且不必翻页。
        - scroll_until_done=True 一直往下滚到没有新增（全量导出用）：
          连续 4 次滚动都没带来新作品才认为到底了。

        注意：滚轮事件是发给「鼠标位置下那个元素」的。Playwright 的鼠标默认停在
        (0,0)，在那里滚页面不动 —— 所以必须先 mouse.move 到列表区域中间。
        这个坑很隐蔽：不报错，只是永远停在第一屏。
        """
        await self.start()
        sec_uid = parse_sec_uid(sec_uid)
        snap = Snapshot(sec_uid=sec_uid)
        seen: dict[str, Post] = {}

        async def on_response(resp):
            try:
                if PROFILE_API in resp.url:
                    data = await resp.json()
                    user = data.get("user") or {}
                    snap.nickname = user.get("nickname") or snap.nickname
                    snap.follower = user.get("follower_count") or snap.follower
                elif POST_API in resp.url:
                    snap.api_calls += 1
                    body = await resp.body()
                    if not body:
                        snap.api_empty += 1          # 服务端拒绝给数据
                        return
                    snap.api_bodies += 1
                    data = json.loads(body)
                    snap.api_status = data.get("status_code")
                    snap.api_has_more = data.get("has_more")
                    for a in data.get("aweme_list") or []:
                        p = Post.from_aweme(a, sec_uid)
                        if p.aweme_id:
                            seen[p.aweme_id] = p
            except Exception:
                pass                                 # 单条响应解析失败不影响整体

        async with self._lock:
            page = await self._ctx.new_page()
            page.on("response", lambda r: asyncio.ensure_future(on_response(r)))
            try:
                with contextlib.suppress(Exception):
                    async with page.expect_response(
                            lambda r: POST_API in r.url, timeout=timeout * 1000):
                        await page.goto(f"{BASE}/user/{sec_uid}",
                                        wait_until="domcontentloaded")
                await page.wait_for_timeout(3000)     # 等剩余响应落地

                if scroll_until_done:
                    await page.mouse.move(720, 600)   # 关键：让滚轮落在列表上
                    idle = 0
                    i = -1
                    for i in range(max_scrolls):
                        before = len(seen)
                        await page.mouse.wheel(0, 5000)
                        await page.wait_for_timeout(random.uniform(1400, 2600))
                        if len(seen) == before:
                            idle += 1
                            if idle >= 4:             # 连续 4 次没新增 = 到底
                                break
                        else:
                            idle = 0
                            if on_progress:
                                on_progress(len(seen))
                    snap.scrolls_done = i + 1
                else:
                    for _ in range(scrolls):
                        await page.mouse.wheel(0, 3200)
                        await page.wait_for_timeout(2000)
            finally:
                await page.close()

        # aweme_list 不按时间排序（有置顶逻辑），必须自己排
        snap.posts = sorted(seen.values(), key=lambda p: p.create_time, reverse=True)
        return snap


# -------------------------------------------------------------------- cookie 体检
def cookie_health(profile_dir: str | Path) -> dict:
    """读 profile 里的 Cookies SQLite，做静态体检。

    这只是**辅助信号**：能提前预警"7 天后过期"、能在接口空 body 时区分
    「压根没登录」和「登录了但被拒」。**不能单独用来判定登录态是否有效。**

    返回 {exists, has_session, has_device, days_left, total_cookies}
    """
    base = Path(profile_dir).expanduser() / "Default" / "Cookies"
    empty = {"exists": False, "has_session": False, "has_device": False,
             "days_left": None, "total_cookies": 0}
    if not base.exists():
        return empty

    # 浏览器可能正在写，必须连同 -journal/-wal/-shm 一起拷，否则读到半截数据
    tmpdir = Path(tempfile.mkdtemp(prefix="dyck_"))
    tmp = tmpdir / "Cookies"
    try:
        shutil.copy(base, tmp)
        for suf in ("-journal", "-wal", "-shm"):
            src = Path(str(base) + suf)
            if src.exists():
                shutil.copy(src, Path(str(tmp) + suf))
        con = sqlite3.connect(str(tmp))
        try:
            rows = con.execute(
                "SELECT name, is_persistent, expires_utc FROM cookies "
                "WHERE host_key LIKE '%douyin%'").fetchall()
        finally:
            con.close()
    except Exception as e:
        return {**empty, "exists": True, "error": str(e)[:120]}
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    names = {r[0] for r in rows}
    has_session = bool(names & set(SESSION_COOKIES))
    has_device = bool(names & set(DEVICE_COOKIES))

    # expires_utc 是自 1601-01-01 起的微秒数
    now = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
    epoch = datetime.datetime(1601, 1, 1)
    days_left = None
    for name, persistent, exp in rows:
        if name in SESSION_COOKIES and persistent and exp:
            d = ((epoch + datetime.timedelta(microseconds=exp)) - now).total_seconds() / 86400
            days_left = d if days_left is None else min(days_left, d)

    return {
        "exists": True,
        "has_session": has_session,
        "has_device": has_device,
        "days_left": round(days_left, 1) if days_left is not None else None,
        "total_cookies": len(rows),
    }


# -------------------------------------------------------------------- 抓取结果判定
class Health(str, Enum):
    """一次抓取的健康状态"""

    OK = "ok"                      # 一切正常
    EXPIRING = "expiring"          # 登录态 7 天内过期，仍可用
    ANON = "anon"                  # 有数据但没会话 cookie（匿名读取）
    NO_COOKIE = "no_cookie"        # 没会话 cookie，且接口不给数据
    AUTH_INVALID = "auth_invalid"  # 有 cookie 但服务端不认（被踢/风控/过期）
    BLOCKED = "blocked"            # 页面或接口没正常返回
    ZERO_POSTS = "zero_posts"      # 拿到合法 JSON 但 0 条
    PARTIAL = "partial"            # 多位博主里部分失败（聚合状态）
    NEED_RELOGIN = "need_relogin"  # 需要人工重新扫码


USABLE = {Health.OK, Health.EXPIRING, Health.ANON}   # 数据在流动，可以正常处理
FATAL = {Health.NO_COOKIE, Health.AUTH_INVALID}      # 数据断了，需要升级告警


def classify(snap: Snapshot, ck: dict, prev_count: int | None = None) -> tuple[Health, str]:
    """把抓取结果 + cookie 体检归类成一个健康状态。

    判定顺序有讲究：**先看"有没有数据流出来"，再看"cookie 长什么样"。**
    反过来会误判 —— 有 sessionid 但值无效时，接口照样返回空 body。
    """
    if snap.api_calls == 0:
        return Health.BLOCKED, "本次没观察到投稿接口被调用（页面被风控或未渲染）"

    if snap.api_bodies == 0:
        # 接口被调用了，但一个非空 body 都没有 → 服务端拒绝给数据
        detail = f"投稿接口返回空 body（调用 {snap.api_calls} 次，空 {snap.api_empty} 次）"
        if ck.get("has_session"):
            return Health.AUTH_INVALID, detail + " → 登录态已失效"
        if not ck.get("has_device"):
            return Health.NO_COOKIE, detail + "，且连设备指纹 ttwid 都没有 → 需要扫码"
        return Health.AUTH_INVALID, detail + " → 有设备指纹但服务端拒绝，被风控或登录态失效"

    if not snap.posts:
        # 拿到非空 body 但解析不出作品：先看业务状态码。
        # status_code=0 才是成功，非 0 是服务端在报错（风控/限流/参数）。
        if snap.api_status not in (0, None):
            return Health.BLOCKED, (f"接口 status_code={snap.api_status} 且没有作品列表"
                                    "（疑似风控或限流）")
        return Health.ZERO_POSTS, "接口返回合法 JSON 但作品列表为空"

    n = len(snap.posts)
    if prev_count and n < prev_count * 0.6:
        return Health.OK, f"正常，{n} 条（上轮 {prev_count} 条，骤降可能是只返回了首页）"
    if ck.get("days_left") is not None and ck["days_left"] < 7:
        return Health.EXPIRING, f"正常，{n} 条；但登录态 {ck['days_left']} 天后过期"
    if not ck.get("has_session"):
        return Health.ANON, f"正常，{n} 条；但没有登录 cookie，正在匿名读取"
    return Health.OK, f"正常，{n} 条"
