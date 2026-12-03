"""命令行入口：`python -m dy <命令>`。

    login     出二维码，扫码登录（登录态落进 profile，之后不用再扫）
    creators  列出配置了哪些博主、各自存在哪个目录
    check     跑一轮健康检查，只看登录态和数据通不通，不下载
    sync      抓取 + 下载 + 两轮 AI + 导出 Excel
              · 默认增量（只看有没有新视频）
              · --full 全量（把历史全部补齐；allow_full=false 的博主会忽略这个开关）
              · --loop 常驻轮询
    fix       重排段落：一逗一行 → 正常段落（纯本地，不改内容）
    export    只把已有结果重新导出成 Excel（不联网）
    analyze   分析单条视频
    solve     弹出浏览器，人工过验证码
    prune     清掉 profile 里的缓存目录（不碰登录态）
    doctor    体检：找出卡在水位之下、永远补不上的记录（--fix 把水位降回去）

**多博主是一条命令跑全部**：每个博主的数据落在 `creators/<昵称>/` 下各自独立的
state / videos / Excel 里，互不干扰；登录态是账号级，`data/profile` 共用一份。
想只跑某一位就 `--sec-uid`（完整链接、完整 uid、或 uid 末尾 8 位都行）。
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import sys
import time
from pathlib import Path

from .analyzer import (DEFAULT_PROMPT, analyze_once, prune_profile_cache,
                       solve_interactive)
from .browser import USABLE, DouyinBrowser, Health, parse_sec_uid
from .creators import DEFAULT_CREATORS_DIR, Creator, format_table, load_creators
from .pipeline import Pipeline


# ------------------------------------------------------------------ 配置
def load_config(path: str | Path) -> dict:
    p = Path(path)
    if not p.exists():
        return {}
    with contextlib.suppress(Exception):
        return json.loads(p.read_text(encoding="utf-8"))
    return {}


def resolve_creators(args) -> list[Creator]:
    """要跑哪些博主：`--sec-uid` 优先，其次 config.json 的 creators。

    `--sec-uid` 允许给一个**没配过**的 uid（临时抓一次某个博主），这时目录名会退回
    `u_<uid 尾8位>`。跑完觉得要长期跟，把它补进 config.json 即可（顺手改个昵称，
    目录名会跟着变，旧数据手动挪一下就行）。
    """
    root = getattr(args, "creators_dir", DEFAULT_CREATORS_DIR)
    configured, _cfg = load_creators(args.config, root)

    if not args.sec_uid:
        if not configured:
            sys.exit(f"没有要监控的博主：请在 {args.config} 的 creators 里填 sec_uid，"
                     f"或用 --sec-uid 指定")
        return configured

    picked: list[Creator] = []
    seen: set[str] = set()
    for token in args.sec_uid:
        hit = next((c for c in configured if c.matches(token)), None)
        c = hit or Creator(sec_uid=parse_sec_uid(token))
        if c.sec_uid in seen:
            continue
        seen.add(c.sec_uid)
        picked.append(c)
    return picked


def _check_dir_override(args, creators: list[Creator]) -> None:
    """`--store` / `--out-dir` 是单博主时代的开关，多博主下会互相覆盖，直接拦住。"""
    if len(creators) <= 1:
        return
    for flag, val in (("--store", getattr(args, "store", None)),
                      ("--out-dir", getattr(args, "out_dir", None))):
        if val:
            sys.exit(f"{flag} 只能配合单个 --sec-uid 使用：多博主各有各的目录，"
                     f"全局指定会把数据写回同一处。")


def _pipeline_for(args, browser: DouyinBrowser | None, c: Creator) -> Pipeline:
    """给某位博主建一条流水线，路径全部落在它自己的目录里。"""
    cfg = load_config(getattr(args, "config", "config.json"))
    root = getattr(args, "creators_dir", DEFAULT_CREATORS_DIR)
    store = Path(args.store) if getattr(args, "store", None) else c.state_path(root)
    vdir = (Path(args.out_dir) if getattr(args, "out_dir", None)
            else c.video_dir(root))
    return Pipeline(
        browser,
        video_dir=vdir,
        store_path=store,
        # Excel 放在博主目录里（store 的同级），不跟视频混在 videos/ 下
        export_dir=store.parent,
        # export / login 这些离线命令不接浏览器参数，用 getattr 兜底
        profile=getattr(args, "profile", "data/profile"),
        # 风控冷却是账号级的，四位博主共用一份
        captcha_path=c.captcha_path(),
        interval=getattr(args, "interval", 0) or cfg.get("interval_sec", 1200),
        delay=(getattr(args, "delay_min", 8), getattr(args, "delay_max", 15)),
    )


def _pipelines(args, browser, creators: list[Creator]) -> dict[str, Pipeline]:
    return {c.sec_uid: _pipeline_for(args, browser, c) for c in creators}


def _effective_kw(p: Pipeline, c: Creator, kw: dict) -> dict:
    """把 `allow_full=false` 落到参数上，并且**说出来**，别让 /full 静默失效。"""
    k = dict(kw)
    if k.get("full") and not c.allow_full:
        k["full"] = False
        p.log(f"   ℹ️ {c.name or c.slug} 配置为只抓首页（allow_full=false），"
              f"已忽略 --full")
    return k


async def _round_all(browser, pipes: dict[str, Pipeline],
                     creators: list[Creator], kw: dict) -> dict[str, Health]:
    """所有博主各跑一轮。单个博主炸了不影响后面的，只重启浏览器再继续。

    `kw` 里的 `export` 在这一层就消费掉：它管的是"轮末要不要重写 Excel"，
    不是 `sync()` 的参数（`sync` 每处理完一条已经靠 `_refresh_export()` 刷过了）。
    """
    kw = dict(kw)
    do_export = kw.pop("export", True)
    statuses: dict[str, Health] = {}
    for c in creators:
        p = pipes[c.sec_uid]
        try:
            status, _detail = await p.sync(c.sec_uid, **_effective_kw(p, c, kw))
        except Exception as e:
            p.log(f"❌ {c.name or c.slug} 异常: {type(e).__name__}: {str(e)[:160]}")
            with contextlib.suppress(Exception):
                await browser.restart()
            status = Health.BLOCKED
        statuses[c.sec_uid] = status
        p._aggregate({c.sec_uid: status})       # 各自算各自的健康度
        if do_export:
            with contextlib.suppress(Exception):
                p.export(quiet=True)
        # 本轮真有新增就把「原文 + 总结」整理成现成的一段话打出来。
        # 定时任务的 agent 只要原样转述这一段就行 —— 别让它自己去 1200+ 条的
        # state 里挑，那样既慢，又容易漏条、或者把总结配到错的标题上。
        digest = p.render_digest(nickname=c.name or c.slug)
        if digest:
            p.log("\n" + digest)
    return statuses


def _print_statuses(creators: list[Creator], statuses: dict[str, Health],
                    pipes: dict[str, Pipeline]) -> None:
    print("\n" + "-" * 60)
    for c in creators:
        st = statuses.get(c.sec_uid)
        p = pipes[c.sec_uid]
        print(f"{c.name or c.slug:<16} {st.value if st else '-':<10} "
              f"记录 {len(p.items):>5} 条   目录 {p.store_path.parent}/")



# ------------------------------------------------------------------ login
async def cmd_login(args) -> int:
    async with DouyinBrowser(args.profile, headless=not args.headful) as b:
        if await b.is_logged_in():
            print("✓ 当前 profile 已是登录状态，无需扫码")
            return 0

        out = Path(args.qr_out)
        out.parent.mkdir(parents=True, exist_ok=True)
        deadline = time.time() + args.timeout
        last_qr = 0.0
        print(f"二维码最长有效约 2 分钟，会自动续码；最多等 {args.timeout} 秒。")
        while time.time() < deadline:
            if time.time() - last_qr > 95:            # 提前换码，避免扫到过期图
                try:
                    png = await b.login_qr_png(refresh=last_qr > 0)
                except Exception as e:
                    print(f"✗ 取二维码失败：{e}")
                    print("  profile 里可能有残留登录态但会话已失效。"
                          "可以先把 data/profile 改名备份，再用 --headful 手动登录一次。")
                    return 1
                out.write_bytes(png)
                print(f"→ 二维码已写入 {out.resolve()}  （远程服务器可先下载这个文件再扫）")
                last_qr = time.time()
            if await b.is_logged_in():
                await asyncio.sleep(2)                # 留时间让 cookie 落盘
                print("✓ 登录成功，登录态已写入 profile，后续重启不用再扫")
                return 0
            await asyncio.sleep(2)
        print("✗ 等待超时，未完成扫码")
        return 1


# ------------------------------------------------------------------ check / sync
def _prune_profile(profile: str | Path) -> None:
    """开浏览器**之前**把 profile 里可再生的缓存清一遍。

    时机很关键：`data/profile` 是 `browser.py` 直接读写的那份，Chrome 一旦开着
    就不能动里面的目录。放在这里（构造 DouyinBrowser 之前）是唯一安全的位置。
    内部有阈值，小于 300MB 直接跳过，所以每天多次调用也不会白干活。
    """
    prune_profile_cache(profile, log=print)


async def cmd_creators(args) -> int:
    """列出配置了哪些博主、各自目录在哪、状态文件有没有生成过。"""
    creators = resolve_creators(args)
    root = getattr(args, "creators_dir", DEFAULT_CREATORS_DIR)
    print(format_table(creators, root))
    print("\n登录态（共用）：data/profile")
    for c in creators:
        st = c.state_path(root)
        if st.exists():
            n = len(json.loads(st.read_text(encoding="utf-8")).get("items", {}))
            print(f"  {c.name or c.slug:<16} {n:>5} 条记录")
    return 0


async def cmd_check(args) -> int:
    creators = resolve_creators(args)
    _check_dir_override(args, creators)
    _prune_profile(args.profile)
    async with DouyinBrowser(args.profile, headless=not args.headful) as b:
        pipes = _pipelines(args, b, creators)
        statuses = await _round_all(b, pipes, creators,
                                    dict(download=False, analyze=False,
                                         export=False))
        _print_statuses(creators, statuses, pipes)
        return 0 if all(s in USABLE for s in statuses.values()) else 2


async def cmd_sync(args) -> int:
    creators = resolve_creators(args)
    _check_dir_override(args, creators)
    _prune_profile(args.profile)
    async with DouyinBrowser(args.profile, headless=not args.headful) as b:
        pipes = _pipelines(args, b, creators)
        # --xlsx 指定了路径就只导那一次；否则每条做完刷新各自那张表
        for p in pipes.values():
            p.auto_export = args.xlsx is None
        kw = dict(full=args.full, limit=args.limit,
                  download=not args.no_download, analyze=not args.no_analyze,
                  redo=args.redo, export=args.xlsx is None)

        if args.loop:
            await _loop_all(b, pipes, creators, kw, max_cycles=args.cycles)
            return 0

        statuses = await _round_all(b, pipes, creators, kw)
        if args.xlsx:
            for p in pipes.values():
                p.export(args.xlsx)
        _print_statuses(creators, statuses, pipes)
        return 0 if all(s in USABLE for s in statuses.values()) else 2


async def _loop_all(browser, pipes: dict[str, Pipeline], creators: list[Creator],
                    kw: dict, *, max_cycles: int = 0) -> None:
    """常驻轮询：每一轮把所有博主各跑一遍，然后按最差的那个决定睡多久。

    为什么按"最差"：四位里只要有一位在排队/风控，就说明这个账号侧的额度紧了，
    继续高频打只会更糟。取 `max(next_delay())` 等于自动选了最保守的节奏。
    """
    cycles = 0
    any_log = lambda s: [p.log(s) for p in pipes.values()]  # noqa: E731
    any_log(f"开始监控 {len(creators)} 位博主，每轮依次处理；基础间隔 "
            f"{next(iter(pipes.values())).interval / 60:.0f} 分钟")
    try:
        while True:
            statuses = await _round_all(browser, pipes, creators, kw)
            cycles += 1
            _print_statuses(creators, statuses, pipes)
            if max_cycles and cycles >= max_cycles:
                break

            delays = [p.next_delay() for p in pipes.values()]
            delay = max(delays)
            if any(p.status is Health.NEED_RELOGIN for p in pipes.values()):
                any_log("🚨 有博主连续多轮失败，需要重新扫码：`dy login`")
            busy = max((p.busy_streak for p in pipes.values()), default=0)
            why = f"（有博主连续 {busy} 次平台排队，冷却中）" if busy else ""
            any_log(f"⏳ 下一轮 {delay / 60:.1f} 分钟后{why}")
            await asyncio.sleep(delay)
    finally:
        for p in pipes.values():
            p._save()


async def cmd_retry(args) -> int:
    """只补待办分析，不枚举作品列表。撞限流后重试用这个，一轮准备成本为 0。"""
    creators = resolve_creators(args)
    _check_dir_override(args, creators)
    pipes = _pipelines(args, None, creators)      # 只走 AI 接口，不需要列表浏览器
    for p in pipes.values():
        p.auto_export = True
    kw = dict(limit=args.limit, redo=args.redo)

    if not args.loop:
        for c in creators:
            p = pipes[c.sec_uid]
            print(f"\n=== {c.name or c.slug} ===")
            await p.retry_todo(**kw)
        return 0

    cycles = 0
    while True:
        remaining = 0
        for c in creators:
            p = pipes[c.sec_uid]
            print(f"\n=== {c.name or c.slug} ===")
            stats = await p.retry_todo(**kw)
            remaining += stats["remaining"]
            # 复用现有的指数退避：排队越久等越久
            if stats["remaining"] and stats["stopped"]:
                await asyncio.sleep(min(3600.0, 600.0 * 2 ** min(p.busy_streak - 1, 3)))
        cycles += 1
        if remaining == 0:
            print("\n✅ 所有博主的待办都已补完")
            return 0
        if args.cycles and cycles >= args.cycles:
            print(f"\n已跑 {cycles} 轮，仍有 {remaining} 条待办")
            return 0


async def cmd_prune(args) -> int:
    """清掉 profile 里可再生的缓存目录。不联网，不碰登录态。"""
    before, after = prune_profile_cache(args.profile, log=print,
                                        threshold_mb=args.threshold)
    if before < args.threshold:
        print(f"profile {before:.0f}MB，低于 {args.threshold:.0f}MB 阈值，无需清理")
    elif before - after < 1:
        print(f"profile {before:.0f}MB，没找到可清理的缓存目录")
    else:
        print(f"profile {before:.0f}MB → {after:.0f}MB")
    return 0


async def cmd_doctor(args) -> int:
    """体检：找出"卡在水位之下、永远补不上"的记录。

    增量判定只认 `create_time >= 水位`，所以水位一旦高过某条未完成的作品，它就
    永久出局 —— 而日志上只表现为「没有要处理的作品」，看着一切正常。中断、撞风控
    提前收工、`--limit` 截断都会留下这种状态（2026-10-24 就这样吞掉过付鹏 55 条）。

    纯读 state，不联网、不起浏览器。`--fix` 把水位降回最旧的那条未完成记录，
    下一轮 `dy sync` 会自动补齐。
    """
    creators = resolve_creators(args)
    _check_dir_override(args, creators)
    pipes = _pipelines(args, None, creators)

    bad = 0
    for c in creators:
        p = pipes[c.sec_uid]
        who = c.name or c.slug
        if not p.items:
            print(f"· {who}: 还没有数据")
            continue

        mark = p._creator(c.sec_uid).get("newest_ts") or 0
        # 水位之下、还没做完的记录，按"还能不能自动补"分成三类。
        # 混在一起报会变成天天报警的噪音 —— 永久性失败（图文投稿没有视频直链、
        # 重试用尽）不会被 sync 补上，留着提醒也没用，但它确实不是"卡住"。
        stuck, notarget, imageless, gaveup = [], 0, 0, 0
        for v in p.items.values():
            if (v.get("create_time") or 0) >= mark:
                continue                      # 水位之上，下一轮本来就会处理
            if v.get("file") and (v.get("transcript") or "").strip():
                continue                      # 视频和原文都在，算做完了
            # AI 明确说拿不到这条视频，再跑一遍还是同样的结果，不算异常
            if "notarget" in (v.get("t_state"), v.get("s_state")):
                notarget += 1
                continue
            # 时长 0 = 图文投稿，本来就没有视频直链，下载必然失败（见 DESIGN §11.2）
            if not v.get("file") and not (v.get("duration_ms") or 0):
                imageless += 1
                continue
            # 重试用尽 = 已经放弃了，sync 不会再碰它
            if (v.get("tries") or 0) >= p.max_tries:
                gaveup += 1
                continue
            stuck.append(v)

        bits = []
        if notarget:
            bits.append(f"{notarget} 条 AI 未定位")
        if imageless:
            bits.append(f"{imageless} 条图文无视频直链")
        if gaveup:
            bits.append(f"{gaveup} 条重试用尽")
        note = f"；另有 {'、'.join(bits)}，都属已知正常" if bits else ""

        if not stuck:
            print(f"✓ {who}: {len(p.items)} 条，没有卡住的记录{note}")
            continue

        bad += 1
        floor = min(v.get("create_time") or 0 for v in stuck)
        when = time.strftime("%Y-%m-%d %H:%M", time.localtime(floor))
        print(f"⚠️ {who}: {len(p.items)} 条，**{len(stuck)} 条卡在水位之下**"
              f"（最旧一条 {when}）{note}")
        if args.fix:
            p._creator(c.sec_uid)["newest_ts"] = floor
            p._save()
            print(f"   ↳ 水位已下调到 {when}，下一轮 `dy sync` 会补这 {len(stuck)} 条")

    if bad and not args.fix:
        print(f"\n共 {bad} 位博主有卡住的记录，加 --fix 把水位降回去再跑 sync")
        return 1
    return 0


async def cmd_export(args) -> int:
    creators = resolve_creators(args)
    _check_dir_override(args, creators)
    pipes = _pipelines(args, None, creators)      # 导出不需要浏览器
    for c in creators:
        p = pipes[c.sec_uid]
        if not p.items:
            print(f"{c.name or c.slug}: 还没有数据，跳过")
            continue
        out = p.export(args.xlsx)
        print(f"{c.name or c.slug}: {len(p.items)} 条 → {out}")
    return 0


async def cmd_fix(args) -> int:
    """只重排段落，内容一字不改。纯本地，不联网。"""
    creators = resolve_creators(args)
    _check_dir_override(args, creators)
    pipes = _pipelines(args, None, creators)
    for c in creators:
        p = pipes[c.sec_uid]
        if not p.items:
            continue
        n, changed = p.fix(limit=args.limit)
        print(f"{c.name or c.slug}: 重排 {n} 条，其中 {changed} 条有变化")
        if not args.no_export:
            out = p.export(args.xlsx)
            print(f"   → {out}")
    return 0


# ------------------------------------------------------------------ analyze / solve
async def cmd_analyze(args) -> int:
    prompt = args.prompt or DEFAULT_PROMPT
    out = await analyze_once(args.aweme_id, prompt, args.profile)
    print(f"ok={out.ok} http={out.http_status} 耗时={out.elapsed}s "
          f"流={out.raw_bytes / 1048576:.2f}MB "
          f"blocked={out.blocked} 定位到视频={out.targeted}")
    if out.real_query:
        print(f"AI 定位到的查询: {out.real_query}")
    print("-" * 60)
    print(out.text or out.error)
    return 0 if out.ok else 1


async def cmd_solve(args) -> int:
    ok = await asyncio.to_thread(solve_interactive, args.profile)
    print("结果:", "已解除，后续自动恢复" if ok else "未完成")
    return 0 if ok else 1


# ------------------------------------------------------------------ 入口
def build_parser() -> argparse.ArgumentParser:
    # 通用参数放在子命令之后，如 `python -m dy sync --profile ...`
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--profile", default="data/profile", help="浏览器 profile 目录")
    common.add_argument("--config", default="config.json", help="配置文件")
    common.add_argument("--headful", action="store_true", help="显示浏览器窗口")
    common.add_argument("--creators-dir", default=DEFAULT_CREATORS_DIR,
                        help="博主数据根目录，每个博主一个子目录（默认 creators/）")

    # 单博主时代遗留的覆盖开关：默认 None，表示"按博主目录自动推导"。
    # 显式指定时只允许配合单个 --sec-uid，否则多博主的路径会互相覆盖。
    store = argparse.ArgumentParser(add_help=False)
    store.add_argument("--out-dir", default=None,
                       help="（单博主）视频输出目录，默认 creators/<博主>/videos/")
    store.add_argument("--store", default=None,
                       help="（单博主）状态文件，默认 creators/<博主>/state.json")
    store.add_argument("--sec-uid", action="append",
                       help="只跑指定博主：主页链接 / 完整 uid / uid 末尾 8 位")

    p = argparse.ArgumentParser(
        prog="dy", description="抖音博主投稿抓取 + 站内 AI 转写与总结")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("login", parents=[common], help="扫码登录")
    s.add_argument("--qr-out", default="data/qr.png", help="二维码图片输出路径")
    s.add_argument("--timeout", type=int, default=300, help="最长等待秒数")
    s.set_defaults(func=cmd_login)

    s = sub.add_parser("creators", parents=[common, store],
                       help="列出配置了哪些博主、各自目录在哪")
    s.set_defaults(func=cmd_creators)

    s = sub.add_parser("check", parents=[common, store],
                       help="跑一轮健康检查，不下载不分析")
    s.add_argument("--interval", type=int, default=0)
    s.add_argument("--delay-min", type=float, default=8)
    s.add_argument("--delay-max", type=float, default=15)
    s.set_defaults(func=cmd_check)

    s = sub.add_parser("sync", parents=[common, store],
                       help="抓取 + 下载 + 两轮 AI + 导出 Excel")
    s.add_argument("--full", action="store_true", help="全量：滚到底把所有历史作品都处理")
    s.add_argument("--loop", action="store_true", help="常驻轮询（增量）")
    s.add_argument("--cycles", type=int, default=0, help="配合 --loop，跑 N 轮后退出")
    s.add_argument("--interval", type=int, default=0, help="轮询间隔秒（默认取配置）")
    s.add_argument("--limit", type=int, default=0, help="只处理前 N 条，0=全部")
    s.add_argument("--no-download", action="store_true", help="不下载视频")
    s.add_argument("--no-analyze", action="store_true", help="不做 AI 分析")
    s.add_argument("--redo", action="store_true", help="忽略已完成记录，全部重跑")
    s.add_argument("--xlsx", default=None, help="Excel 输出路径")
    s.add_argument("--delay-min", type=float, default=8, help="两次 AI 调用最短间隔秒")
    s.add_argument("--delay-max", type=float, default=15, help="两次 AI 调用最长间隔秒")
    s.set_defaults(func=cmd_sync)

    s = sub.add_parser("retry", parents=[common, store],
                       help="只补做待办分析，不枚举列表（撞限流后重试用这个）")
    s.add_argument("--limit", type=int, default=0, help="只补 N 条，0=全部")
    s.add_argument("--loop", action="store_true", help="反复补，直到没有待办")
    s.add_argument("--cycles", type=int, default=0, help="配合 --loop，最多跑 N 轮")
    s.add_argument("--interval", type=int, default=0, help="轮询间隔秒（默认取配置）")
    s.add_argument("--delay-min", type=float, default=20, help="两次 AI 调用最短间隔秒")
    s.add_argument("--delay-max", type=float, default=35, help="两次 AI 调用最长间隔秒")
    s.add_argument("--redo", action="store_true", help="忽略已完成记录，全部重做")
    s.set_defaults(func=cmd_retry)

    s = sub.add_parser("prune", parents=[common],
                       help="清掉 profile 里的缓存目录（不碰登录态，不联网）")
    s.add_argument("--threshold", type=float, default=300.0,
                   help="超过多少 MB 才动手，默认 300")
    s.set_defaults(func=cmd_prune)

    s = sub.add_parser("doctor", parents=[common, store],
                       help="体检：找出卡在水位之下、永远补不上的记录")
    s.add_argument("--fix", action="store_true",
                   help="把水位下调到最旧的那条未完成记录，让下一轮 sync 补上")
    s.set_defaults(func=cmd_doctor)

    s = sub.add_parser("fix", parents=[common, store],
                       help="重排段落：一逗一行 → 正常段落（不联网、不改内容）")
    s.add_argument("--limit", type=int, default=0, help="只处理前 N 条，0=全部")
    s.add_argument("--no-export", action="store_true", help="不重新导出 Excel")
    s.add_argument("--xlsx", default=None, help="Excel 输出路径")
    s.set_defaults(func=cmd_fix)

    s = sub.add_parser("export", parents=[common, store],
                       help="只把已有结果重新导出成 Excel（不联网）")
    s.add_argument("--xlsx", default=None, help="Excel 输出路径")
    s.set_defaults(func=cmd_export)

    s = sub.add_parser("analyze", parents=[common], help="分析单条视频")
    s.add_argument("aweme_id")
    s.add_argument("prompt", nargs="?", default=None)
    s.set_defaults(func=cmd_analyze)

    s = sub.add_parser("solve", parents=[common], help="人工过验证码")
    s.set_defaults(func=cmd_solve)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return asyncio.run(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
