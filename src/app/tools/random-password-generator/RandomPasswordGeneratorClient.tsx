"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ToolPageLayout from "../../../components/ToolPageLayout";
import { useOptionalToolConfig } from "../../../components/ToolConfigProvider";

type Settings = {
  length: number;
  count: number;
  lowercase: boolean;
  uppercase: boolean;
  digits: boolean;
  symbols: boolean;
  customChars: string;
  excludeChars: string;
  excludeAmbiguous: boolean;
  saveHistory: boolean;
};

type GeneratedPassword = {
  password: string;
  // log10(charset size ^ length). Kept in log space because the value overflows doubles for long passwords.
  log10SearchSpace: number;
};

type HistoryItem = {
  id: string;
  password: string;
  createdAt: number;
};

const STORAGE_SETTINGS_KEY = "atools.random-password-generator.settings.v2";
// Settings saved before the default count changed from 10 to 1. Read once for migration, then dropped.
const LEGACY_STORAGE_SETTINGS_KEY = "atools.random-password-generator.settings.v1";
const LEGACY_DEFAULT_COUNT = 10;
const STORAGE_HISTORY_KEY = "atools.random-password-generator.history.v1";
const MAX_HISTORY_ITEMS = 500;
const COPY_FEEDBACK_MS = 2000;

const LOWERCASE = "abcdefghijklmnopqrstuvwxyz";
const UPPERCASE = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const DIGITS = "0123456789";
const SYMBOLS = "!@#$%^&*()-_=+[]{};:,.<>/?~`|\\'\"";
const AMBIGUOUS = "O0Il1";

const DEFAULT_SETTINGS: Settings = {
  length: 16,
  count: 1,
  lowercase: true,
  uppercase: true,
  digits: true,
  symbols: false,
  customChars: "",
  excludeChars: "",
  excludeAmbiguous: true,
  saveHistory: true,
};

const clampInt = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.trunc(value)));

const ERR_EMPTY_CHARSET = "ERR_EMPTY_CHARSET";
const ERR_CHARSET_TOO_LARGE = "ERR_CHARSET_TOO_LARGE";
const ERR_NO_AVAILABLE_CHARS = "ERR_NO_AVAILABLE_CHARS";
const ERR_COPY_FAILED = "ERR_COPY_FAILED";

const randomUint32 = () => {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0]!;
};

const randomIndex = (maxExclusive: number) => {
  if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) {
    throw new Error(ERR_EMPTY_CHARSET);
  }
  if (maxExclusive > 2 ** 32) {
    throw new Error(ERR_CHARSET_TOO_LARGE);
  }

  const range = maxExclusive;
  const maxUnbiased = Math.floor((2 ** 32) / range) * range;
  while (true) {
    const x = randomUint32();
    if (x < maxUnbiased) return x % range;
  }
};

const toUniqueChars = (value: string) => Array.from(new Set([...value]));

const buildCharset = (settings: Settings) => {
  const pool: string[] = [];
  if (settings.lowercase) pool.push(LOWERCASE);
  if (settings.uppercase) pool.push(UPPERCASE);
  if (settings.digits) pool.push(DIGITS);
  if (settings.symbols) pool.push(SYMBOLS);
  if (settings.customChars.trim()) pool.push(settings.customChars);

  const candidates = toUniqueChars(pool.join(""));
  const exclude = new Set([
    ...toUniqueChars(settings.excludeChars),
    ...(settings.excludeAmbiguous ? [...AMBIGUOUS] : []),
  ]);
  const charset = candidates.filter((ch) => !exclude.has(ch));
  if (charset.length === 0) {
    throw new Error(ERR_NO_AVAILABLE_CHARS);
  }
  return charset;
};

const generatePassword = (length: number, charset: string[]) => {
  const chars: string[] = [];
  for (let i = 0; i < length; i += 1) {
    chars.push(charset[randomIndex(charset.length)]!);
  }
  return chars.join("");
};

const safeId = () => {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
};

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function formatTime(ts: number, locale: string) {
  try {
    return new Date(ts).toLocaleString(locale, { hour12: false });
  } catch {
    return new Date(ts).toISOString();
  }
}

