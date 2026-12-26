import { createHash } from "node:crypto";
import type { AppContext } from "@omniweaver/sdk";
import type { LanguageDetection } from "./types.ts";

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

// Standard cross-lingual silent reading speeds (units per second):
// - Han (Chinese/Kanji): 7.0 chars/sec (~420 chars/min)
// - Syllabic/abugida scripts (Hiragana, Katakana, Hangul, Thai): 28/3 ≈ 9.33 chars/sec (~560 chars/min)
// - Space-delimited words (English, European, Cyrillic, Arabic, etc.): 4.25 words/sec (~255 WPM)
const READ_RATE_HAN_PER_SEC = 7.0;
const READ_RATE_SYLLABIC_PER_SEC = 28 / 3;
const READ_RATE_WORDS_PER_SEC = 4.25;

/**
 * Estimate silent reading duration in seconds across all writing systems.
 * 60 seconds ≈ 420 Chinese chars ≈ 255 English/Latin/Cyrillic/Arabic words ≈ 560 Japanese/Korean chars.
 */
export function estimateReadingSeconds(text: string): number {
  const cleaned = String(text || '').trim();
  if (!cleaned) return 0;
  let seconds = 0;
  for (const seg of wordSegmenter.segment(cleaned)) {
    if (!seg.isWordLike) continue;
    const w = seg.segment;
    if (/[\p{Script=Han}]/u.test(w)) {
      seconds += Array.from(w).length / READ_RATE_HAN_PER_SEC;
    } else if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u.test(w)) {
      seconds += Array.from(w).length / READ_RATE_SYLLABIC_PER_SEC;
    } else {
      seconds += 1 / READ_RATE_WORDS_PER_SEC;
    }
  }
  return seconds;
}

const LATIN_LANG_PROFILES: ReadonlyArray<{
  lang: string;
  words: ReadonlySet<string>;
  diacritics?: RegExp;
}> = [
  {
    lang: 'en',
    words: new Set([
      'the', 'and', 'for', 'that', 'with', 'from', 'this', 'have', 'has', 'are', 'was', 'were',
      'will', 'would', 'not', 'but', 'into', 'about', 'over', 'after', 'their', 'which', 'when',
      'more', 'than', 'its', 'also', 'new', 'said', 'says',
    ]),
  },
  {
    lang: 'fr',
    words: new Set([
      'les', 'des', 'est', 'une', 'dans', 'pour', 'que', 'qui', 'sur', 'avec', 'plus', 'pas',
      'par', 'sont', 'aux', 'cette', 'mais', 'comme', 'tout', 'nous', 'vous', 'leur', 'depuis',
    ]),
    diacritics: /[œæçàâéèêëîïôûùüÿ]/gi,
  },
  {
    lang: 'de',
    words: new Set([
      'der', 'die', 'das', 'und', 'den', 'von', 'mit', 'sich', 'auf', 'für', 'nicht', 'ist',
      'dem', 'auch', 'als', 'werden', 'aus', 'er', 'hat', 'dass', 'nach', 'wird', 'bei', 'einer',
    ]),
    diacritics: /[äöüß]/gi,
  },
  {
    lang: 'es',
    words: new Set([
      'los', 'las', 'del', 'por', 'con', 'una', 'para', 'es', 'son', 'como', 'más', 'pero',
      'sus', 'sobre', 'este', 'esta', 'entre', 'cuando', 'todo', 'también', 'fue', 'han', 'desde',
    ]),
    diacritics: /[ñáéíóúü¿¡]/gi,
  },
  {
    lang: 'pt',
    words: new Set([
      'para', 'com', 'uma', 'dos', 'das', 'não', 'mais', 'como', 'mas', 'foi', 'sua', 'seu',
      'são', 'pelo', 'pela', 'nos', 'nas', 'está', 'também', 'entre', 'sobre', 'após', 'isso',
    ]),
    diacritics: /[ãõçáâàéêíóôú]/gi,
  },
  {
    lang: 'it',
    words: new Set([
      'che', 'per', 'con', 'una', 'del', 'della', 'dei', 'delle', 'gli', 'sono', 'nel', 'nella',
      'più', 'come', 'anche', 'questo', 'questa', 'stato', 'hanno', 'dopo', 'suo', 'sua', 'tra',
    ]),
    diacritics: /[àèéìíîòóùú]/gi,
  },
  {
    lang: 'nl',
    words: new Set([
      'het', 'een', 'van', 'dat', 'met', 'voor', 'zijn', 'niet', 'aan', 'ook', 'als', 'maar',
      'wordt', 'door', 'naar', 'bij', 'deze', 'heeft', 'worden', 'over', 'meer', 'hun',
    ]),
  },
  {
    lang: 'pl',
    words: new Set([
      'nie', 'się', 'jest', 'jak', 'ale', 'czy', 'dla', 'oraz', 'przez', 'jego', 'jej', 'tylko',
      'który', 'która', 'które', 'tym', 'tego', 'także', 'już', 'będzie', 'może',
    ]),
    diacritics: /[ąćęłńóśźż]/gi,
  },
  {
    lang: 'tr',
    words: new Set([
      'bir', 'için', 'ile', 'olan', 'olarak', 'gibi', 'daha', 'çok', 'var', 'yok', 'ama', 'veya',
      'sonra', 'kadar', 'üzerine', 'tarafından', 'yeni', 'ancak', 'bu', 'şu',
    ]),
    diacritics: /[çğıöşü]/gi,
  },
  {
    lang: 'vi',
    words: new Set([
      'của', 'và', 'các', 'trong', 'cho', 'được', 'với', 'không', 'những', 'một', 'này', 'người',
      'theo', 'trên', 'khi', 'từ', 'như', 'đã', 'sẽ', 'cũng', 'nhiều',
    ]),
    diacritics: /[ăâđêôơưảãạẻẽẹỉĩịỏõọởỡợủũụửữựỷỹỵ]/gi,
  },
  {
    lang: 'id',
    words: new Set([
      'yang', 'dan', 'untuk', 'dari', 'dengan', 'dalam', 'tidak', 'ini', 'itu', 'pada', 'akan',
      'juga', 'atau', 'oleh', 'ada', 'mereka', 'lebih', 'sudah', 'bisa', 'sebagai', 'karena',
    ]),
  },
];

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function normalizeLangCode(raw?: string | null): string {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean || clean === 'platform') return '';
  if (clean === 'zh-tw' || clean === 'zh-hk' || clean === 'zh-hant') return 'zh-tw';
  if (clean.startsWith('zh')) return 'zh';
  return clean.split(/[-_]/)[0] || 'zh';
}

