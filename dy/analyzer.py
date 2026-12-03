"""站内 AI 分析：用「AI抖音」给单条视频生成总结或回答提问（零成本）。

它是怎么工作的
==============
AI抖音不是主站的一部分，而是一个独立 iframe：

    https://www.douyin.com/aisearch
      └─ iframe: https://so-landing.douyin.com/search_ai_mobile/pc?...

对话接口是标准 SSE 流、GET 请求、**没有 a_bogus / msToken 之类的签名参数**：

    GET https://so-landing.douyin.com/douyin/select/v1/ai/stream/
        ?ai_page_type=ai_chat
        &ai_search_enter_from_group_id=<aweme_id>   ← 决定"针对哪个视频"
        &keyword=<你的问题>
        ...

决定成败的就是 `ai_search_enter_from_group_id`：
- 带上 aweme_id → AI 定位该视频并生成总结
- 不带（从首页直接问）→ 退化成普通搜索，返回一堆不相关视频

为什么在 iframe 里发请求
----------------------
同域 fetch 自动带上 profile 里的登录 cookie 和正确 referer，
不用自己导出 cookie、也不用逆签名。这是最省事也最稳的方式。

三个必须知道的限制
------------------
1. 这是非公开接口，平台随时可能改，没有稳定性承诺；
2. 有频率限制和风控（实测短时间多次访问会弹验证码）；
3. 输出是 markdown 文本（含 <mark> 高亮），不是结构化 JSON。

还有一个**实测发现的索引延迟**：刚发布几小时的视频，AI 还搜不到，会把
`ai_search_enter_from_group_id` 忽略掉、退化成"按博主+话题搜"，回答的是博主
层面的概述而不是这条视频的内容。同一条视频过一天再问就正常了
（实测：6 小时前发布的 ✗，25 小时前的 ✓，10 天前的 ✓）。
`Analysis.targeted` 就是用来识别这种情况的。

所以定位是「主路线，但保留自建 ASR 作为兜底」。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import shutil
import time
from dataclasses import dataclass
from pathlib import Path

from playwright.async_api import async_playwright

from .browser import AI_PAGE, UA

DEFAULT_PROMPT = "总结当前视频的内容"

# ------------------------------------------------------------------ 两段标准 prompt
# 针对「语音转写 + 内容纪要」这两个固定任务做的约束。写成这样而不是一句口语，
# 是因为站内 AI 也吃「角色 + 硬性要求 + 禁止项」这一套，约束越具体越不容易跑偏。
#
# 转写 prompt 的关键：明确「逐字、原样、不许润色、不许省略、听不清要标注」。
# 只说"原样转换为连贯文本"会被理解成"整理成通顺的文章"，那就变成摘编了。
PROMPT_TRANSCRIPT = """请把这条视频里说出的每一句话，按出现顺序原样转写成文字，作为这份视频的语音转写稿。

硬性要求：
1. 只输出转写正文。不要开场白，不要"以下是"之类的话，不要时间戳，不要小标题，不要总结，不要评论。
2. 逐字忠实：保留口语原貌——语气词、重复、停顿、口头禅、自我更正都留着；不要润色成书面语，不要合并句子，不要删掉重复的部分。
3. 一句都不能少：从第一句到最后一句完整转写。听不清的地方写【听不清】，不要猜测，不要补写。
4. 数字、年份、股票名称和代码、指数点位、百分比、仓位、金额，必须逐字保留（例如"三千八百点""0.5成仓位""十个点"）。
5. 画面上的文字（字幕、贴片、标题条）不要混进语音正文；出现了就用 [画面文字]…[/画面文字] 单独标出来。
6. 视频里没说的话一个字都不要加。不要解释，不要补充背景知识。
7. 如果整条视频没有语音，只输出【本视频无语音】。"""

# 纪要 prompt 的关键：把"不要遗失信息"和"不要编造"这对矛盾拆开处理——
# 完整性靠「每个话题都要覆盖 + 单列数字清单」保证，不靠"越详细越好"这种空话。
#
# 一个实测到的平台限制：AI抖音的回答被它自己的系统提示词锁成固定格式
# （一句话结论 + 2~4 个粗体要点 + 一句补充），无论怎么要求"写长段落""不要用项目符号"
# 都不会变，长度稳定在 200~300 字。所以这里顺着它的模板提要求，重点是逼它把
# 数字、标的、点位单列出来 —— 这部分它默认不会做。
PROMPT_SUMMARY = """请就这条视频写一份内容纪要，要能直接当摘要用。