// Crack time model: offline brute force against a fast hash at 10^10 guesses per second (the
// assumption zxcvbn uses). The attacker knows the length and charset and needs half of the
// search space on average.
const LOG10_GUESSES_PER_SECOND = 10;
const SECONDS_PER_YEAR = 365.25 * 24 * 60 * 60;

type DurationUnit = "second" | "minute" | "hour" | "day" | "year";

const SECONDS_PER_UNIT: Record<DurationUnit, number> = {
  second: 1,
  minute: 60,
  hour: 3600,
  day: 86400,
  year: SECONDS_PER_YEAR,
};
// Units below a year; each one is used up to the size of the next
const SUB_YEAR_UNITS: DurationUnit[] = ["second", "minute", "hour", "day"];
// Only used when the browser cannot format units through Intl
const UNIT_SHORT: Record<DurationUnit, string> = {
  second: "s",
  minute: "min",
  hour: "h",
  day: "d",
  year: "y",
};

const formatCount = (value: number, locale: string, unit?: DurationUnit) => {
  const digits = value < 100 ? { maximumFractionDigits: 1 } : { maximumSignificantDigits: 3 };
  const number = new Intl.NumberFormat(locale, digits).format(value);
  if (!unit) return number;
  try {
    return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long", ...digits }).format(
      value,
    );
  } catch {
    return `${number} ${UNIT_SHORT[unit]}`;
  }
};

// Turns a duration given as log10(seconds) into a localized string. Returns null when it is under a second.
const formatCrackDuration = (
  log10Seconds: number,
  ui: RandomPasswordGeneratorUi,
  locale: string,
): string | null => {
  if (log10Seconds < 0) return null;

  for (let i = 0; i < SUB_YEAR_UNITS.length; i += 1) {
    const unit = SUB_YEAR_UNITS[i]!;
    const limit = SECONDS_PER_UNIT[SUB_YEAR_UNITS[i + 1] ?? "year"];
    if (log10Seconds < Math.log10(limit)) {
      return formatCount(10 ** log10Seconds / SECONDS_PER_UNIT[unit], locale, unit);
    }
  }

  const log10Years = log10Seconds - Math.log10(SECONDS_PER_YEAR);
  const scales = ui.crackYearScales;
  const index = scales.reduce((found, item, i) => (log10Years >= item.exp ? i : found), -1);
  if (index < 0) return formatCount(10 ** log10Years, locale, "year");
  // A scale runs up to the next one; past the largest one switch to scientific notation
  const scale = scales[index]!;
  const upperExp = scales[index + 1]?.exp ?? scale.exp + 3;
  if (log10Years < upperExp) {
    return `${formatCount(10 ** (log10Years - scale.exp), locale)} ${scale.label}`;
  }
  let exp = Math.floor(log10Years);
  let mantissa = 10 ** (log10Years - exp);
  if (mantissa >= 9.95) {
    exp += 1;
    mantissa = 1;
  }
  return ui.crackSciYears.replace("{m}", formatCount(mantissa, locale)).replace("{e}", String(exp));
};

const writeClipboard = async (text: string) => {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Permission denied or not a secure context: fall through to the legacy path
    }
  }

  const activeElement = document.activeElement;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  document.body.removeChild(textarea);
  if (activeElement instanceof HTMLElement) activeElement.focus();
  if (!copied) throw new Error(ERR_COPY_FAILED);
};