export function resolveTargetLang(ctx: AppContext, requested?: string): string {
  const norm = normalizeLangCode(requested);
  if (norm) return norm;
  return normalizeLangCode(ctx.locale || ctx.language) || 'en';
}

export function languageLabel(lang: string): string {
  const map: Record<string, string> = {
    zh: '简体中文 (zh)',
    'zh-tw': '繁體中文 (zh-tw)',
    en: 'English (en)',
    ja: '日本語 (ja)',
    ko: '한국어 (ko)',
    fr: 'Français (fr)',
    de: 'Deutsch (de)',
    es: 'Español (es)',
    pt: 'Português (pt)',
    it: 'Italiano (it)',
    ru: 'Русский (ru)',
    uk: 'Українська (uk)',
    ar: 'العربية (ar)',
    hi: 'हिन्दी (hi)',
    th: 'ไทย (th)',
    vi: 'Tiếng Việt (vi)',
    id: 'Bahasa Indonesia (id)',
    tr: 'Türkçe (tr)',
    nl: 'Nederlands (nl)',
    pl: 'Polski (pl)',
  };
  return map[lang] || lang;
}

function stripNoiseForDetection(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]{1,200}`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1');
}

/**
 * Zero-Token 20+ Language Detector:
 * Combines full Unicode script distribution with Traditional/Simplified Han markers,
 * Cyrillic Ukrainian/Russian markers, and 11-language Latin function-word + diacritic scoring.
 */
export function detectLanguageLocal(raw: string): LanguageDetection {
  const cleaned = stripNoiseForDetection(String(raw ?? '')).normalize('NFKC');
  const meaningful = cleaned.replace(/[\s\p{P}\p{S}\d]+/gu, '');
  const meaningfulChars = Array.from(meaningful).length;
  if (meaningfulChars === 0) {
    return { lang: 'unknown', script: 'other', confidence: 'low', meaningfulChars: 0 };
  }

  let han = 0;
  let kana = 0;
  let hangul = 0;
  let cyrillic = 0;
  let arabic = 0;
  let devanagari = 0;
  let thai = 0;
  let hebrew = 0;
  let greek = 0;
  let latin = 0;
  let accentedLatin = 0;

  for (const ch of meaningful) {
    if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(ch)) kana += 1;
    else if (/\p{Script=Han}/u.test(ch)) han += 1;
    else if (/\p{Script=Hangul}/u.test(ch)) hangul += 1;
    else if (/\p{Script=Cyrillic}/u.test(ch)) cyrillic += 1;
    else if (/\p{Script=Arabic}/u.test(ch)) arabic += 1;
    else if (/\p{Script=Devanagari}/u.test(ch)) devanagari += 1;
    else if (/\p{Script=Thai}/u.test(ch)) thai += 1;
    else if (/\p{Script=Hebrew}/u.test(ch)) hebrew += 1;
    else if (/\p{Script=Greek}/u.test(ch)) greek += 1;
    else if (/\p{Script=Latin}/u.test(ch)) {
      latin += 1;
      if (/[à-ÿÀ-ßā-žơưƠƯả-ỹẢ-Ỹ]/u.test(ch)) accentedLatin += 1;
    }
  }

  const total = Math.max(1, meaningfulChars);
  if (kana / total >= 0.035 || (kana >= 3 && kana / Math.max(1, han + kana) >= 0.08)) {
    return { lang: 'ja', script: 'kana', confidence: 'high', meaningfulChars };
  }
  if (hangul / total >= 0.14) {
    return { lang: 'ko', script: 'hangul', confidence: 'high', meaningfulChars };
  }
  if (cyrillic / total >= 0.28) {
    const ukHits = (cleaned.match(/[іїєґІЇЄҐ]/g) ?? []).length;
    return {
      lang: ukHits >= 2 ? 'uk' : 'ru',
      script: 'cyrillic',
      confidence: cyrillic >= 10 ? 'high' : 'low',
      meaningfulChars,
    };
  }
  if (arabic / total >= 0.28) {
    return { lang: 'ar', script: 'arabic', confidence: arabic >= 8 ? 'high' : 'low', meaningfulChars };
  }
  if (devanagari / total >= 0.28) {
    return { lang: 'hi', script: 'devanagari', confidence: devanagari >= 8 ? 'high' : 'low', meaningfulChars };
  }
  if (thai / total >= 0.28) {
    return { lang: 'th', script: 'thai', confidence: thai >= 8 ? 'high' : 'low', meaningfulChars };
  }
  if (hebrew / total >= 0.28) {
    return { lang: 'he', script: 'hebrew', confidence: hebrew >= 8 ? 'high' : 'low', meaningfulChars };
  }
  if (greek / total >= 0.28) {
    return { lang: 'el', script: 'greek', confidence: greek >= 8 ? 'high' : 'low', meaningfulChars };
  }
  if (han / total >= 0.22 && kana / total < 0.03) {
    const tradHits = (cleaned.match(/[體國學應點發開關車東馬魚鳥語電網際實業產經機]/g) ?? []).length;
    const simpHits = (cleaned.match(/[体国学应点发开关车东马鱼鸟语电网际实业产经机]/g) ?? []).length;
    const lang = tradHits >= 3 && tradHits > simpHits * 2 ? 'zh-tw' : 'zh';
    const highConf = han / total >= 0.34 || han >= 14 || (han >= 5 && latin <= han * 2);
    return {
      lang,
      script: 'han',
      confidence: highConf ? 'high' : 'low',
      meaningfulChars,
    };
  }
  if (latin / total >= 0.72) {
    const words: string[] = [];
    for (const seg of wordSegmenter.segment(cleaned.toLowerCase())) {
      if (seg.isWordLike) words.push(seg.segment);
    }
    const scored = LATIN_LANG_PROFILES.map((p) => {
      let score = 0;
      for (const w of words) {
        if (p.words.has(w)) score += 1;
      }
      if (p.diacritics) {
        const dHits = (cleaned.match(p.diacritics) ?? []).length;
        score += Math.min(4, dHits * 0.65);
      }
      return { lang: p.lang, score };
    }).sort((a, b) => b.score - a.score);

    const best = scored[0];
    const second = scored[1] ?? { lang: 'unknown', score: 0 };
    if (best && best.score >= 2 && best.score >= second.score * 1.45) {
      if (best.lang === 'en' && accentedLatin / Math.max(1, latin) >= 0.045) {
        return { lang: 'latin_other', script: 'latin', confidence: 'low', meaningfulChars };
      }
      return { lang: best.lang, script: 'latin', confidence: 'high', meaningfulChars };
    }
    if (best?.lang === 'en' && best.score >= 1 && meaningfulChars < 90 && accentedLatin === 0) {
      return { lang: 'en', script: 'latin', confidence: 'high', meaningfulChars };
    }
    return {
      lang: best && best.score > 0 ? best.lang : accentedLatin > 0 ? 'latin_other' : 'en',
      script: 'latin',
      confidence: 'low',
      meaningfulChars,
    };
  }
  return { lang: 'mixed', script: 'other', confidence: 'low', meaningfulChars };
}

export async function detect_language(_ctx: AppContext, input: { text: string }) {
  return detectLanguageLocal(input.text);
}

/** Language-agnostic structural check for multi-bullet/numbered roundup lists (>=4 numbered items or >=3 bracketed leads). */
export function hasMultiItemListStructure(text: string): boolean {
  if (!text || text.length < 160) return false;
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  let numberedCount = 0;
  let bracketLeadCount = 0;
  for (const line of lines) {
    if (/^(?:\d{1,2}[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩]|[-*•]\s+\S{6,})/.test(line)) {
      numberedCount += 1;
    }
    if (/^[【\[][^\]】]{4,40}[】\]]\S{8,}/.test(line)) {
      bracketLeadCount += 1;
    }
  }
  return numberedCount >= 4 || bracketLeadCount >= 3;
}

/**
 * Lightweight zero-token check for unnumbered multi-story roundups:
 * Detects when >=4 substantial paragraphs each introduce isolated proper/numeric anchors absent from both title and sibling paragraphs.
 */
export function looksLikeUnnumberedDigest(title: string, content: string): boolean {
  const paras = content
    .normalize('NFKC')
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter((p) => Array.from(p).length >= 36);
  if (paras.length < 4) return false;

  const extractAnchors = (s: string): string[] => {
    const out = new Set<string>();
    for (const m of s.matchAll(/[《「『“"«]([^》」』”"»\n]{2,20})[》」』”"»]/gu)) {
      out.add(m[1].trim().toLowerCase());
    }
    for (const seg of wordSegmenter.segment(s)) {
      if (!seg.isWordLike) continue;
      const raw = seg.segment.trim();
      const low = raw.toLowerCase();
      if (/^[A-Z][A-Za-z0-9._-]{2,22}$/.test(raw) || (/\d/.test(low) && low.length >= 2)) {
        out.add(low);
      }
    }
    return [...out];
  };

  const titleLower = title.normalize('NFKC').toLowerCase();
  const sample = paras.slice(0, 8);
  const paraTextsLower = sample.map((p) => p.toLowerCase());
  const paraAnchors = sample.map((p) => extractAnchors(p));

  let bearing = 0;
  let isolated = 0;
  for (let i = 0; i < sample.length; i++) {
    const ancs = paraAnchors[i];
    if (!ancs.length) continue;
    bearing += 1;
    const shared = ancs.some(
      (a) => titleLower.includes(a) || paraTextsLower.some((other, idx) => idx !== i && other.includes(a)),
    );
    if (!shared) isolated += 1;
  }
  return bearing >= 3 && isolated / sample.length >= 0.55;
}

export function isMechanicalPrefixSlice(summary: string, content: string): boolean {
  const s = summary.replace(/\s+/g, ' ').trim();
  const c = content.replace(/\s+/g, ' ').trim();
  if (!s || !c) return false;
  if (c.length <= s.length * 1.8) return false;
  const probeLen = Math.min(70, Math.floor(s.length * 0.8));
  if (probeLen < 24) return false;
  return c.startsWith(s.slice(0, probeLen));
}
