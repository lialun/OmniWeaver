"""多博主：一个人一个目录，路径全部由这里算出来。

为什么要有这个模块
==================
早期是单博主，路径写死在 `data/state.json` 和 `output/` 上。加到四位博主之后，
两件事会立刻出事：

1. **数据混在一起**：所有人的作品进同一个 `items`，视频平铺在同一个目录，
   Excel 只有一张 —— 想单独看某个人的清单就得自己筛。
2. **`newest_ts` 水位串台**：水位是"这个博主见过的最新一条"，存在
   `state["creators"][sec_uid]` 里。共用一份 state 虽然不会串（键是 sec_uid），
   但 `export()` 只取"第一个有昵称的 creator"当文件名，多博主时会互相覆盖。

所以布局改成：

    creators/<博主目录>/
        state.json            这个博主的全部进度与结果
        videos/*.mp4          这个博主的视频
        <昵称>_视频清单.xlsx   这个博主的清单

    data/profile/             浏览器登录态（账号级，四位共用，不用各扫一次码）
    data/captcha_state.json   风控冷却（也是账号级）

**登录态必须共用**：一个抖音账号就是一份 cookie，拆开就得扫码四次。
而"数据不要混"说的是业务数据，不是登录态。
"""

from __future__ import annotations

import contextlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from .browser import parse_sec_uid

DEFAULT_CREATORS_DIR = "creators"


def safe_dirname(name: str, fallback: str = "creator") -> str:
    """把昵称变成能当目录名的字符串。

    中文直接用（macOS/Linux 都没问题，而且比 `u_xxx` 好认得多），但要挡掉几类会
    真的出事的东西：
    - `/` 和 `\\`：会被当成路径分隔符，直接写出目录树之外；
    - 控制字符和 `:`：Windows 上是保留字符，跨平台拷数据会炸；
    - 首尾空格和点：macOS/Windows 会静默裁掉，导致"写进去的和读出来的不是一个目录"。
    """
    s = (name or "").strip()
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "", s)
    s = s.strip(" .")
    if not s:
        s = fallback
    return s[:60]


@dataclass(slots=True)
class Creator:
    """一位被监控的博主。"""

    sec_uid: str
    name: str = ""                      # 展示用昵称，也是默认目录名
    dir_name: str = ""                  # 想强制指定目录名时填，留空就用 name
    allow_full: bool = True             # 是否允许 --full 补历史
    urls: list[str] = field(default_factory=list)

    @classmethod
    def from_dict(cls, d: dict | str) -> "Creator":
        # 允许 config 里直接写 sec_uid 字符串，省事
        if isinstance(d, str):
            return cls(sec_uid=parse_sec_uid(d))
        raw = d.get("sec_uid") or d.get("url") or ""
        return cls(
            sec_uid=parse_sec_uid(str(raw)),
            name=(d.get("name") or "").strip(),
            dir_name=(d.get("dir") or "").strip(),
            allow_full=bool(d.get("allow_full", True)),
        )

    @property
    def slug(self) -> str:
        """目录名。优先 `dir`，其次昵称，最后退回 sec_uid 尾段。"""
        base = self.dir_name or self.name
        return safe_dirname(base, fallback=f"u_{self.sec_uid[-8:]}")

    def folder(self, root: str | Path = DEFAULT_CREATORS_DIR) -> Path:
        return Path(root) / self.slug

    def state_path(self, root: str | Path = DEFAULT_CREATORS_DIR) -> Path:
        return self.folder(root) / "state.json"

    def video_dir(self, root: str | Path = DEFAULT_CREATORS_DIR) -> Path:
        return self.folder(root) / "videos"

    def captcha_path(self) -> Path:
        """风控冷却是**账号级**的，不分博主 —— 触发风控的是这个账号，不是某条视频。"""
        return Path("data") / "captcha_state.json"

    # ------------------------------------------------------------ 匹配
    def matches(self, token: str) -> bool:
        """`--sec-uid` 传进来的东西是不是这位博主。

        支持三种写法：完整主页链接、完整 sec_uid、sec_uid 的**尾部若干位**。
        尾部匹配是为了手敲方便 —— 4 个 76 位字符串肉眼分不出来，但尾 8 位是唯一的。
        """
        t = (token or "").strip()
        if not t:
            return False
        if t == self.sec_uid:
            return True
        # 链接里也带 sec_uid，先抽一次再比
        if parse_sec_uid(t) == self.sec_uid:
            return True
        # 尾段（或中间任意一段）：`ecaY-1jSay` 这种
        return len(t) >= 6 and self.sec_uid.endswith(t)


def load_creators(config_path: str | Path = "config.json",
                  creators_dir: str = DEFAULT_CREATORS_DIR
                  ) -> tuple[list[Creator], dict]:
    """读 config.json，返回 (博主列表, 其余配置)。

    兼容两种写法：
        "creators": ["MS4w...", "MS4w..."]              # 只有 uid，目录名退回 u_xxx
        "creators": [{"name": "...", "sec_uid": "..."}] # 推荐，目录名就是昵称
    """
    p = Path(config_path)
    cfg: dict = {}
    if p.exists():
        with contextlib.suppress(Exception):
            cfg = json.loads(p.read_text(encoding="utf-8")) or {}

    raw = cfg.get("creators") or []
    out: list[Creator] = []
    seen: set[str] = set()
    for item in raw:
        c = Creator.from_dict(item)
        if not c.sec_uid or c.sec_uid in seen:
            continue
        seen.add(c.sec_uid)
        out.append(c)
    return out, cfg


def format_table(creators: list[Creator], root: str | Path = DEFAULT_CREATORS_DIR) -> str:
    """`dy creators` 用：把"谁 → 存在哪个目录"打出来，省得靠猜。"""
    if not creators:
        return "（没有配置任何博主）"
    lines = []
    for i, c in enumerate(creators, 1):
        folder = c.folder(root)
        exists = "✓" if (folder / "state.json").exists() else "·"
        lines.append(
            f"{exists} {i}. {c.name or '(未命名)':<16} {folder}/"
            f"   全量补齐={'允许' if c.allow_full else '禁止（只抓首页）'}")
    return "\n".join(lines)