const DEFAULT_UI = {
  length: "长度",
  count: "数量",
  charset: "字符集",
  lowercase: "小写字母 (a-z)",
  uppercase: "大写字母 (A-Z)",
  digits: "数字 (0-9)",
  symbols: "符号",
  customChars: "自定义字符",
  excludeChars: "排除字符",
  excludeAmbiguous: `排除易混淆字符（${AMBIGUOUS}）`,
  saveHistory: "自动保存到本地历史记录（localStorage）",
  generate: "生成",
  copyAll: "复制全部",
  clearResult: "清空结果",
  result: "生成结果",
  emptyResult: "点击“生成”开始",
  history: "历史记录",
  emptyHistory: "暂无历史记录",
  clearHistory: "清空历史",
  copy: "复制",
  copied: "已复制",
  copyFailed: "复制失败",
  remove: "删除",
  charsetSize: "字符集数量",
  charsetPreview: "预览",
  note: "提示：保存的密码存储在浏览器 localStorage；清除浏览器数据即可移除。",
  crackTimeValue: "预计破解：约 {value}",
  crackTimeInstant: "预计破解：瞬间",
  // Years from 10^exp are shown as "<value> <label>" (e.g. 3.2 万年) up to the next scale
  crackYearScales: [
    { exp: 4, label: "万年" },
    { exp: 8, label: "亿年" },
    { exp: 12, label: "万亿年" },
    { exp: 16, label: "亿亿年" },
  ],
  crackSciYears: "{m} × 10^{e} 年",
  crackNote:
    "预计破解时间按离线暴力破解估算：假设攻击者已知密码长度和字符集，每秒可尝试 10^10 次，平均需要遍历一半的搜索空间。",
  errCharsetConfigInvalid: "字符集配置有误",
  errGenerateFailed: "生成失败",
  errEmptyCharset: "字符集为空，无法生成密码",
  errCharsetTooLarge: "字符集过大，无法生成",
  errNoAvailableChars: "可用字符集为空：请至少选择一种字符集，或减少排除字符",
} as const;

type RandomPasswordGeneratorUi = typeof DEFAULT_UI;

type CopyState = "idle" | "copied" | "failed";

function CopyButton({
  state,
  label,
  copiedLabel,
  failedLabel,
  onClick,
  disabled,
  className,
}: {
  state: CopyState;
  label: string;
  copiedLabel: string;
  failedLabel: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-live="polite"
      className={`${className ?? ""} font-semibold transition disabled:opacity-50 disabled:hover:bg-transparent ${
        state === "failed"
          ? "bg-rose-50 text-rose-700"
          : state === "copied"
            ? "bg-emerald-50 text-emerald-700"
            : "text-slate-700 hover:bg-slate-100"
      }`}
    >
      {state === "failed" ? failedLabel : state === "copied" ? copiedLabel : label}
    </button>
  );
}

const readStoredSettings = (key: string): Settings | null => {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!isObjectRecord(parsed)) return null;

    return {
      length: typeof parsed.length === "number" ? parsed.length : DEFAULT_SETTINGS.length,
      count: typeof parsed.count === "number" ? parsed.count : DEFAULT_SETTINGS.count,
      lowercase:
        typeof parsed.lowercase === "boolean" ? parsed.lowercase : DEFAULT_SETTINGS.lowercase,
      uppercase:
        typeof parsed.uppercase === "boolean" ? parsed.uppercase : DEFAULT_SETTINGS.uppercase,
      digits: typeof parsed.digits === "boolean" ? parsed.digits : DEFAULT_SETTINGS.digits,
      symbols: typeof parsed.symbols === "boolean" ? parsed.symbols : DEFAULT_SETTINGS.symbols,
      customChars:
        typeof parsed.customChars === "string" ? parsed.customChars : DEFAULT_SETTINGS.customChars,
      excludeChars:
        typeof parsed.excludeChars === "string" ? parsed.excludeChars : DEFAULT_SETTINGS.excludeChars,
      excludeAmbiguous:
        typeof parsed.excludeAmbiguous === "boolean"
          ? parsed.excludeAmbiguous
          : DEFAULT_SETTINGS.excludeAmbiguous,
      saveHistory:
        typeof parsed.saveHistory === "boolean" ? parsed.saveHistory : DEFAULT_SETTINGS.saveHistory,
    };
  } catch {
    localStorage.removeItem(key);
    return null;
  }
};