硬性要求：
1. 只用视频里确实出现的信息。不要引入外部知识，不要推测，不要编造；视频没提到的数字、结论、人名一律不写。
2. 第一句用一句话说清核心结论。
3. 然后按话题分点，把视频里讲过的每个话题都覆盖到，每个要点写清"观点 + 依据/例子/数字"，不要合并、不要漏。
4. 最后单列一行「提到的数字与标的」：把视频里出现的点位、百分比、仓位、个股和板块名称全部列出来，没有就写"无"。
5. 关键表述用引号原样引用，不要改写成自己的话。
6. 口误、前后矛盾、含糊其辞之处单独指出，不要替它圆场。
7. 不要写"总之""希望对你有帮助"这类空话，不要加免责声明，不要开场白。"""

STREAM_URL = "https://so-landing.douyin.com/douyin/select/v1/ai/stream/"

# 在 iframe 里发请求。参数照抄页面实际请求（多带的几个开关是页面默认值）。
JS_STREAM = """
async ([deviceId, awemeId, prompt, maxMs]) => {
  const q = new URLSearchParams({
    count:'5', cursor:'0', token:'search', ai_page_type:'ai_chat',
    ai_search_enter_from_group_id: awemeId,
    search_channel:'aweme_ai_chat', enable_ai_tab_new_framework:'1',
    need_integration_card:'1', ai_chat_message_use_lynx:'1',
    version_code:'32.1.0', enter_method:'ai_input', enter_from:'search_result',
    search_type:'ai_chat_search', aid:'6383', device_id: deviceId,
    keyword: prompt, search_source:'ai_input',
    pc_ai_search_enable_rich_media:'1', pc_ai_search_enable_ruyi:'1',
    enable_ai_search_deep_think:'0'
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), maxMs);
  try {
    const r = await fetch(BASE_URL + '?' + q.toString(),
                          {credentials:'include', signal: ctrl.signal});
    if (!r.body) return {status: r.status, text: ''};
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let out = '', n = 0;
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      out += dec.decode(value, {stream: true});
      n++;
      // 退出条件 1：末尾出现 is_end（正文在它之前就推完了）
      if (n > 20 && out.slice(-2000).includes('"is_end":true')) break;
      // 退出条件 2：兜底上限。这个流非常「胖」——每个字都包在一整块 JSON 里，
      // 一条 4 分钟视频的转写稿就有 2.5MB。所以上限必须给足：
      // 上限太小会把长答案直接截断，而且不报错，看起来就像"AI 只肯转写一部分"。
      // 50MB ≈ 一小时以上的视频，正常单页够用。
      if (out.length > 50000000) break;
    }
    try { reader.cancel(); } catch (e) {}
    clearTimeout(timer);
    return {status: r.status, text: out};
  } catch (e) {
    clearTimeout(timer);
    return {status: -1, text: '', error: String(e)};
  }
}
""".replace("BASE_URL", f"'{STREAM_URL}'")

# 服务端自己标注的安全拦截，比任何页面特征都可靠
_SECURITY_RE = re.compile(r'"hit_security_check"\s*:\s*true')
_BAD_CODE_RE = re.compile(r'"status_code"\s*:\s*-\d+')
_MARK_RE = re.compile(r"</?mark>")

# 连续触发次数 → 冷却秒数。不要硬刚：连续重试会把滑块升级成点选甚至更长封禁。
BACKOFF = (30 * 60, 2 * 3600, 6 * 3600, 24 * 3600)
# 页面层验证码文案（iframe 存在不算，那个是常驻预埋的）
CAPTCHA_TEXTS = ("请完成下列验证", "拖动滑块", "安全验证", "点击完成验证")


@dataclass(slots=True)
class Analysis:
    ok: bool
    text: str = ""
    error: str = ""
    real_query: str | None = None
    conversation_id: str | None = None
    http_status: int | None = None
    elapsed: float = 0.0
    blocked: bool = False       # 是否命中风控/验证码
    cooldown_sec: int = 0
    targeted: bool = True       # AI 是否真的定位到了这条视频（见 _looks_targeted）
    raw_bytes: int = 0          # SSE 原始字节数。流被上限截断时这里会顶到上限附近
    busy: bool = False          # 平台限流：等一会重试有机会好（见 answer_kind）
    notarget: bool = False      # AI 没拿到视频内容：重试无意义，别再打接口


class Cooldown:
    """按连续触发次数做指数退避，落盘成一个小 JSON，重启后仍生效。"""

    def __init__(self, path: str | Path = "data/captcha_state.json"):
        self.path = Path(path)
        self.hits = 0
        self.until = 0.0
        self._load()

    def _load(self) -> None:
        if self.path.exists():
            with contextlib.suppress(Exception):
                d = json.loads(self.path.read_text(encoding="utf-8"))
                self.hits = int(d.get("hits", 0))
                self.until = float(d.get("until", 0))

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(
            json.dumps({"hits": self.hits, "until": self.until}), encoding="utf-8")

    def remaining(self) -> float:
        """还要等多少秒；0 表示可以继续"""
        return max(0.0, self.until - time.time())

    def trip(self) -> int:
        """记一次触发，返回本次冷却秒数"""
        self.hits = min(self.hits + 1, len(BACKOFF))
        wait = BACKOFF[self.hits - 1]
        self.until = time.time() + wait
        self._save()
        return wait

    def reset(self) -> None:
        if self.hits or self.until:
            self.hits, self.until = 0, 0.0
            self._save()


# ------------------------------------------------------------------ SSE 解析
def _fix_encoding(t: str) -> str:
    """Playwright 读到的中文是 UTF-8 字节被按 latin-1 解码的结果，需要反转。"""
    with contextlib.suppress(Exception):
        return t.encode("latin-1").decode("utf-8")
    return t


def parse_sse(raw: str) -> dict:
    """从 SSE 流里还原正文 + 元信息。

    正文在增量字段 `generation_spans[].text.content` 里，每个 chunk 只推几个字，
    必须按出现顺序拼接。其他字段位置不稳定，所以用递归遍历而不是固定路径。
    """
    pieces: list[str] = []
    real_queries: list[str] = []
    conversation_id: str | None = None

    def walk(node) -> None:
        nonlocal conversation_id
        if isinstance(node, dict):
            cid = node.get("conversation_id")
            if isinstance(cid, str) and cid not in ("", "0"):
                conversation_id = cid
            for span in node.get("generation_spans") or []:
                # 只取 type=2（正文）。其他 type 是卡片/联想词之类的富媒体片段，
                # 混进来会串出"空字符串"这种占位符。
                if (span or {}).get("type") not in (2, None):
                    continue
                content = ((span or {}).get("text") or {}).get("content")
                if isinstance(content, str) and content:
                    pieces.append(_fix_encoding(content))
                meta = (span or {}).get("meta_status") or {}
                for q in meta.get("real_queries") or []:
                    if isinstance(q, str):
                        real_queries.append(_fix_encoding(q))
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    for line in raw.splitlines():
        if not line.startswith("data:"):
            continue
        body = line[5:].strip()
        if not body or body == "[DONE]":
            continue
        with contextlib.suppress(Exception):
            walk(json.loads(body))

    text = _MARK_RE.sub("", "".join(pieces))
    return {
        "text": text.strip(),
        "real_query": real_queries[0] if real_queries else None,
        "conversation_id": conversation_id,
    }


def _clean_answer(text: str) -> str:
    """清掉模型爱加的包装：代码围栏、"好的，以下是……："这种开场白，
    以及偶尔出现在结尾的占位符「空字符串」。

    只在前两行、且以冒号结尾、长度很短的情况下才当作开场白删掉 —— 免得把
    转写稿里真实的一句"好的，"给吞了。
    """
    t = re.sub(r"^```[a-zA-Z]*\s*\n", "", text.strip())
    t = re.sub(r"\n```\s*$", "", t).strip()
    # 模型偶尔在正文末尾补一行「空字符串」，是它自己的占位符，不是内容
    t = "\n".join(ln for ln in t.splitlines() if ln.strip() != "空字符串").strip()
    lines = t.splitlines()
    for i in range(min(2, len(lines))):
        head = lines[i].strip()
        if len(head) <= 30 and head.endswith(("：", ":")) and head.startswith(
                ("好的", "当然", "没问题", "以下是", "根据视频")):
            t = "\n".join(lines[i + 1:]).strip()
            break
    return t


def blocked_reason(raw: str) -> str | None:
    """接口层判断是否被风控。返回原因字符串，正常则返回 None。"""
    if _SECURITY_RE.search(raw):
        return "SSE 里 hit_security_check=true（服务端标注的安全拦截）"
    if _BAD_CODE_RE.search(raw):
        return "SSE 里 status_code 为负（服务端拒绝）"
    return None


# ------------------------------------------------------------------ 兜底话术识别
# 平台有时不会真的回答，而是吐一句固定话术当"答案"：限流时是"高峰期排队中"，
# ① 真限流：额度耗尽时平台的话术，等一段时间会自己恢复。
# ⚠️ 只认整句，绝不放"排队中""算力紧张"这种泛词 —— 财经博主口播里本来就会出现
# （实测一条 329 字的正常转写因为含"排队中"被判成限流丢弃，见 DESIGN §10.4.3）。
_BUSY_RE = re.compile(
    r"我还在努力学习中"
    r"|当前高峰期使用人数过多"
    r"|(?:算力|服务器|系统)(?:紧张|繁忙)[，,].{0,10}排队")
# ② 视频没拿到：AI 明确说"无法获取/访问/播放该视频"。
# 这是定位失败（targeted=False），不是限流 —— 重试一万次也不会变成成功，
# 必须单独标记，否则会永远卡在同一批条目上空转。实测 19 次"排队"里 11 次是这种。
_NOTARGET_RE = re.compile(
    r"无法(?:直接)?(?:提供|获取|访问|播放|打开|查看|转写)"
    r"|(?:获取|访问|播放)(?:到)?(?:该|这个|此)?(?:视频|链接)")
# ③ 客服腔开头：真实转写不会这么起头，命中就不看长度了。
# 「很抱歉」本身是口语里常见的开头（博主也会说"很抱歉我之前卖飞了"），
# 所以必须紧跟"还在努力/无法/不能"这类客服用语才算。
# ⚠️ 别把「根据您提供的视频内容」这类开场白当客服腔 —— 那是模型答正常问题的引子，
# 加进去会把真答案整条丢掉（2026-10-23 实测踩坑，一条 167 字的有效纪要被判死）。
_CANNED_HEAD_RE = re.compile(
    r"^(很抱歉|非常抱歉)[，,]?.{0,6}?(还在努力|擅长|无法|不能|遗憾)"
    r"|^当前高峰期使用人数")

# 答案的三种身份。分开是必须的：它们的处置完全相反。
KIND_OK = "ok"              # 正常答案
KIND_BUSY = "busy"          # 平台限流 → 等一会重试
KIND_NOTARGET = "notarget"  # 没拿到视频 → 重试无意义，跳过


def answer_kind(text: str) -> str:
    """这句"答案"到底是正经内容、限流话术，还是"AI 没拿到视频"？"""
    t = (text or "").strip()
    if not t:
        return KIND_OK                    # 空正文另有判据，不当话术处理
    # 拒绝话术只可能出现在开头（"很抱歉…""由于无法…"），所以只在开头 150 字里找。
    # 这样既不会因为正文中间偶然提到"无法播放"而误伤整条转写，也不用靠长度兜。
    head = t[:150]
    if _NOTARGET_RE.search(head):         # 先判这个：它也可能以"很抱歉"开头
        return KIND_NOTARGET
    if _BUSY_RE.search(head):
        return KIND_BUSY
    # 长度守门：够长就基本是正经答案，只剩「客服腔开头」这条弱规则不再适用。
    #
    # ⚠️ 这条守门曾经放在最前面（`len > 300` 直接返回 KIND_OK），结果漏掉了
    # **长版拒绝话术** —— 模型拒绝时会热心地列一堆"你可以用剪映/讯飞听见/自动字幕"
    # 的替代方案，轻松写到 300~500 字，于是被当成正常转写存进表格。
    # 实测已经污染了 13 条（见 DESIGN §10.4.3）。所以顺序必须是：
    # 先按"整句 + 位置"判死，长度只用来豁免那条最弱的开头规则。
    if len(t) > 300:
        return KIND_OK
    if _CANNED_HEAD_RE.match(t):
        return KIND_BUSY
    return KIND_OK


def looks_canned(text: str) -> bool:
    """兼容旧接口：只关心"这答案是不是废的"。"""
    return answer_kind(text) != KIND_OK



# ------------------------------------------------------------------ 转写稿后处理
# 模型是顺着音频的停顿断行的，所以吐出来是"一逗一行"——815 字能有 62 行，
# 读起来像清单不像话。这里只做纯排版：按行拼回连续文本（行尾本来就有标点，直接
# 拼不会粘连）→ 按句末标点断句 → 按字数攒成段落。
#
# **只改排版，不改内容。** 不猜词、不纠错、不做同音字替换 —— 见 DESIGN §10.4。
# 幂等，写入时做一次即可，历史数据可用 `dy fix` 补。
_SENT_END_RE = re.compile(r"(?<=[。！？!?])")


def normalize_transcript(text: str, para_chars: int = 120) -> str:
    """把"一句一行"的转写稿重排成段落。"""
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    if not lines:
        return ""
    joined = "".join(lines)

    sentences = [s.strip() for s in _SENT_END_RE.split(joined) if s.strip()]
    if not sentences:
        return joined

    paras, buf = [], ""
    for s in sentences:
        buf += s
        if len(buf) >= para_chars:      # 只在句子边界断开，不会切碎半句话
            paras.append(buf)
            buf = ""
    if buf:
        # 末尾只剩一两句（比如一句"拜拜。"）就别单列成段了，并回上一段
        if paras and len(buf) < 30:
            paras[-1] += buf
        else:
            paras.append(buf)
    return "\n".join(paras)


def _looks_targeted(real_query: str | None) -> bool:
    """AI 到底有没有定位到这条视频 —— 经验判据，仅供参考。

    实测把 aweme_id 放进 `ai_search_enter_from_group_id` 后：
    - 定位成功：real_query 形如「博主名 10月8日视频内容总结」
    - 定位失败（视频刚发布、还没进 AI 索引）：退化成按博主+话题搜，
      real_query 形如「博主名 <desc 全文> 视频内容总结」，里面带着 # 话题标签
    所以"有 #"基本等同于"没定位到视频"，此时回答是博主层面的概述。
    """
    if not real_query:
        return True          # 没拿到 real_query 就不做判断，避免误伤
    return "#" not in real_query


def captcha_visible(page) -> bool:
    """页面层判断验证码是否**真的**弹出来了。

    注意 `rmc-nocaptcha` 那个 iframe 是常驻预埋的：页面一加载就在 DOM 里，
    平时零尺寸不可见。所以「iframe 存在」不能作为被拦判据，会 100% 误报。
    可靠判据只有两个：iframe 有实际尺寸 / 页面出现验证码文案。
    """
    for fr in page.frames:
        if not any(h in fr.url for h in ("verifycenter", "nocaptcha")):
            continue
        with contextlib.suppress(Exception):
            box = fr.frame_element().bounding_box()
            if box and box.get("width", 0) > 300 and box.get("height", 0) > 200:
                return True
    with contextlib.suppress(Exception):
        txt = page.evaluate("() => document.body.innerText || ''")
        return any(kw in txt for kw in CAPTCHA_TEXTS)
    return False


# 复制 profile 时要整个丢掉的目录 —— 全是可再生的缓存，跟「登录态」毫无关系。
# `Default/Cache` 一个目录实测就有 1.2G，而真正决定 AI抖音 能不能用的只有
# Cookies / Local Storage / IndexedDB / Session Storage，加起来不到 5MB。
#
# 不跳过的后果是实打实的：每次 start() 先把 1.2G 逐文件复制一遍（几十万个小文件，
# 好几分钟），再拿这个 1.2G 的 profile 去启动 Chrome（Chrome 开机要扫 cache 索引，
# 又是好几分钟）——实测整整 5 分钟卡在「启动浏览器」那一步，日志一行都没有。
_CACHE_DIRS = frozenset({
    "Cache", "Code Cache", "GPUCache", "DawnWebGPUCache", "DawnGraphiteCache",
    "GraphiteDawnCache", "ShaderCache", "GrShaderCache", "Application Cache",
    "Service Worker", "CacheStorage", "ScriptCache", "Media Cache",
    "component_crx_cache", "extensions_crx_cache",
    "OptimizationGuideModelsManifest", "Safe Browsing",
})


# 复制的硬预算：**体积和耗时双保险**。
#
# `_CACHE_DIRS` 是一份黑名单，它靠"我知道 Chrome 的缓存叫什么名字"来工作。
# 这个前提哪天不成立（Chrome 换新版把缓存挪到新目录、或者某个 site 数据目录突然
# 膨胀），复制就会重新变回"几分钟 + 一句日志都没有"，也就是当初那个坑。
#
# 所以再加两道与黑名单无关的硬闸：搬够 200MB、或搬够 20 秒就立刻收手。
# 登录态实测只有 7.6MB，200MB 是 26 倍余量；真触发闸门说明有东西异常膨胀，
# 这时**宁可少搬几个文件**（下一次 `dy login` 能补回来）也不能卡住整条流水线。
_MAX_COPY_BYTES = 200 * 1024 * 1024
_MAX_COPY_SEC = 20.0


def _fmt_bytes(n: float) -> str:
    """给日志和异常文案用：小体积别显示成 "0MB"。"""
    if n >= 1024 * 1024:
        return f"{n / 1024 / 1024:.0f}MB"
    if n >= 1024:
        return f"{n / 1024:.0f}KB"
    return f"{n:.0f}B"


def _copy_profile(src: Path, dst: Path,
                  max_bytes: int = _MAX_COPY_BYTES,
                  deadline_sec: float = _MAX_COPY_SEC) -> tuple[int, int, str]:
    """复制 profile：只搬登录态，缓存一律不搬。

    跳过三类东西：
    1. 可再生的缓存目录（见 `_CACHE_DIRS`）——占 99% 体积，0 价值；
    2. 锁文件和会中途消失的临时文件——正在运行的浏览器会不停创建/删除
       `Singleton*`、`RunningChromeVersion`，直接 copytree 会随机抛
       FileNotFoundError，所以逐文件复制、失败就跳过；
    3. 超出体积/耗时预算后的剩余文件（见 `_MAX_COPY_BYTES`）。

    返回 `(文件数, 字节数, 被闸门截断的原因)`。第三项为空串表示完整搬完；
    非空说明触发了预算闸门，调用方**必须**把它打到日志里，不能吞掉。
    """
    if not src.exists():
        return 0, 0, ""
    skip = ("Singleton", "RunningChromeVersion", "lockfile")
    files_copied = bytes_copied = 0
    truncated = ""
    t0 = time.time()
    for root, dirs, files in os.walk(src):
        # 原地改 dirs 才能让 os.walk 不再往下走，光 if 判断是白费
        dirs[:] = [d for d in dirs if d not in _CACHE_DIRS]
        rel = Path(root).relative_to(src)
        (dst / rel).mkdir(parents=True, exist_ok=True)
        for name in files:
            if name.startswith(skip):
                continue
            if truncated:
                break
            source = Path(root) / name
            try:
                size = source.stat().st_size
            except OSError:
                continue                    # 复制前就消失了，跟 copy2 失败一个性质
            # 预算判断放在复制**之前**：搬了才发现超支，白花的那次 IO 也收不回来
            if bytes_copied + size > max_bytes:
                truncated = (f"体积超过 {_fmt_bytes(max_bytes)} 预算，"
                             f"停在 {rel or '.'} / {name}")
            elif time.time() - t0 > deadline_sec:
                truncated = (f"耗时超过 {deadline_sec:g}s 预算，"
                             f"停在 {rel or '.'} / {name}")
            else:
                with contextlib.suppress(Exception):
                    shutil.copy2(source, dst / rel / name)
                    files_copied += 1
                    bytes_copied += size
        if truncated:
            break
    return files_copied, bytes_copied, truncated


def prune_profile_cache(profile: str | Path, *, threshold_mb: float = 300.0,
                        log=None) -> tuple[float, float]:
    """删掉 profile 里可再生的缓存目录，把 `data/profile` 的体积压回去。

    为什么需要它：`_copy_profile` 已经不看缓存了，所以缓存再大也不影响启动速度；
    但**它还是躺在磁盘上**。`browser.py` 抓列表时直接跑在 `data/profile` 上，
    Chrome 每天往上写，一个月就能长到 1.2G。两个后果：
    - 磁盘被吃掉（视频已经占 16GB）；
    - Chrome 自己启动时要扫 cache 索引，抓列表那一步越来越慢。

    只在超过 `threshold_mb` 时才动手，避免每天无谓地删一遍又让人丢掉缓存。
    **只删 `_CACHE_DIRS` 里的目录，永远不碰 Cookies / Local Storage / IndexedDB。**
    调用方必须保证此刻没有浏览器开着这个 profile。

    返回 `(删前 MB, 删后 MB)`。
    """
    root = Path(profile)
    if not root.exists():
        return 0.0, 0.0

    def total_mb(p: Path) -> float:
        n = 0
        for f in p.rglob("*"):
            with contextlib.suppress(OSError):
                if f.is_file():
                    n += f.stat().st_size
        return n / 1e6

    before = total_mb(root)
    if before < threshold_mb:
        return before, before

    freed = 0.0
    targets = [p for p in root.rglob("*")
               if p.is_dir() and p.name in _CACHE_DIRS]
    # 从最外层开始删：删掉 `Default/Cache` 之后，里面的子目录自然就没了
    for p in sorted(targets, key=lambda x: len(x.parts)):
        if not p.exists():
            continue
        size = total_mb(p)
        if shutil.rmtree(p, ignore_errors=True) or not p.exists():
            freed += size
    after = total_mb(root)
    if log and freed > 1:
        log(f"🧹 profile 缓存清理：{before:.0f}MB → {after:.0f}MB，"
            f"释放 {freed:.0f}MB（登录态未受影响）")
    return before, after


def _clear_locks(root: Path) -> int:
    """删掉副本里的 Chromium 锁文件，返回删了几个。

    `_copy_profile` 已经跳过 `Singleton*`，这一步是补第二道：上一轮如果被 kill
    （`kill -9` / 断电 / OOM），`/tmp/dy_analyzer_profile` 里会留着上一只 Chrome
    写的 `SingletonLock`，`rmtree` 也可能因为文件被占而部分失败。带着锁去启动，
    Chrome 会认为 profile 正在被另一个实例使用，直接拒绝起或静默退出 ——
    表现又回到"卡在第一条视频、日志一行没有"。
    锁文件是纯运行时的，删掉零风险（它只是 pid+symlink，不含任何用户数据）。
    """
    n = 0
    for p in root.rglob("Singleton*"):
        with contextlib.suppress(Exception):
            p.unlink()
            n += 1
    return n


# ------------------------------------------------------------------ 分析器
class Analyzer:
    """一个进程开一个浏览器，反复分析多条视频。

    为什么默认复制 profile：Chromium 对 profile 目录加独占锁，监控进程正在
    用它时，第二个进程打不开。复制一份到临时目录、删掉 Singleton* 锁文件即可。
    复制只搬登录态（Cookies / Local Storage / IndexedDB 等，不到 5MB），
    1.2G 的 HTTP 缓存不搬 —— 见 `_copy_profile`。
    """

    def __init__(self, profile: str | Path = "data/profile",
                 cooldown_path: str | Path = "data/captcha_state.json",
                 copy_profile: bool = True, headless: bool = True,
                 recycle_after: int = 20, start_timeout: float = 90.0,
                 log=None):
        self.profile = Path(profile)
        self.cooldown = Cooldown(cooldown_path)
        self.copy_profile = copy_profile
        self.headless = headless
        self.recycle_after = recycle_after
        self.start_timeout = start_timeout
        self.log = log
        self._pw = None
        self._ctx = None
        self._page = None
        self._work: Path | None = None
        self._calls = 0

    # ---------------------------------------------------------------- 生命周期
    async def __aenter__(self) -> "Analyzer":
        await self.start()
        return self

    async def __aexit__(self, *exc) -> None:
        await self.close()

    async def start(self) -> None:
        if self._ctx is not None:
            return
        user_dir = self.profile
        if self.copy_profile:
            t0 = time.time()
            self._work = Path("/tmp/dy_analyzer_profile")
            shutil.rmtree(self._work, ignore_errors=True)
            self._work.mkdir(parents=True, exist_ok=True)
            n, size, truncated = _copy_profile(self.profile, self._work)
            _clear_locks(self._work)
            user_dir = self._work
            # 打日志是必须的：上一次卡死时整条链路一句话都没有，只能靠猜。
            # 有了这行，「复制慢」和「启动慢」一眼就能分开。
            if self.log:
                self.log(f"   profile 复制 {n} 个文件 / {size / 1e6:.0f} MB，"
                         f"耗时 {time.time() - t0:.1f}s")
                # 闸门被踩了就一定要喊出来，否则就是"悄悄少搬了东西"，
                # 下次表现为莫名其妙的掉登录，比卡住更难查。
                if truncated:
                    self.log(f"   ⚠️ profile 复制被预算闸门截断：{truncated}")
                    self.log("      登录态可能不全，必要时 `dy login` 重新扫码")
        self._pw = await async_playwright().start()
        # 启动浏览器也可能挂住（profile 被残留进程锁住时尤其明显），带超时
        t1 = time.time()
        self._ctx = await asyncio.wait_for(
            self._pw.chromium.launch_persistent_context(
                str(user_dir), headless=self.headless, user_agent=UA,
                viewport={"width": 1500, "height": 950}, locale="zh-CN",
                # 分析用的这份 profile 是一次性的（每次 start 重建），
                # 但还是限一下磁盘缓存，省得单次长跑把 /tmp 撑大
                args=["--disk-cache-size=52428800", "--media-cache-size=52428800"]),
            timeout=self.start_timeout)
        if self.log:
            self.log(f"   浏览器启动完成，耗时 {time.time() - t1:.1f}s")

    async def close(self, timeout: float = 25.0) -> None:
        """关浏览器。

        `ctx.close()` / `pw.stop()` 本身会无限期挂住 —— 实测整个进程卡死 15 分钟，
        日志一行都没有。所以每一步都必须带硬超时；超时就扔掉引用，先恢复流程，
        残留的浏览器进程由下一次 `pw.stop()` 或重建流程兜掉。
        """
        if self._ctx is not None:
            ctx, self._ctx = self._ctx, None
            with contextlib.suppress(Exception):
                await asyncio.wait_for(ctx.close(), timeout=timeout)
        if self._pw is not None:
            pw, self._pw = self._pw, None
            with contextlib.suppress(Exception):
                await asyncio.wait_for(pw.stop(), timeout=timeout)
        self._page = None

    # ---------------------------------------------------------------- 页面 / iframe
    async def _frame(self):
        """拿到 AI抖音 的 iframe；页面丢了就重新打开一次。"""
        await self.start()
        if self._page is None or self._page.is_closed():
            self._page = await self._ctx.new_page()
            await self._page.goto(AI_PAGE, wait_until="domcontentloaded", timeout=60_000)
            await self._page.wait_for_timeout(6000)   # 等 iframe 起来
        frame = next((f for f in self._page.frames
                      if "so-landing.douyin.com" in f.url), None)
        if frame is None:
            raise RuntimeError("没找到 AI抖音 iframe：未登录、被风控，或页面已改版")
        return frame

    # ---------------------------------------------------------------- 主入口
    async def analyze(self, aweme_id: str, prompt: str = DEFAULT_PROMPT,
                      timeout: float = 60.0) -> Analysis:
        """对一条视频提问。返回正文 + 元信息，失败时 error 里有原因。"""
        wait = self.cooldown.remaining()
        if wait > 0:
            return Analysis(
                ok=False, blocked=True, cooldown_sec=int(wait),
                error=f"风控冷却中，还需 {wait / 60:.0f} 分钟。"
                      f"可先走自建 ASR 兜底，或 `python -m dy solve` 人工过验")

        t0 = time.time()
        try:
            if self._calls and self._calls % self.recycle_after == 0:
                await self.close()          # 长期复用同一页面容易被风控，定期换
            # _frame() 里包含着「启动浏览器(90s) + 开页(60s) + 等 iframe(6s)」，
            # 原本这段完全没有超时保护：实测卡过一次 8 分钟、一次 12 分钟。
            # 这里再套一层 150 秒硬超时兜住整段，超了就 close 重建。
            frame = await asyncio.wait_for(self._frame(), timeout=150)
            device_id = (re.search(r"device_id=(\d+)", frame.url) or [None, ""])[1]
            # 这里跑的是 JS_STREAM 里那个读流循环，只能靠 JS 自己的 timeout 退出 ——
            # 流卡住不结束时这个 await 永远不返回（实测挂 9 分钟以上，日志一行都没有）。
            # 外面再套一层：比预期多留 60 秒，超时就把页面整个重建。
            res = await asyncio.wait_for(
                frame.evaluate(
                    JS_STREAM, [device_id, aweme_id, prompt, int(timeout * 1000)]),
                timeout=timeout + 60)
        except Exception as e:
            await self.close()
            return Analysis(ok=False, error=f"{type(e).__name__}: {e}"[:200],
                            elapsed=round(time.time() - t0, 1))

        self._calls += 1
        raw = res.get("text") or ""

        # 先判拦截再解析正文：被拦时 SSE 也可能非空，直接解析只会得到空结果
        reason = blocked_reason(raw) if raw else None
        if reason:
            secs = self.cooldown.trip()
            return Analysis(
                ok=False, blocked=True, http_status=res.get("status"),
                cooldown_sec=secs, elapsed=round(time.time() - t0, 1),
                error=f"{reason}；已进入冷却 {secs / 60:.0f} 分钟"
                      f"（`python -m dy solve` 人工过验）")

        parsed = parse_sse(raw)
        result = Analysis(
            ok=bool(parsed["text"]),
            text=_clean_answer(parsed["text"]),
            real_query=parsed["real_query"],
            conversation_id=parsed["conversation_id"],
            http_status=res.get("status"),
            elapsed=round(time.time() - t0, 1),
            targeted=_looks_targeted(parsed["real_query"]),
            raw_bytes=len(raw.encode("utf-8", "ignore")),
        )

        # 有正文 ≠ 有答案。三种"假答案"要分开处理，处置完全相反：
        #   限流      → 等一会还能救，标 busy 让它重试
        #   没拿到视频 → 重试一万次都一样，标 notarget 直接放弃
        #   正常内容   → 放行
        if result.ok:
            kind = answer_kind(result.text)
            if kind == KIND_BUSY:
                result.ok = False
                result.busy = True
                result.error = f"平台限流话术：{result.text[:40]}"
            elif kind == KIND_NOTARGET:
                result.ok = False
                result.notarget = True
                result.error = f"AI 没拿到视频内容：{result.text[:40]}"

        if result.ok:
            self.cooldown.reset()
        elif not result.busy and not result.notarget:
            result.error = (res.get("error")
                            or f"没有拿到正文（HTTP {res.get('status')}，"
                               f"{len(raw)} 字节）：可能被风控或该视频不支持分析")
        return result

    # ---------------------------------------------------------------- 两个标准任务
    async def transcribe(self, aweme_id: str, timeout: float = 300.0) -> Analysis:
        """第一轮对话：逐字语音转写。

        超时给到 300 秒 —— 转写是长输出，5MB 级 SSE 流实测要 30~100 秒，而且波动
        很大（同一账号同一时段，180 秒视频用了 97 秒、9 分钟视频用了 30 秒）。超时
        会直接 abort，拿不到任何部分结果，所以宁可等。

        拿到后只做一件后处理：把"一逗一行"重排成段落。原文内容一个字都不动。
        """
        r = await self.analyze(aweme_id, PROMPT_TRANSCRIPT, timeout=timeout)
        if r.ok:
            r.text = normalize_transcript(r.text)
        return r

    async def summarize(self, aweme_id: str, timeout: float = 120.0) -> Analysis:
        """第二轮对话：详细内容纪要（输出短，120 秒够）"""
        return await self.analyze(aweme_id, PROMPT_SUMMARY, timeout=timeout)


async def analyze_once(aweme_id: str, prompt: str = DEFAULT_PROMPT,
                       profile: str | Path = "data/profile", **kw) -> Analysis:
    """一次性分析（用完就关浏览器）。批量场景请直接用 Analyzer。"""
    async with Analyzer(profile=profile, **kw) as a:
        return await a.analyze(aweme_id, prompt)


# ------------------------------------------------------------------ 人工过验
def solve_interactive(profile: str | Path = "data/profile",
                      url: str = AI_PAGE, timeout: int = 240) -> bool:
    """弹出真实浏览器让用户点一下验证码。

    程序不尝试自动破解（滑块轨迹/点选识别都很脆弱，且会加重风控）。
    通过后凭证写进 profile，后续自动恢复。
    """
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(Path(profile).expanduser()), headless=False, user_agent=UA,
            viewport={"width": 1280, "height": 860},
            args=["--disable-blink-features=AutomationControlled"])
        page = ctx.new_page()
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=60_000)
            print(f"请在浏览器窗口里完成验证，最多等 {timeout} 秒…", flush=True)
            t0 = time.time()
            while time.time() - t0 < timeout:
                if not captcha_visible(page):
                    page.wait_for_timeout(3000)     # 留时间让凭证落盘
                    return True
                page.wait_for_timeout(3000)
            return False
        finally:
            ctx.close()


if __name__ == "__main__":
    import sys

    aweme = sys.argv[1] if len(sys.argv) > 1 else "7694177844608367439"
    ask = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_PROMPT
    out = asyncio.run(analyze_once(aweme, ask))
    print(f"ok={out.ok} http={out.http_status} elapsed={out.elapsed}s "
          f"blocked={out.blocked}")
    print(f"AI 定位到的查询: {out.real_query}")
    print(f"会话 ID: {out.conversation_id}")
    print("-" * 60)
    print(out.text or out.error or "(空)")