export default function RandomPasswordGeneratorClient() {
  const config = useOptionalToolConfig("random-password-generator");
  const ui: RandomPasswordGeneratorUi = {
    ...DEFAULT_UI,
    ...((config?.ui ?? {}) as Partial<RandomPasswordGeneratorUi>),
  };
  const locale = config?.lang ?? "zh-CN";

  const localizeError = useCallback(
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : "";
      if (msg === ERR_EMPTY_CHARSET) return ui.errEmptyCharset;
      if (msg === ERR_CHARSET_TOO_LARGE) return ui.errCharsetTooLarge;
      if (msg === ERR_NO_AVAILABLE_CHARS) return ui.errNoAvailableChars;
      return err instanceof Error ? err.message : ui.errGenerateFailed;
    },
    [ui.errCharsetTooLarge, ui.errEmptyCharset, ui.errGenerateFailed, ui.errNoAvailableChars],
  );

  const [settings, setSettings] = useState<Settings>(() => {
    if (typeof window === "undefined") return DEFAULT_SETTINGS;
    const stored = readStoredSettings(STORAGE_SETTINGS_KEY);
    if (stored) return stored;

    const legacy = readStoredSettings(LEGACY_STORAGE_SETTINGS_KEY);
    if (!legacy) return DEFAULT_SETTINGS;
    // Only visitors who still have the old default move to the new one; a count they chose is kept
    return legacy.count === LEGACY_DEFAULT_COUNT
      ? { ...legacy, count: DEFAULT_SETTINGS.count }
      : legacy;
  });

  const {
    length,
    count,
    lowercase,
    uppercase,
    digits,
    symbols,
    customChars,
    excludeChars,
    excludeAmbiguous,
    saveHistory,
  } = settings;

  const [results, setResults] = useState<GeneratedPassword[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = localStorage.getItem(STORAGE_HISTORY_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];

      const cleaned: HistoryItem[] = [];
      for (const item of parsed) {
        if (!isObjectRecord(item)) continue;
        const password = typeof item.password === "string" ? item.password : null;
        const createdAt = typeof item.createdAt === "number" ? item.createdAt : null;
        const id = typeof item.id === "string" ? item.id : null;
        if (!password || createdAt === null || !id) continue;
        cleaned.push({ id, password, createdAt });
      }
      return cleaned.slice(0, MAX_HISTORY_ITEMS);
    } catch {
      localStorage.removeItem(STORAGE_HISTORY_KEY);
      return [];
    }
  });
  const [error, setError] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ key: string; state: CopyState } | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(settings));
  }, [settings]);

  useEffect(() => {
    localStorage.removeItem(LEGACY_STORAGE_SETTINGS_KEY);
  }, []);

  useEffect(() => {
    localStorage.setItem(STORAGE_HISTORY_KEY, JSON.stringify(history));
  }, [history]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const settingsForCharset = useMemo<Settings>(
    () => settings,
    [settings],
  );

  const charsetInfo = useMemo(() => {
    try {
      const charset = buildCharset(settingsForCharset);
      const preview = charset.slice(0, 120).join("");
      return { ok: true as const, size: charset.length, preview };
    } catch (e) {
      return {
        ok: false as const,
        size: 0,
        preview: "",
        message: e instanceof Error ? localizeError(e) : ui.errCharsetConfigInvalid,
      };
    }
  }, [localizeError, settingsForCharset, ui.errCharsetConfigInvalid]);

  const resultText = useMemo(() => results.map((item) => item.password).join("\n"), [results]);

  // Every password of a batch is drawn from the same charset, so they share one estimate
  const crackTimeText = (() => {
    if (results.length === 0) return null;
    const duration = formatCrackDuration(
      results[0]!.log10SearchSpace - Math.log10(2) - LOG10_GUESSES_PER_SECOND,
      ui,
      locale,
    );
    return duration ? ui.crackTimeValue.replace("{value}", duration) : ui.crackTimeInstant;
  })();

  const copyStateOf = (key: string): CopyState =>
    copyFeedback?.key === key ? copyFeedback.state : "idle";

  const generate = () => {
    setError(null);
    setCopyFeedback(null);
    try {
      const safeLength = clampInt(length, 1, 256);
      const safeCount = clampInt(count, 1, 200);

      const normalizedSettings: Settings = {
        ...settingsForCharset,
        length: safeLength,
        count: safeCount,
      };

      const charset = buildCharset(normalizedSettings);
      const log10SearchSpace = safeLength * Math.log10(charset.length);
      const next = Array.from({ length: safeCount }, () => ({
        password: generatePassword(safeLength, charset),
        log10SearchSpace,
      }));
      setResults(next);

      if (saveHistory) {
        const now = Date.now();
        const entries: HistoryItem[] = next.map((item) => ({
          id: safeId(),
          password: item.password,
          createdAt: now,
        }));
        setHistory((prev) => [...entries, ...prev].slice(0, MAX_HISTORY_ITEMS));
      }
    } catch (e) {
      setResults([]);
      setError(localizeError(e));
    }
  };

  const copyText = async (key: string, text: string) => {
    let state: CopyState = "copied";
    try {
      await writeClipboard(text);
    } catch {
      state = "failed";
    }
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    setCopyFeedback({ key, state });
    copyTimerRef.current = window.setTimeout(() => setCopyFeedback(null), COPY_FEEDBACK_MS);
  };

  const clearResult = () => {
    setResults([]);
    setError(null);
    setCopyFeedback(null);
  };

  const clearHistory = () => {
    setHistory([]);
    localStorage.removeItem(STORAGE_HISTORY_KEY);
  };

  const removeHistoryItem = (id: string) => {
    setHistory((prev) => prev.filter((item) => item.id !== id));
  };

  return (
    <ToolPageLayout toolSlug="random-password-generator" maxWidthClassName="max-w-5xl">
      <div className="mt-8 grid gap-6 md:grid-cols-2">
        <div className="glass-card rounded-3xl p-6 shadow-2xl ring-1 ring-black/5">
          <div className="text-sm font-semibold text-slate-900">{ui.charset}</div>

          <div className="mt-4 grid grid-cols-2 gap-3">
            <label className="block">
              <div className="text-xs text-slate-500">
                {ui.length} (1~256)
              </div>
              <input
                type="number"
                min={1}
                max={256}
                value={length}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, length: Number(e.target.value) }))
                }
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-400/30"
              />
            </label>

            <label className="block">
              <div className="text-xs text-slate-500">
                {ui.count} (1~200)
              </div>
              <input
                type="number"
                min={1}
                max={200}
                value={count}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, count: Number(e.target.value) }))
                }
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-400/30"
              />
            </label>
          </div>

          <div className="mt-4 grid gap-2">
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={lowercase}
                onChange={(e) => setSettings((prev) => ({ ...prev, lowercase: e.target.checked }))}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              {ui.lowercase}
            </label>

            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={uppercase}
                onChange={(e) => setSettings((prev) => ({ ...prev, uppercase: e.target.checked }))}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              {ui.uppercase}
            </label>

            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={digits}
                onChange={(e) => setSettings((prev) => ({ ...prev, digits: e.target.checked }))}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              {ui.digits}
            </label>

            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={symbols}
                onChange={(e) => setSettings((prev) => ({ ...prev, symbols: e.target.checked }))}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              {ui.symbols}
            </label>
          </div>

          <div className="mt-4 grid gap-3">
            <label className="block">
              <div className="text-xs text-slate-500">{ui.customChars}</div>
              <input
                type="text"
                value={customChars}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, customChars: e.target.value }))
                }
                placeholder="e.g. _-@"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-400/30"
              />
            </label>

            <label className="block">
              <div className="text-xs text-slate-500">{ui.excludeChars}</div>
              <input
                type="text"
                value={excludeChars}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, excludeChars: e.target.value }))
                }
                placeholder={AMBIGUOUS}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-400/30"
              />
            </label>

            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={excludeAmbiguous}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, excludeAmbiguous: e.target.checked }))
                }
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              {ui.excludeAmbiguous}
            </label>

            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={saveHistory}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, saveHistory: e.target.checked }))
                }
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              {ui.saveHistory}
            </label>
          </div>

          <div className="mt-4 rounded-2xl bg-white/60 p-4 ring-1 ring-black/5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-slate-600">
                {ui.charsetSize}:{" "}
                <span className="font-semibold text-slate-900">
                  {charsetInfo.ok ? charsetInfo.size.toLocaleString() : "-"}
                </span>
              </div>
              <div className="text-xs text-slate-500">{ui.charsetPreview}</div>
            </div>
            <div className="mt-2 font-mono text-xs text-slate-700 break-all">
              {charsetInfo.ok ? charsetInfo.preview : charsetInfo.message}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={generate}
              className="rounded-2xl bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white shadow-lg shadow-blue-500/30 transition hover:bg-blue-700 active:scale-[0.99]"
            >
              {ui.generate}
            </button>
            <CopyButton
              state={copyStateOf("all")}
              label={ui.copyAll}
              copiedLabel={ui.copied}
              failedLabel={ui.copyFailed}
              onClick={() => copyText("all", resultText)}
              disabled={results.length === 0}
              className="rounded-2xl px-5 py-2.5 text-sm active:scale-[0.99]"
            />
            <button
              type="button"
              onClick={clearResult}
              className="rounded-2xl px-5 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 active:scale-[0.99]"
            >
              {ui.clearResult}
            </button>
          </div>

          {error && (
            <p className="mt-3 text-xs text-rose-600" aria-live="polite">
              {error}
            </p>
          )}

          <p className="mt-4 text-xs text-slate-500">{ui.note}</p>
        </div>

        <div className="glass-card rounded-3xl p-6 shadow-2xl ring-1 ring-black/5">
          <div className="flex items-center justify-between gap-3">
            <div className="text-sm font-semibold text-slate-900">{ui.result}</div>
            <CopyButton
              state={copyStateOf("all")}
              label={ui.copyAll}
              copiedLabel={ui.copied}
              failedLabel={ui.copyFailed}
              onClick={() => copyText("all", resultText)}
              disabled={results.length === 0}
              className="rounded-xl px-3 py-1.5 text-xs"
            />
          </div>

          <div className="mt-3">
            <textarea
              value={resultText}
              readOnly
              placeholder={ui.emptyResult}
              rows={10}
              className="w-full rounded-2xl border border-slate-200 bg-white/80 px-3 py-2 font-mono text-sm text-slate-900 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-400/30"
            />
          </div>

          {results.length > 0 && (
            <div className="mt-4 space-y-2">
              {results.map((item, idx) => (
                <div
                  key={`${idx}-${item.password}`}
                  className="flex items-center justify-between gap-3 rounded-2xl bg-white/70 px-3 py-2 ring-1 ring-black/5"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-sm text-slate-900 break-all">{item.password}</div>
                    <div className="mt-1 text-xs text-slate-500">{crackTimeText}</div>
                  </div>
                  <CopyButton
                    state={copyStateOf(`result:${idx}`)}
                    label={ui.copy}
                    copiedLabel={ui.copied}
                    failedLabel={ui.copyFailed}
                    onClick={() => copyText(`result:${idx}`, item.password)}
                    className="shrink-0 rounded-xl px-3 py-1.5 text-xs"
                  />
                </div>
              ))}
            </div>
          )}

          {results.length > 0 && (
            <p className="mt-3 text-xs text-slate-500">{ui.crackNote}</p>
          )}
        </div>
      </div>

      <div className="glass-card mt-6 rounded-3xl p-6 shadow-2xl ring-1 ring-black/5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm font-semibold text-slate-900">
            {ui.history}{" "}
            <span className="text-xs font-normal text-slate-500">
              ({history.length.toLocaleString()})
            </span>
          </div>
          <button
            type="button"
            onClick={clearHistory}
            disabled={history.length === 0}
            className="rounded-xl px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100 disabled:opacity-50 disabled:hover:bg-transparent"
          >
            {ui.clearHistory}
          </button>
        </div>

        <div className="mt-4 space-y-2">
          {history.length === 0 ? (
            <div className="text-sm text-slate-500">{ui.emptyHistory}</div>
          ) : (
            history.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-3 rounded-2xl bg-white/70 px-3 py-2 ring-1 ring-black/5"
              >
                <div className="min-w-0">
                  <div className="font-mono text-sm text-slate-900 break-all">
                    {item.password}
                  </div>
                  <div className="mt-1 text-xs text-slate-500">
                    {formatTime(item.createdAt, locale)}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <CopyButton
                    state={copyStateOf(`history:${item.id}`)}
                    label={ui.copy}
                    copiedLabel={ui.copied}
                    failedLabel={ui.copyFailed}
                    onClick={() => copyText(`history:${item.id}`, item.password)}
                    className="rounded-xl px-3 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => removeHistoryItem(item.id)}
                    className="rounded-xl px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-100"
                  >
                    {ui.remove}
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </ToolPageLayout>
  );
}
