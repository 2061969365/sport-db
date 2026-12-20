// GitHub 即数据库：Contents API 读写 + CSV + 三工具的数据层。
// 口径与旧 worker.js 一致：分项（跑步/骑行/步行…）、距离加权配速、CRLF 保留、sha 冲突重试。
import type { Env } from "./env";
import { analyzeRunDecoupling, formatKmSplitsBlock } from "./coachload.ts";

export const RUN_TYPES = ["outdoor_running", "indoor_running", "outdoor_run_class"];

export const WORKOUT_TYPES = [
  "outdoor_running", "indoor_running", "outdoor_run_class",
  "outdoor_riding", "indoor_riding", "outdoor_walking",
  "pool_swimming", "free_training", "rope_skipping",
];

/** 规范 28 列（新年文件建表用，与 import_mi 同序）。 */
export const WORKOUT_COLS = [
  "id", "date", "start_utc", "start_beijing", "end_utc", "end_beijing",
  "type", "category", "distance_m", "duration_s", "avg_pace_s", "max_pace_s",
  "avg_speed", "max_speed", "avg_hr", "max_hr", "min_hr", "calories",
  "steps", "cadence", "avg_stride", "total_climbing",
  "uid_hash", "sid_hash", "has_track", "source", "confidence", "value_json",
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function checkDates(args: { date_from?: string; date_to?: string }): string | null {
  for (const k of ["date_from", "date_to"] as const) {
    const v = args[k];
    if (v && !DATE_RE.test(v)) {
      return `日期格式不对（${k}=${v}），必须用 YYYY-MM-DD，例如 2026-10-01。请修正后重调，不要编造结果。`;
    }
  }
  return null;
}
export const EDITABLE_FIELDS = [
  "distance_m", "duration_s", "avg_pace_s", "avg_hr",
  "max_hr", "min_hr", "calories", "steps", "cadence", "type",
];

export type Row = Record<string, string> & { _year: string };

/** DO SQLite 标签函数最小形态（Think 的 this.sql 直接传进来，bind 好）。 */
export type SqlTag = (
  strings: TemplateStringsArray | string,
  ...values: unknown[]
) => Array<Record<string, unknown>>;

// 当年活跃文件 5 分钟缓存（所有写路径与 pollMiSync 都会主动清缓存）；历史年份 CSV 缓存 24 小时。
const CACHE_TTL_MS = 5 * 60_000;
const PAST_YEAR_CACHE_TTL_MS = 24 * 3600_000;
// 远端内容/sha 完全未变时，24 小时内不再重复向 DO SQLite 写大文本行（省 rows_written 配额）。
const SQLITE_REWRITE_GAP_MS = 24 * 3600_000;
const verifiedAtBySql = new WeakMap<object, Map<string, number>>();

function cacheTtlForPath(path: string): number {
  const m = /^data\/(?:workouts|daily|series)\/(\d{4})\.csv$/.exec(path);
  if (m && Number(m[1]) < new Date().getUTCFullYear()) return PAST_YEAR_CACHE_TTL_MS;
  return CACHE_TTL_MS;
}

function getMemVerifiedAt(sql: SqlTag | undefined, path: string): number {
  if (!sql) return 0;
  return verifiedAtBySql.get(sql as unknown as object)?.get(path) || 0;
}

function setMemVerifiedAt(sql: SqlTag | undefined, path: string, at: number): void {
  if (!sql) return;
  const key = sql as unknown as object;
  let m = verifiedAtBySql.get(key);
  if (!m) {
    m = new Map<string, number>();
    verifiedAtBySql.set(key, m);
  }
  if (at > 0) m.set(path, at);
  else m.delete(path);
}

function ensureCache(sql?: SqlTag): void {
  if (!sql) return;
  sql`CREATE TABLE IF NOT EXISTS csv_cache (path TEXT PRIMARY KEY, text TEXT, sha TEXT, updated_at INTEGER)`;
}

/** 读年文件：缓存命中直接用，否则 Contents API 拉取；若远端 sha/内容未变则跳过重复写 SQLite。
 *  注意：写路径（update）必须用 ghGetFile 拿新鲜 sha，不能吃缓存。 */
async function cachedGetFile(
  env: Env, sql: SqlTag | undefined, path: string,
): Promise<{ text: string; sha: string } | null> {
  const ttl = cacheTtlForPath(path);
  let stale: { text: string; sha: string; updatedAt: number } | null = null;
  if (sql) {
    try {
      ensureCache(sql);
      const hit = sql`SELECT text, sha, updated_at FROM csv_cache WHERE path = ${path}` as
        { text: string; sha: string; updated_at: number }[];
      if (hit.length) {
        const hitAt = Number(hit[0].updated_at) || 0;
        const freshAt = Math.max(hitAt, getMemVerifiedAt(sql, path));
        stale = { text: hit[0].text, sha: hit[0].sha || "", updatedAt: hitAt };
        if (Date.now() - freshAt < ttl) {
          // 空文本 = 之前确认过 404（CSV 不可能真空）。
          return hit[0].text ? { text: stale.text, sha: stale.sha } : null;
        }
      }
    } catch { /* 缓存坏了就当 miss */ }
  }

  const r = await ghGetFileResult(env, path);
  const now = Date.now();
  if (r.kind === "ok") {
    if (sql) {
      const unchanged = Boolean(
        stale
        && stale.text === r.text
        && stale.sha === r.sha
        && now - stale.updatedAt < SQLITE_REWRITE_GAP_MS,
      );
      if (unchanged) {
        setMemVerifiedAt(sql, path, now);
      } else {
        try {
          ensureCache(sql);
          sql`INSERT OR REPLACE INTO csv_cache(path, text, sha, updated_at) VALUES (${path}, ${r.text}, ${r.sha}, ${now})`;
          setMemVerifiedAt(sql, path, 0);
        } catch { /* 缓存写失败不影响主流程 */ }
      }
    }
    return { text: r.text, sha: r.sha };
  }
  if (r.kind === "missing") {
    // 只有确认 404 才写空文本负缓存。DNS/TLS/超时/5xx 绝不能走这里，
    // 否则整整一年的数据会静默“消失”（快照/统计全错）。
    if (sql) {
      const unchanged404 = Boolean(
        stale
        && stale.text === ""
        && stale.sha === ""
        && now - stale.updatedAt < SQLITE_REWRITE_GAP_MS,
      );
      if (unchanged404) {
        setMemVerifiedAt(sql, path, now);
      } else {
        try {
          ensureCache(sql);
          sql`INSERT OR REPLACE INTO csv_cache(path, text, sha, updated_at) VALUES (${path}, ${""}, ${""}, ${now})`;
          setMemVerifiedAt(sql, path, 0);
        } catch { /* 忽略 */ }
      }
    }
    return null;
  }

  console.error("[gh-cache-read-fail]", path, r.message.slice(0, 120));
  // 网络/鉴权失败：有旧缓存就吃 stale（忽略 TTL），没有才抛错——绝不返回空文本。
  if (stale) return stale.text ? { text: stale.text, sha: stale.sha } : null;
  throw new Error(r.message.startsWith("GitHub读") ? r.message : `GitHub读 ${path} 失败：${r.message}`);
}

function invalidateCache(sql: SqlTag | undefined, path: string): void {
  if (!sql) return;
  setMemVerifiedAt(sql, path, 0);
  try {
    sql`DELETE FROM csv_cache WHERE path = ${path}`;
  } catch { /* 忽略 */ }
}

/** 清空所有运动/日报 CSV 缓存（用于 Actions 同步完成后强制读最新数据）。 */
export function invalidateAllDataCache(sql?: SqlTag): void {
  if (!sql) return;
  verifiedAtBySql.delete(sql as unknown as object);
  try {
    sql`DELETE FROM csv_cache WHERE path LIKE 'data/workouts/%' OR path LIKE 'data/daily/%'`;
  } catch { /* 忽略 */ }
}

export function num(v: unknown): number {
  const n = parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : 0;
}

export function parseCSV(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], cur = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; }
        else inQ = false;
      } else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cur); cur = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else cur += c;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  if (!rows.length) return [];
  const head = rows[0];
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

function utf8ToB64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 8192)));
  }
  return btoa(bin);
}

function b64ToUtf8(b64: string): string {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function ghHeaders(env: Env): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "sport-db-agent/2.0",
  };
  if (env.GH_PAT) h.Authorization = `Bearer ${env.GH_PAT}`;
  return h;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 429/5xx 重试一次（1s 退避）；404/401/403 直接按原语义处理，不重试。 */
async function ghFetch(input: string, init?: RequestInit): Promise<Response> {
  const r = await fetch(input, init);
  if ((r.status === 429 || r.status >= 500) && (init?.method || "GET") !== "GET") {
    // 写请求不自动重试（避免 double-write），抛给调用方处理
    return r;
  }
  if (r.status === 429 || r.status >= 500) {
    await sleep(1000);
    return fetch(input, init);
  }
  return r;
}

/** 读请求的三种结果：成功 / 确认 404 / 网络或鉴权失败（不能当 404）。 */
type GhReadResult =
  | { kind: "ok"; text: string; sha: string }
  | { kind: "missing" }
  | { kind: "error"; message: string };

function errText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 160);
}

/** raw 回退：只有 404 才算 missing，fetch 抛错/5xx 一律 error。 */
async function fetchTextResult(env: Env, path: string): Promise<GhReadResult> {
  try {
    const r = await fetch(`https://raw.githubusercontent.com/${env.REPO}/main/${path}`);
    if (r.status === 404) return { kind: "missing" };
    if (!r.ok) return { kind: "error", message: `GitHub读 ${path} 失败 ${r.status}` };
    return { kind: "ok", text: await r.text(), sha: "" };
  } catch (e) {
    return { kind: "error", message: `GitHub读 ${path} 网络异常：${errText(e)}` };
  }
}

/** 内部读：区分“确认不存在”和“读失败”，供负缓存判断用。 */
async function ghGetFileResult(env: Env, path: string): Promise<GhReadResult> {
  if (env.GH_PAT) {
    try {
      const r = await ghFetch(`https://api.github.com/repos/${env.REPO}/contents/${path}?ref=main`, {
        headers: ghHeaders(env),
      });
      if (r.status === 404) return { kind: "missing" };
      if (r.status === 401 || r.status === 403) {
        return { kind: "error", message: `GitHub读 ${path} 鉴权失败 ${r.status}（PAT 过期或权限不足）` };
      }
      if (!r.ok) return { kind: "error", message: `GitHub读 ${path} 失败 ${r.status}` };
      const j = (await r.json()) as { type?: string; content?: string; sha?: string };
      if (j.type !== "file" || !j.content) return { kind: "missing" };
      return { kind: "ok", text: b64ToUtf8(j.content), sha: j.sha ?? "" };
    } catch (e) {
      // API 请求本身抛错（DNS/TLS/超时/JSON 坏）：再试 raw，raw 也失败才算网络错误。
      const raw = await fetchTextResult(env, path);
      if (raw.kind !== "error") return raw;
      return { kind: "error", message: `GitHub读 ${path} 网络异常：${errText(e)}` };
    }
  }
  return fetchTextResult(env, path);
}

/** 读文件：{text, sha}；确认不存在返回 null，网络/鉴权失败抛 "GitHub读…" 错误。
 *  无 GH_PAT 退回 raw。 */
export async function ghGetFile(env: Env, path: string): Promise<{ text: string; sha: string } | null> {
  const r = await ghGetFileResult(env, path);
  if (r.kind === "ok") return { text: r.text, sha: r.sha };
  if (r.kind === "missing") return null;
  throw new Error(r.message);
}

/** 二进制直传（如 TG 原图）：base64 + PUT，返回短 sha。 */
export async function putBinaryFile(env: Env, path: string, bytes: ArrayBuffer, message: string): Promise<string> {
  if (!env.GH_PAT) throw new Error("未配 GH_PAT，写库不可用");
  const u8 = new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i += 8192) {
    bin += String.fromCharCode.apply(null, Array.from(u8.subarray(i, i + 8192)));
  }
  const r = await ghFetch(`https://api.github.com/repos/${env.REPO}/contents/${path}`, {
    method: "PUT",
    headers: ghHeaders(env),
    body: JSON.stringify({ message, content: btoa(bin), branch: "main" }),
  });
  if (r.status === 401 || r.status === 403) {
    throw new Error(`GitHub写 ${path} 鉴权失败 ${r.status}（PAT 过期或权限不足）`);
  }
  if (!r.ok) throw new Error(`GitHub写 ${path} 失败 ${r.status}`);
  const j = (await r.json()) as { content?: { sha?: string } };
  return j.content?.sha?.slice(0, 7) ?? "";
}

/** 写文件：需 sha（新建传空）。sha 过期抛 Conflict 错误。 */
export async function ghPutFile(env: Env, path: string, text: string, sha: string, message: string): Promise<string> {
  if (!env.GH_PAT) throw new Error("未配 GH_PAT，写库不可用");
  const body: Record<string, string> = { message, content: utf8ToB64(text), branch: "main" };
  if (sha) body.sha = sha;
  const r = await ghFetch(`https://api.github.com/repos/${env.REPO}/contents/${path}`, {
    method: "PUT",
    headers: ghHeaders(env),
    body: JSON.stringify(body),
  });
  if (r.status === 401 || r.status === 403) {
    throw new Error(`GitHub写 ${path} 鉴权失败 ${r.status}（PAT 过期或权限不足）`);
  }
  if (r.status === 409 || r.status === 422) {
    const t = await r.text();
    throw new Error(`Conflict:${t.slice(0, 160)}`);
  }
  if (!r.ok) throw new Error(`GitHub写 ${path} 失败 ${r.status}`);
  const j = (await r.json()) as { content?: { sha?: string } };
  return j.content?.sha ?? "";
}

/** 工具语料：读全 data/workouts/*.csv。
 * 直接并行拉近 6 年文件（不存在的 404 跳过），不依赖目录列举接口——
 * 未鉴权时列举易被限流，曾导致回退只读两年（rows=454 的教训）。
 * 有 sql 时走 DO 缓存（60s TTL），同 turn 多工具只拉一次。 */
export async function loadWorkouts(env: Env, sql?: SqlTag): Promise<Row[]> {
  const y = new Date().getUTCFullYear();
  const years = [y - 5, y - 4, y - 3, y - 2, y - 1, y];
  const got = await Promise.all(
    years.map(async (year) => {
      // 读失败（网络/鉴权）必须向上抛，不能当成空文件——否则整年数据会静默消失。
      const g = await cachedGetFile(env, sql, `data/workouts/${year}.csv`);
      return { year, text: g?.text ?? "" };
    }),
  );
  const out: Row[] = [];
  for (const { year, text } of got) {
    if (!text) continue;
    for (const r of parseCSV(text)) out.push({ ...r, _year: String(year) });
  }
  return out;
}

/**
 * 设备日报摘要（睡眠、静息心率）。
 *
 * data/daily/YYYY.csv 是"一天多行、key 区分指标"的结构：
 *   date,tag,key,...,value_json
 * 睡眠在 tag=daily_report key=sleep 的 value_json.segment_details[].duration（分钟）；
 * 静息心率在 key=heart_rate 的 value_json.avg_rhr。
 * 没有数据就返回 null，让模型说"没有"，而不是瞎猜。
 */
export async function loadDailySummary(
  env: Env, sql?: SqlTag, now = Date.now(),
): Promise<{
  sleepDate?: string; sleepMin?: number; sleepScore?: number;
  sleep7AvgMin?: number; sleepDays7?: number;
  rhrLast?: number; rhr7Avg?: number; rhrDate?: string;
  stepsDate?: string; stepsLast?: number; steps7Avg?: number;
  caloriesDate?: string; caloriesLast?: number;
  hrDayDate?: string; hrDayAvg?: number;
  stressDate?: string; stressLast?: number;
  weightDate?: string; weightLast?: number; bmiLast?: number; weightDeltaKg?: number;
} | null> {
  const today = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
  const year = Number(today.slice(0, 4));
  const paths = today.slice(5) <= "01-07"
    ? [`data/daily/${year - 1}.csv`, `data/daily/${year}.csv`]
    : [`data/daily/${year}.csv`];
  const files = await Promise.all(
    paths.map((p) => cachedGetFile(env, sql, p).catch(() => null)),
  );
  const csvTexts = files.map((g) => g?.text || "").filter(Boolean);
  if (!csvTexts.length) return null;

  const sleeps = new Map<string, { min: number; score: number }>();
  const rhrs = new Map<string, number>();
  const steps = new Map<string, number>();
  const cals = new Map<string, number>();
  const dayHr = new Map<string, number>();
  const stress = new Map<string, number>();
  const weights = new Map<string, { kg: number; bmi?: number }>();
  for (const text of csvTexts) {
    for (const r of parseCSV(text)) {
    const date = r.date || "";
    if (!date || date > today) continue;
    if (r.tag !== "daily_report") continue;
    let v: Record<string, unknown>;
    try { v = JSON.parse(r.value_json || "{}"); } catch { continue; }
    if (r.key === "sleep") {
      const segs = Array.isArray(v.segment_details) ? v.segment_details as Record<string, unknown>[] : [];
      const min = segs.reduce((a, s) => a + (Number(s.duration) || 0), 0);
      if (min > 0) sleeps.set(date, { min, score: Number(v.sleep_score) || 0 });
    } else if (r.key === "heart_rate") {
      const v2 = Number(v.avg_rhr);
      if (v2 > 0) rhrs.set(date, v2);
      const ah = Number(v.avg_hr);
      if (ah > 0) dayHr.set(date, ah);
    } else if (r.key === "steps") {
      const n = Number(v.steps);
      if (n > 0) steps.set(date, n);
    } else if (r.key === "calories") {
      const n = Number(v.calories);
      if (n > 0) cals.set(date, n);
    } else if (r.key === "stress") {
      const n = Number(v.avg_stress);
      if (n > 0) stress.set(date, n);
    } else if (r.key === "weight") {
      const kg = Number(v.weight);
      const bmi = Number(v.bmi);
      if (kg >= 25 && kg <= 250) {
        weights.set(date, { kg, ...(bmi >= 10 && bmi <= 60 ? { bmi } : {}) });
      }
    }
    }
  }
  if (!sleeps.size && !rhrs.size && !steps.size && !cals.size && !dayHr.size && !stress.size && !weights.size) return null;

  const pick = <T>(m: Map<string, T>): [string, T] | null => {
    const keys = [...m.keys()].sort();
    return keys.length ? [keys[keys.length - 1], m.get(keys[keys.length - 1]) as T] : null;
  };
  const avgOf = <T,>(m: Map<string, T>, pickFn: (v: T) => number, days: number): number | undefined => {
    const keys = [...m.keys()].sort().filter((d) => d >= shiftDate(today, -days + 1) && d <= today);
    const vals = keys.map((d) => pickFn(m.get(d) as T)).filter((n) => Number.isFinite(n) && n > 0);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : undefined;
  };
  const lastSleep = pick(sleeps);
  const lastRhr = pick(rhrs);
  const lastSteps = pick(steps);
  const lastCals = pick(cals);
  const lastHr = pick(dayHr);
  const lastStress = pick(stress);
  const lastWeight = pick(weights);
  let weightDeltaKg: number | undefined;
  if (lastWeight && weights.size >= 2) {
    const wKeys = [...weights.keys()].sort();
    const first = weights.get(wKeys[0]);
    if (first && wKeys[0] !== lastWeight[0]) {
      weightDeltaKg = Math.round((lastWeight[1].kg - first.kg) * 10) / 10;
    }
  }
  const sleepDays7 = [...sleeps.keys()].filter((d) => d >= shiftDate(today, -6) && d <= today).length;
  return {
    sleepDate: lastSleep?.[0],
    sleepMin: lastSleep?.[1].min,
    sleepScore: lastSleep?.[1].score || undefined,
    sleep7AvgMin: avgOf(sleeps, (v) => v.min, 7),
    sleepDays7,
    rhrLast: lastRhr?.[1],
    rhr7Avg: avgOf(rhrs, (v) => v, 7),
    rhrDate: lastRhr?.[0],
    stepsDate: lastSteps?.[0],
    stepsLast: lastSteps?.[1],
    steps7Avg: avgOf(steps, (v) => v, 7),
    caloriesDate: lastCals?.[0],
    caloriesLast: lastCals?.[1],
    hrDayDate: lastHr?.[0],
    hrDayAvg: lastHr?.[1],
    stressDate: lastStress?.[0],
    stressLast: lastStress?.[1],
    weightDate: lastWeight?.[0],
    weightLast: lastWeight?.[1].kg,
    bmiLast: lastWeight?.[1].bmi,
    weightDeltaKg,
  };
}

/** 日期字符串前后挪动（北京时间语义，避免 UTC 跨日）。 */
function shiftDate(dateStr: string, days: number): string {
  return new Date(Date.parse(`${dateStr}T12:00:00+08:00`) + days * 864e5).toISOString().slice(0, 10);
}

export function grpOf(t: string): string {
  if (RUN_TYPES.includes(t)) return "跑步";
  if (t.includes("riding")) return "骑行";
  if (t.includes("walk")) return "步行";
  if (t.includes("swim")) return "游泳";
  if (t.includes("skip")) return "跳绳";
  return "综合训练";
}

export function fmtPace(secPerKm: number): string {
  const rounded = Math.round(secPerKm);
  return `${Math.floor(rounded / 60)}'${String(rounded % 60).padStart(2, "0")}”/km`;
}

function bjToday(): string {
  return new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 10);
}

/** 近 30 天画像（分项口径），拼进 system prompt。 */
export function buildProfile(all: Row[], days = 30): string {
  const cut = bjToday();
  const since = new Date(Date.parse(cut) - 29 * 864e5).toISOString().slice(0, 10);
  void days;
  const recent = all.filter((r) => (r.date || "") >= since);
  const byGrp: Record<string, Row[]> = {};
  const act = new Set<string>();
  let last: Row | null = null;
  for (const r of recent) {
    const g = grpOf(r.type || "");
    (byGrp[g] ??= []).push(r);
    if (r.date) act.add(r.date);
    if (!last || Number(r.start_utc) > Number(last.start_utc)) last = r;
  }
  const lines = [`近30天共运动${recent.length}次，活跃${act.size}天（今天${cut}）。`];
  const runs = byGrp["跑步"] ?? [];
  if (runs.length) {
    const pd = runs.reduce((a, w) => a + num(w.distance_m), 0);
    const pt = runs.reduce((a, w) => a + num(w.duration_s), 0);
    const hrs = runs.map((w) => num(w.avg_hr)).filter((x) => x);
    let seg = `跑步${runs.length}次共${(pd / 1000).toFixed(1)}km`;
    if (pd > 0 && pt > 0) seg += `，均配速${fmtPace(pt / (pd / 1000))}`;
    if (hrs.length) seg += `，均心率${Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length)}bpm`;
    lines.push(seg + "。");
  }
  for (const name of ["骑行", "步行", "游泳", "跳绳", "综合训练"]) {
    const rs = byGrp[name] ?? [];
    if (rs.length) {
      lines.push(`${name}${rs.length}次共${(rs.reduce((a, w) => a + num(w.distance_m), 0) / 1000).toFixed(1)}km。`);
    }
  }
  if (last) {
    lines.push(`最近一次：${last.date} ${grpOf(last.type || "")} ${(num(last.distance_m) / 1000).toFixed(2)}km 用时 ${Math.round(num(last.duration_s) / 60)}min。`);
  }
  return lines.join("\n");
}

/** 心率区间字段（value_json 里，单位秒）。 */
const HR_ZONE_KEYS = [
  "hrm_warm_up_duration", "hrm_fat_burning_duration", "hrm_aerobic_duration",
  "hrm_anaerobic_duration", "hrm_extreme_duration",
] as const;

const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const fmtPct = (n: number): string => String(round1(n));
const ZERO_ZONES = { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 };

/** P1 4.2：单场五区间分钟数（value_json 里秒 → 分钟，1 位小数；解析失败全 0）。 */
export function workoutZoneMinutes(
  row: Record<string, string>,
): { z1: number; z2: number; z3: number; z4: number; z5: number } {
  let v: unknown;
  try { v = JSON.parse(row.value_json || "{}"); } catch { return { ...ZERO_ZONES }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ...ZERO_ZONES };
  const o = v as Record<string, unknown>;
  const m = HR_ZONE_KEYS.map((k) => {
    const sec = Number(o[k]);
    return Number.isFinite(sec) && sec > 0 ? round1(sec / 60) : 0;
  });
  return { z1: m[0], z2: m[1], z3: m[2], z4: m[3], z5: m[4] };
}

/** P1 4.2：多场合计区间分钟与占比（空数据全 0，不会 NaN）。 */
export function zoneTotals(rows: Record<string, string>[]): { minutes: number[]; pct: number[] } {
  const minutes = [0, 0, 0, 0, 0];
  for (const r of rows) {
    const z = workoutZoneMinutes(r);
    minutes[0] += z.z1; minutes[1] += z.z2; minutes[2] += z.z3;
    minutes[3] += z.z4; minutes[4] += z.z5;
  }
  const mins = minutes.map((m) => round1(m));
  const total = mins.reduce((a, b) => a + b, 0);
  const pct = mins.map((m) => (total > 0 ? round1((m / total) * 100) : 0));
  return { minutes: mins, pct };
}

/** 北京日期（优先 start_utc；没有就用 date 列，本身已是北京日期）。 */
function rowBjDate(row: Record<string, string>): string {
  const t = Number(row.start_utc);
  if (Number.isFinite(t) && t > 0) {
    return new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 10);
  }
  const d = String(row.date || "");
  return DATE_RE.test(d) ? d : "";
}

/** P1 4.1 数据部分：Edwards TRIMP + ACWR + 单调性/应变（纯函数，不读网络）。
 *  TRIMP = z1*1 + z2*2 + z3*3 + z4*4 + z5*5（分钟），按北京日期聚合。 */
export function computeLoad(
  rows: Record<string, string>[], now = Date.now(),
): { trimp7: number; trimp28: number; acwr: number; monotony: number; strain: number; days7: number } {
  const today = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
  const byDay = new Map<string, number>();
  for (const r of rows) {
    const d = rowBjDate(r);
    if (!d) continue;
    const z = workoutZoneMinutes(r);
    const trimp = z.z1 * 1 + z.z2 * 2 + z.z3 * 3 + z.z4 * 4 + z.z5 * 5;
    if (trimp <= 0) continue;
    byDay.set(d, (byDay.get(d) ?? 0) + trimp);
  }

  const daily: number[] = [];
  let trimp7 = 0, trimp28 = 0, days7 = 0;
  for (let i = 0; i < 28; i++) {
    const v = byDay.get(shiftDate(today, -i)) ?? 0;
    trimp28 += v;
    if (i < 7) {
      trimp7 += v;
      daily.push(v);
      if (v > 0) days7++;
    }
  }

  const acwr = trimp28 > 0 ? trimp7 / (trimp28 / 4) : 0;
  const mean = trimp7 / 7;
  const variance = daily.reduce((a, x) => a + (x - mean) ** 2, 0) / 7;
  const std = Math.sqrt(variance);
  const monotony = std > 0 ? mean / std : 0;
  return {
    trimp7: round1(trimp7), trimp28: round1(trimp28),
    acwr: round2(acwr), monotony: round2(monotony),
    strain: round1(trimp7 * monotony), days7,
  };
}

/** 同一天同 type、相邻 start 间隔 <30 分钟的多次记录视为同一 session。 */
const SESSION_GAP_S = 30 * 60;

/** P1 4.5：按 session 合并（同一场被拆成多行/重复同步时只算一次）。 */
export function mergeSessions(
  rows: Record<string, string>[],
): Array<{
  date: string; type: string; start_utc: number; distance_m: number;
  duration_s: number; avg_hr: number; ids: string[];
}> {
  const groups = new Map<string, Record<string, string>[]>();
  for (const r of rows) {
    const date = String(r.date || "");
    if (!date) continue;
    const type = String(r.type || "");
    const k = `${date}\u0000${type}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }

  const out: Array<{
    date: string; type: string; start_utc: number; distance_m: number;
    duration_s: number; avg_hr: number; ids: string[];
  }> = [];
  for (const list of groups.values()) {
    list.sort((a, b) => num(a.start_utc) - num(b.start_utc));
    let cur: (typeof out)[number] | null = null;
    let lastStart = 0;
    let hrWeighted = 0, hrWeight = 0, hrSum = 0, hrN = 0;
    const flush = () => {
      if (!cur) return;
      cur.avg_hr = hrWeight > 0
        ? round1(hrWeighted / hrWeight)
        : hrN > 0 ? round1(hrSum / hrN) : 0;
      out.push(cur);
    };
    for (const r of list) {
      const start = num(r.start_utc);
      const dur = num(r.duration_s);
      const hr = num(r.avg_hr);
      if (cur && start - lastStart < SESSION_GAP_S) {
        cur.distance_m += num(r.distance_m);
        cur.duration_s += dur;
        if (r.id) cur.ids.push(r.id);
      } else {
        flush();
        cur = {
          date: String(r.date), type: String(r.type || ""), start_utc: start,
          distance_m: num(r.distance_m), duration_s: dur, avg_hr: 0,
          ids: r.id ? [r.id] : [],
        };
        hrWeighted = 0; hrWeight = 0; hrSum = 0; hrN = 0;
      }
      if (hr > 0) {
        hrSum += hr;
        hrN++;
        if (dur > 0) { hrWeighted += hr * dur; hrWeight += dur; }
      }
      lastStart = start;
    }
    flush();
  }
  out.sort((a, b) => a.start_utc - b.start_utc);
  return out;
}

/** get_summary 工具：任意天数分项画像。 */
export function toolGetSummary(all: Row[], daysRaw: unknown): string {
  let d = parseInt(String(daysRaw ?? 30), 10);
  if (!Number.isFinite(d)) d = 30;
  d = Math.min(90, Math.max(1, d));
  const cut = bjToday();
  const since = new Date(Date.parse(cut) - (d - 1) * 864e5).toISOString().slice(0, 10);
  const recent = all.filter((r) => (r.date || "") >= since);
  if (!recent.length) return `近${d}天无运动记录。`;
  const byGrp: Record<string, Row[]> = {};
  for (const r of recent) {
    const g = grpOf(r.type || "");
    (byGrp[g] ??= []).push(r);
  }
  const sessions = mergeSessions(recent);
  const rawNote = (raw: number, merged: number) => (merged !== raw ? `（原始${raw}条）` : "");
  const lines = [`近${d}天共运动${sessions.length}次${rawNote(recent.length, sessions.length)}。`];
  const runs = byGrp["跑步"] ?? [];
  if (runs.length) {
    const pd = runs.reduce((a, w) => a + num(w.distance_m), 0);
    const pt = runs.reduce((a, w) => a + num(w.duration_s), 0);
    const hrs = runs.map((w) => num(w.avg_hr)).filter((x) => x);
    const runSessions = sessions.filter((s) => RUN_TYPES.includes(s.type)).length;
    let seg = `跑步${runSessions}次${rawNote(runs.length, runSessions)}共${(pd / 1000).toFixed(1)}km`;
    if (pd > 0 && pt > 0) seg += `，均配速${fmtPace(pt / (pd / 1000))}`;
    if (hrs.length) seg += `，均心率${Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length)}bpm`;
    lines.push(seg + "。");
  }
  for (const name of ["骑行", "步行", "游泳", "跳绳", "综合训练"]) {
    const rs = byGrp[name] ?? [];
    if (rs.length) {
      const n = sessions.filter((s) => grpOf(s.type) === name).length;
      lines.push(`${name}${n}次${rawNote(rs.length, n)}共${(rs.reduce((a, w) => a + num(w.distance_m), 0) / 1000).toFixed(1)}km。`);
    }
  }
  const zt = zoneTotals(recent);
  lines.push(`强度分布（近${d}天）：Z1 ${fmtPct(zt.pct[0])}% / Z2 ${fmtPct(zt.pct[1])}% / Z3 ${fmtPct(zt.pct[2])}% / Z4 ${fmtPct(zt.pct[3])}% / Z5 ${fmtPct(zt.pct[4])}%`);
  return lines.join("\n");
}

/** Vision 识别结果（截图/AI 统一形状）。 */
export interface VisionRec {
  type: string;
  distance_km: number | null;
  duration_s: number | null;
  avg_pace_s_per_km: number | null;
  avg_hr: number | null;
  calories: number | null;
  steps: number | null;
  cadence: number | null;
  start_time: string | null;
  confidence: number;
  [k: string]: unknown;
}

function parseStart(s: unknown): Date {
  try {
    if (typeof s === "string" && s) {
      const iso = s.replace(" ", "T").replace(" +08:00", "+08:00");
      const d = new Date(iso);
      if (!Number.isNaN(d.getTime())) return d;
    }
  } catch { /* fallback now */ }
  return new Date();
}

/** Vision JSON → workouts 行（与 import_mi / parse_track 同列）。 */
export function toWorkoutRow(rec: VisionRec, imagePath: string): Record<string, string> {
  const start = parseStart(rec.start_time);
  const dur = Math.trunc(Number(rec.duration_s) || 0);
  const end = new Date(start.getTime() + dur * 1000);
  let dist = "";
  try {
    dist = rec.distance_km == null ? "" : String(Math.round(Number(rec.distance_km) * 1000));
  } catch { /* 留空 */ }
  const wtype = rec.type || "free_training";
  const bj = (d: Date) => new Date(d.getTime() + 8 * 36e5).toISOString().replace("T", " ").slice(0, 19) + " +08:00";
  return {
    id: `image-${Math.floor(start.getTime() / 1000)}-${wtype}-${dist || 0}`,
    date: bj(start).slice(0, 10),
    start_utc: String(Math.floor(start.getTime() / 1000)),
    start_beijing: bj(start),
    end_utc: String(Math.floor(end.getTime() / 1000)),
    end_beijing: bj(end),
    type: wtype, category: wtype,
    distance_m: dist, duration_s: String(dur),
    avg_pace_s: rec.avg_pace_s_per_km != null ? String(rec.avg_pace_s_per_km) : "",
    max_pace_s: "", avg_speed: "", max_speed: "",
    avg_hr: rec.avg_hr != null ? String(rec.avg_hr) : "",
    max_hr: "", min_hr: "",
    calories: rec.calories != null ? String(rec.calories) : "",
    steps: rec.steps != null ? String(rec.steps) : "",
    cadence: rec.cadence != null ? String(rec.cadence) : "",
    avg_stride: "", total_climbing: "",
    uid_hash: "", sid_hash: "",
    has_track: "0", source: "image",
    confidence: String(rec.confidence ?? 0),
    value_json: JSON.stringify({ vision: rec, image: imagePath }),
  };
}

/** 删文件（review 确认入库后清理用）。 */
export async function ghDeleteFile(env: Env, path: string, sha: string, message: string): Promise<void> {
  if (!env.GH_PAT) throw new Error("未配 GH_PAT，写库不可用");
  const r = await ghFetch(`https://api.github.com/repos/${env.REPO}/contents/${path}`, {
    method: "DELETE",
    headers: ghHeaders(env),
    body: JSON.stringify({ message, sha, branch: "main" }),
  });
  if (!r.ok) throw new Error(`GitHub删 ${path} 失败 ${r.status}`);
}

/** list_review：列待确认截图（路径+识别摘要），供模型或用户挑选确认。 */
export async function toolListReview(env: Env): Promise<string> {
  if (!env.GH_PAT) return "读 review 需要 GH_PAT（公开仓可直接看网页，这里读不了）。";
  const r = await ghFetch(`https://api.github.com/repos/${env.REPO}/contents/review?ref=main`, {
    headers: ghHeaders(env),
  }).catch(() => null);
  if (!r) return "失败：读 review 目录异常，稍后再试。";
  if (r.status === 404) return "review 为空，没有待确认项。";
  if (!r.ok) return `失败：读 review 目录 ${r.status}。`;
  const list = (await r.json()) as { name?: string; path?: string }[];
  const files = (Array.isArray(list) ? list : [])
    .filter((e) => (e.name || "").endsWith(".json"))
    .slice(0, 20);
  if (!files.length) return "review 为空，没有待确认项。";
  const out = [];
  for (const f of files) {
    const g = await ghGetFile(env, f.path || "").catch(() => null);
    let summary = "解析失败";
    try {
      const rec = JSON.parse(g?.text || "{}") as Partial<VisionRec> & { image?: string; error?: string };
      summary = rec.error
        ? `识别失败：${rec.error}（图 ${rec.image || "?"}）`
        : `${rec.type} ${rec.distance_km}km/${rec.duration_s}s（confidence ${rec.confidence}，图 ${rec.image || (rec as { vision?: { image?: string } }).vision?.image || "?"}`;
    } catch { /* 保持解析失败 */ }
    out.push({ path: f.path, summary });
  }
  return JSON.stringify({ total: out.length, items: out });
}

/** confirm_review：把某条 review 确认入库（写行+删 review 文件），两阶段同样要 confirmed。 */export async function toolConfirmReview(
  env: Env, path: string, confirmed: boolean, actor: string, sql?: SqlTag,
): Promise<string> {
  if (!env.GH_PAT) return "失败：写库未授权（Worker 缺 GH_PAT）。";
  if (!path.startsWith("review/") || !path.endsWith(".json")) {
    return "失败：path 必须是 review/ 下的 json（先调 list_review 拿路径）。";
  }
  const cur = await ghGetFile(env, path).catch(() => null);
  if (!cur?.text) return `失败：${path} 不存在或已处理，请重查 list_review。`;
  let rec: VisionRec;
  try {
    rec = JSON.parse(cur.text) as VisionRec;
  } catch {
    return `失败：${path} 不是合法 JSON，请人工处理。`;
  }
  if ((rec as { error?: string }).error || rec.distance_km == null) {
    return `这条无法自动入库（${(rec as { error?: string }).error || "缺关键数字"}），请人工看图补录，或删掉它。`;
  }
  const image = (rec as { image?: string }).image
    || (rec as { vision?: { image?: string } }).vision?.image || "";
  const row = toWorkoutRow(rec, image);
  if (!confirmed) {
    return `预览（尚未写入）：${row.date} ${row.type} ${row.distance_m ? Number(row.distance_m) / 1000 + "km" : ""}`
      + `/${row.duration_s}s（confidence ${rec.confidence}），原图 ${image}。`
      + "用户明确说“确认”后，再用相同 path 带 confirmed=true 调一次；写入后自动删除这条 review。";
  }
  const res = await appendRow(env, row, actor, sql);
  await ghDeleteFile(env, path, cur.sha, `bot: review确认入库 ${row.date} ${row.type} via ${actor}`);
  return res.written
    ? `已入库：${row.date} ${row.type}（id=${row.id}），review 文件已删。`
    : `库里已有同一条（id=${row.id}），没有重复写入；review 文件已删。`;
}

/** query_workouts 工具：改数前必须先查到 id；支持按类型/日期/距离筛选及按时间/配速/距离排序。 */
export function toolQueryWorkouts(
  all: Row[],
  args: {
    type?: string; date_from?: string; date_to?: string;
    min_km?: number; max_km?: number;
    sort?: string; limit?: number;
  },
): string {
  let lim = Math.trunc(Number(args.limit) || 10);
  if (!Number.isFinite(lim)) lim = 10;
  lim = Math.min(30, Math.max(1, lim));
  const dateErr = checkDates(args);
  if (dateErr) return dateErr;
  const minM = args.min_km != null && Number.isFinite(Number(args.min_km)) ? Number(args.min_km) * 1000 : null;
  const maxM = args.max_km != null && Number.isFinite(Number(args.max_km)) ? Number(args.max_km) * 1000 : null;
  const out = [];
  for (const r of all) {
    if (args.type && r.type !== args.type) continue;
    if (args.date_from && (r.date || "") < args.date_from) continue;
    if (args.date_to && (r.date || "") > args.date_to) continue;
    const dist = num(r.distance_m);
    if (minM != null && dist < minM) continue;
    if (maxM != null && dist > maxM) continue;
    const dur = num(r.duration_s);
    const pace = num(r.avg_pace_s) || (dist > 0 && dur > 0 ? Math.round(dur / (dist / 1000)) : 0);
    out.push({
      id: r.id, date: r.date, type: r.type, distance_m: r.distance_m,
      duration_s: r.duration_s, avg_pace_s: pace > 0 ? String(pace) : r.avg_pace_s, avg_hr: r.avg_hr,
      max_hr: r.max_hr, steps: r.steps, source: r.source,
    });
  }
  let rows: typeof out;
  if (args.sort === "fastest") {
    rows = out
      .filter((r) => num(r.avg_pace_s) > 0 && num(r.distance_m) > 0)
      .sort((a, b) => num(a.avg_pace_s) - num(b.avg_pace_s))
      .slice(0, lim);
  } else if (args.sort === "longest") {
    rows = out
      .sort((a, b) => num(b.distance_m) - num(a.distance_m))
      .slice(0, lim);
  } else {
    out.sort((a, b) => (a.date ?? "") < (b.date ?? "") ? -1 : 1);
    rows = args.sort === "oldest" ? out.slice(0, lim) : out.slice(-lim);
  }
  return JSON.stringify({ total: out.length, rows });
}

function stringifyCSV(head: string[], rows: Record<string, string>[], eol: string): string {
  const esc = (v: unknown): string => {
    const s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return head.map(esc).join(",") + eol
    + rows.map((r) => head.map((h) => esc(r[h])).join(",")).join(eol) + eol;
}

/** update_workout 工具（两阶段）：缺 confirmed 时只出预览不写库；
 * confirmed=true 时新鲜读→校验旧值→写→清缓存。sha 冲突自重试一次。 */
export async function toolUpdateWorkout(
  env: Env, all: Row[], actor: string,
  args: { id?: string; fields?: Record<string, unknown>; confirmed?: boolean },
  sql?: SqlTag,
): Promise<string> {
  if (!env.GH_PAT) {
    return "失败：写库未授权（Worker 缺 GH_PAT，当前只读模式）。"
      + "请明确告诉用户：改数功能需要先配好写权限——去 GitHub 建细粒度 PAT"
      + "（仅 sport-db 的 Contents 读写），再 wrangler secret put GH_PAT；"
      + "配好之前不要让用户重复发送同样的改数指令。";
  }
  const wid = String(args.id || "").trim();
  const fields = args.fields || {};
  if (!wid || typeof fields !== "object" || !Object.keys(fields).length) {
    return "失败：缺 id 或 fields 为空。";
  }
  const bad = Object.keys(fields).filter((k) => !EDITABLE_FIELDS.includes(k));
  if (bad.length) return `失败：不允许改 ${bad.join(",")}，只能改 ${EDITABLE_FIELDS.join(",")}。`;
  const hit = all.find((r) => r.id === wid);
  if (!hit) return `失败：找不到 id=${wid}，先调 query_workouts 确认。`;
  const preview = Object.keys(fields)
    .map((k) => `${k} ${(hit[k] ?? "")}->${fields[k] == null ? "" : String(fields[k])}`)
    .join("；");
  if (!args.confirmed) {
    return `预览（尚未写入）：${wid}（${hit.date} ${hit.type}）：${preview}。`
      + "请把这条预览念给用户，得到用户明确说“确认”后，再用完全相同的 id+fields 调一次并带 confirmed=true。";
  }
  const path = `data/workouts/${hit._year}.csv`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = await ghGetFile(env, path).catch(() => null);
    if (!cur?.text) {
      if (attempt === 1) return `失败：读 ${path} 连续失败，稍后再试。`;
      continue;
    }
    const parsed = parseCSV(cur.text);
    if (!parsed.length) return `失败：${path} 为空或解析失败。`;
    const header = Object.keys(parsed[0]);
    const idx = parsed.findIndex((r) => r.id === wid);
    if (idx < 0) return `失败：${path} 里找不到 id=${wid}（可能刚被改动），请重查。`;
    const row = parsed[idx];
    const stale = Object.keys(fields).filter((k) => String(row[k] ?? "") !== String(hit[k] ?? ""));
    if (stale.length) {
      return `中止：${wid} 的 ${stale.join(",")} 在预览后被人改过（以库为准），`
        + "请重查最新值、重新出预览再让用户确认。";
    }
    const old: Record<string, string> = {};
    for (const k of Object.keys(fields)) old[k] = row[k] ?? "";
    for (const [k, v] of Object.entries(fields)) row[k] = v == null ? "" : String(v);
    if (fields.type !== undefined) row.category = String(fields.type);
    const eol = cur.text.includes("\r\n") ? "\r\n" : "\n";
    const next = stringifyCSV(header, parsed, eol);
    try {
      await ghPutFile(env, path, next, cur.sha || "",
        `bot: update ${wid} ${Object.keys(fields).join(",")} via ${actor}`);
      invalidateCache(sql, path);
      return `已改 ${wid}（${row.date} ${row.type}）：`
        + Object.keys(fields).map((k) => `${k} ${old[k]}->${row[k]}`).join("；");
    } catch (e) {
      const msg = String((e as Error).message || e);
      if (!msg.startsWith("Conflict:") || attempt === 1) {
        return `失败：写回异常（${msg.slice(0, 120)}），我已重试过，请稍后再试。`;
      }
    }
  }
  return "失败：连续冲突，请稍后再试。";
}

/** append 的写核：读（或新建）年文件 → 追加一行 → 写回 → 清缓存。P2 会把 photo.ts 收图并过来。 */
export async function appendRow(
  env: Env, row: Record<string, string>, actor: string, sql?: SqlTag,
): Promise<{ path: string; written: boolean }> {
  const path = `data/workouts/${row.date.slice(0, 4)}.csv`;
  const esc = (v: string) => (/[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
  const build = (header: string[], list: Record<string, string>[], eol: string) =>
    header.map(esc).join(",") + eol
    + list.map((r) => header.map((h) => esc(r[h] ?? "")).join(",")).join(eol) + eol;

  // 并发写（TG 收图 / 网页补录 / 后台补录同时跑）时旧 sha 会被 409/422 拒掉，
  // 以前直接抛错 = 这一行静默丢失。这里读-改-写失败就重读重试。
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await ghGetFile(env, path).catch((e) => {
      lastErr = e;
      return null;
    });
    if (!cur && lastErr) {
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      continue;
    }
    const list = cur?.text ? parseCSV(cur.text) : [];
    // 按 id 去重：id = 截图时间/日期 + 类型 + 距离，同一个 id 就是同一次训练。
    if (list.some((r) => r.id === row.id)) return { path, written: false };
    const header = list.length ? Object.keys(list[0]) : WORKOUT_COLS;
    const eol = cur?.text?.includes("\r\n") ? "\r\n" : "\n";
    const next = [...list, Object.fromEntries(header.map((h) => [h, row[h] ?? ""]))];
    try {
      await ghPutFile(env, path, build(header, next, eol), cur?.sha || "",
        `bot: append ${row.id} via ${actor}`);
      invalidateCache(sql, path);
      return { path, written: true };
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (!/409|422|conflict|sha/i.test(msg)) throw e;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("appendRow 连续冲突，写入失败");
}

/** delete_workout 工具（两阶段）：预览 → confirmed=true 才删。删后 git 可 revert。 */
export async function toolDeleteWorkout(
  env: Env, all: Row[], actor: string,
  args: { id?: string; confirmed?: boolean }, sql?: SqlTag,
): Promise<string> {
  if (!env.GH_PAT) {
    return "失败：写库未授权（Worker 缺 GH_PAT，当前只读模式），删记录做不了。";
  }
  const wid = String(args.id || "").trim();
  if (!wid) return "失败：缺 id，先调 query_workouts 确认。";
  const hit = all.find((r) => r.id === wid);
  if (!hit) return `失败：找不到 id=${wid}，先调 query_workouts 确认。`;
  if (!args.confirmed) {
    return `预览（尚未删除）：${wid}（${hit.date} ${hit.type} `
      + `${Number(hit.distance_m || 0) / 1000}km/${hit.duration_s || "?"}s）`
      + "删除后 git 可 revert。得到用户明确说“确认删除”后，再用相同 id 带 confirmed=true 调一次。";
  }
  const path = `data/workouts/${hit._year}.csv`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = await ghGetFile(env, path).catch(() => null);
    if (!cur?.text) {
      if (attempt === 1) return `失败：读 ${path} 连续失败，稍后再试。`;
      continue;
    }
    const parsed = parseCSV(cur.text);
    const idx = parsed.findIndex((r) => r.id === wid);
    if (idx < 0) return `失败：该条已不在库中（可能已被删），请重查。`;
    const [gone] = parsed.splice(idx, 1);
    const header = Object.keys(parsed[0] ?? gone);
    const esc = (v: string) => (/[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
    const eol = cur.text.includes("\r\n") ? "\r\n" : "\n";
    const next = header.map(esc).join(",") + eol
      + parsed.map((r) => header.map((h) => esc(r[h] ?? "")).join(",")).join(eol) + eol;
    try {
      await ghPutFile(env, path, next, cur.sha || "", `bot: delete ${wid} via ${actor}`);
      invalidateCache(sql, path);
      return `已删 ${wid}（${gone.date} ${gone.type}）。删错了可在 GitHub 上 revert 这次提交。`;
    } catch (e) {
      const msg = String((e as Error).message || e);
      if (!msg.startsWith("Conflict:") || attempt === 1) {
        return `失败：写回异常（${msg.slice(0, 120)}），我已重试过，请稍后再试。`;
      }
    }
  }
  return "失败：连续冲突，请稍后再试。";
}

/** append_workout 工具（两阶段）：纯文字补录，如“昨天跑了5km帮我记上”。 */
export async function toolAppendWorkout(
  env: Env, all: Row[],
  args: {
    type?: string; date?: string; distance_m?: number; duration_s?: number;
    avg_hr?: number; calories?: number; steps?: number; cadence?: number;
    source?: string; confirmed?: boolean;
  },
  sql?: SqlTag,
): Promise<string> {
  if (!env.GH_PAT) {
    return "失败：写库未授权（Worker 缺 GH_PAT，当前只读模式），补录做不了。";
  }
  const wtype = args.type || "outdoor_running";
  if (!WORKOUT_TYPES.includes(wtype)) {
    return `失败：type 只能是 ${WORKOUT_TYPES.join("/")}，不确定就空着（默认 outdoor_running）。`;
  }
  const today = new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 10);
  const date = args.date || today;
  if (!DATE_RE.test(date)) {
    return `日期格式不对（${args.date}），必须用 YYYY-MM-DD，例如 ${today}。`;
  }
  const distM = Math.trunc(Number(args.distance_m) || 0);
  const dur = Math.trunc(Number(args.duration_s) || 0);
  if (distM <= 0 && dur <= 0) {
    return "失败：距离和时长至少要给一个能用的数字（distance_m 单位米，duration_s 单位秒）。";
  }
  const src = args.source === "image" ? "image" : "manual";
  const startUtc = Math.floor(Date.parse(`${date}T12:00:00+08:00`) / 1000);
  const baseId = `${src}-${startUtc}-${wtype}-${distM}`;
  const existingIds = new Set(all.map((r) => r.id));
  let wid = baseId;
  let seq = 2;
  while (existingIds.has(wid)) {
    wid = `${baseId}-${seq++}`;
  }
  const numOr = (v: unknown) => (v == null || v === "" ? "" : String(Math.trunc(Number(v) || 0)));
  const row: Record<string, string> = {
    // 同日同类型同距离可能是两次训练：已有同 id 时自动加递增后缀避免被吞
    id: wid,
    date,
    start_utc: String(startUtc),
    start_beijing: `${date} 12:00:00 +08:00`,
    end_utc: String(startUtc + dur),
    end_beijing: (() => {
      const t = new Date(Date.parse(`${date}T12:00:00+08:00`) + dur * 1000 + 8 * 3600_000);
      return `${t.toISOString().slice(0, 10)} ${t.toISOString().slice(11, 19)} +08:00`;
    })(),
    type: wtype, category: wtype,
    distance_m: distM ? String(distM) : "", duration_s: dur ? String(dur) : "",
    avg_pace_s: "", max_pace_s: "", avg_speed: "", max_speed: "",
    avg_hr: numOr(args.avg_hr), max_hr: "", min_hr: "",
    calories: numOr(args.calories), steps: numOr(args.steps), cadence: numOr(args.cadence),
    avg_stride: "", total_climbing: "",
    uid_hash: "", sid_hash: "",
    has_track: "0", source: src,
    confidence: "1.0",
    value_json: JSON.stringify({ [src]: { type: wtype, date, distance_m: distM, duration_s: dur } }),
  };
  if (!args.confirmed) {
    return `预览（尚未写入）：${date} ${wtype} ${distM ? distM / 1000 + "km" : "距离未知"}/${dur ? dur + "s" : "时长未知"}`
      + "（纯文字补录，无轨迹）。得到用户明确说“确认”后，再用完全相同参数带 confirmed=true 调一次。";
  }
  const res = await appendRow(env, row, "think-agent", sql);
  if (!res.written) {
    return `已存在同一条（id=${row.id}），没有重复写入。如果你要改数值，用 update_workout。`;
  }
  return `已补录：${date} ${wtype} ${distM ? distM / 1000 + "km" : ""}${dur ? "/" + dur + "s" : ""}（id=${row.id}）。`;
}

/** 仓库内文件路径白名单：只允许相对路径 + 常见字符，挡掉 ../ 与绝对路径。 */
function safeRepoPath(p: string): string | null {
  const path = String(p || "").trim().replace(/^\/+/, "");
  if (!path || path.length > 200) return null;
  if (path.includes("..") || path.includes("//")) return null;
  if (!/^[A-Za-z0-9._\-\/]+$/.test(path)) return null;
  return path;
}

/** list_repo_dir：列仓库目录（只读），用来看 plans/、reports/daily/、data/ 里有什么。 */
export async function toolListDir(env: Env, dir: string): Promise<string> {
  const path = safeRepoPath(dir);
  if (path === null) return "失败：目录路径不合法（用相对路径，如 plans 或 reports/daily）。";
  if (!env.GH_PAT) return "失败：列目录需要 GH_PAT。";
  const r = await ghFetch(`https://api.github.com/repos/${env.REPO}/contents/${path}?ref=main`, {
    headers: ghHeaders(env),
  }).catch(() => null);
  if (!r) return "失败：列目录异常，稍后再试。";
  if (r.status === 404) return `目录 ${path} 不存在（或为空）。`;
  if (!r.ok) return `失败：列目录 ${r.status}。`;
  const list = (await r.json()) as { path?: string; type?: string; size?: number }[];
  if (!Array.isArray(list)) return `失败：${path} 是文件不是目录，用 read_repo_file 读它。`;
  const rows = list.slice(0, 100).map((e) =>
    `${e.type === "dir" ? "📁" : "📄"} ${e.path}${e.type === "file" ? ` (${e.size ?? 0}B)` : ""}`);
  return `${path} 下 ${list.length} 项：\n${rows.join("\n")}`;
}

export interface MiSyncRunStatus {
  state: "pending" | "running" | "success" | "failure" | "unknown";
  htmlUrl?: string;
  conclusion?: string;
  id?: number;
}

/** 触发 GitHub Actions 里的 mi-sync，返回是否触发成功与可读说明。 */
export async function triggerMiSyncDispatch(env: Env): Promise<{ ok: boolean; message: string }> {
  if (!env.GH_PAT) return { ok: false, message: "失败：未授权（缺 GH_PAT），没法触发同步。" };
  // 用 repository_dispatch：contents:write 的 PAT 就能触发；
  // workflow_dispatch 需要 actions:write，worker 的 GH_PAT 没有。
  const url = `https://api.github.com/repos/${env.REPO}/dispatches`;
  const r = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_PAT}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "sportdb-bot",
    },
    body: JSON.stringify({ event_type: "mi-sync", client_payload: { days: "3" } }),
  });
  if (r.status === 204) {
    return {
      ok: true,
      message: "已触发小米云端同步（最近 3 天）。我会在后台盯着进度，跑完后自动把结果推给你（大概 1~2 分钟）。",
    };
  }
  if (r.status === 403 || r.status === 404) {
    return { ok: false, message: `失败：GH_PAT 没有触发同步的权限（HTTP ${r.status}），需要 contents:write。` };
  }
  return { ok: false, message: `失败：触发同步返回 HTTP ${r.status}。` };
}

/** refresh_data：兼容导出（触发小米云端同步）。 */
export async function toolTriggerMiSync(env: Env): Promise<string> {
  return (await triggerMiSyncDispatch(env)).message;
}

/** 查询 sinceMs 之后最新一次 mi-sync workflow run 状态。 */
export async function fetchLatestMiSyncRun(env: Env, sinceMs: number): Promise<MiSyncRunStatus> {
  try {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "sportdb-bot",
    };
    if (env.GH_PAT) headers.Authorization = `Bearer ${env.GH_PAT}`;
    const url = `https://api.github.com/repos/${env.REPO}/actions/runs?event=repository_dispatch&per_page=5`;
    const r = await fetch(url, { headers });
    if (!r.ok) return { state: "unknown" };
    const data = (await r.json()) as {
      workflow_runs?: Array<{
        id?: number;
        name?: string;
        path?: string;
        status?: string;
        conclusion?: string | null;
        created_at?: string;
        html_url?: string;
      }>;
    };
    const runs = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
    const matched = runs
      .filter((run) => {
        const isMi = run.name === "mi-sync" || String(run.path || "").endsWith("mi-sync.yml");
        if (!isMi) return false;
        const created = Date.parse(String(run.created_at || ""));
        return Number.isFinite(created) && created >= sinceMs - 15_000;
      })
      .sort((a, b) => Date.parse(String(b.created_at || "")) - Date.parse(String(a.created_at || "")));
    if (!matched.length) return { state: "pending" };
    const latest = matched[0];
    if (latest.status !== "completed") {
      return { state: "running", htmlUrl: latest.html_url, id: latest.id };
    }
    if (latest.conclusion === "success") {
      return { state: "success", htmlUrl: latest.html_url, conclusion: latest.conclusion, id: latest.id };
    }
    return {
      state: "failure",
      htmlUrl: latest.html_url,
      conclusion: latest.conclusion || "unknown",
      id: latest.id,
    };
  } catch {
    return { state: "unknown" };
  }
}

/** 对比同步前 id 列表与同步后全量行，返回新增且日期有效的记录（按日期+开始时间升序）；传 sinceDate 时只统计该日期及之后的记录。 */
export function diffNewWorkouts(beforeIds: string[], after: Row[], sinceDate?: string): Row[] {
  const seen = new Set(beforeIds.filter(Boolean));
  const minDate = sinceDate && DATE_RE.test(sinceDate) ? sinceDate : "";
  return after
    .filter((r) => Boolean(r.id) && !seen.has(r.id) && DATE_RE.test(r.date || "") && (!minDate || (r.date || "") >= minDate))
    .sort((a, b) =>
      String(a.date || "").localeCompare(String(b.date || ""))
      || num(a.start_utc) - num(b.start_utc));
}

/** 把同步新增的记录格式化成可直接发给用户的回执文本（默认最多展示最新 maxItems 条防刷屏）。 */
export function formatSyncDiff(added: Row[], maxItems = 15): string {
  if (!added.length) return "✅ 小米云端同步完成，暂无新增运动记录。";
  const cap = Math.max(1, maxItems);
  const shown = added.length > cap ? added.slice(-cap) : added;
  const lines = [`✅ 小米云端同步完成，新增 ${added.length} 条记录：`];
  if (added.length > cap) {
    lines.push(`（仅展示最新 ${cap} 条，其余 ${added.length - cap} 条已省略）`);
  }
  for (const r of shown) {
    const km = num(r.distance_m) / 1000;
    const dur = num(r.duration_s);
    const pace = km > 0 && dur > 0 ? ` ${fmtPace(dur / km)}` : "";
    const hr = num(r.avg_hr) > 0 ? ` HR${Math.round(num(r.avg_hr))}` : "";
    const min = dur > 0 ? ` ${Math.round(dur / 60)}分钟` : "";
    const dist = km > 0 ? ` ${km.toFixed(2)}km` : "";
    lines.push(`- ${r.date} ${r.type || "workout"}${dist}${min}${pace}${hr}`);
  }
  return lines.join("\n");
}

/**
 * 把同步新增的记录按同场次（session）合并为精简的 Telegram 回执摘要，
 * 避免间歇跑（热身 + 多组 300m/400m）被平铺成一长串原始明细。
 */
export function formatSyncSummary(added: Row[], maxSessions = 5): string {
  if (!added.length) return "✅ 小米云端同步完成，暂无新增运动记录。";
  const sessions = mergeSessions(added);
  if (!sessions.length) return formatSyncDiff(added, maxSessions);

  const fmtLine = (s: (typeof sessions)[number]): string => {
    const kind = grpOf(s.type || "");
    const segs = s.ids.length > 1 ? `（${s.ids.length} 段）` : "";
    const km = s.distance_m / 1000;
    const dur = s.duration_s;
    const dist = km >= 0.05 ? ` ${km.toFixed(2)}km` : "";
    const min = dur > 0 ? ` ${Math.round(dur / 60)}分钟` : "";
    const paceOrSpeed = km > 0 && dur > 0
      ? (RUN_TYPES.includes(s.type || "")
        ? ` 均配 ${fmtPace(dur / km)}`
        : (s.type || "").includes("riding")
          ? ` ${(km / (dur / 3600)).toFixed(1)}km/h`
          : "")
      : "";
    const hr = s.avg_hr > 0 ? ` 均心率 ${Math.round(s.avg_hr)}` : "";
    return `${s.date} ${kind}${segs}${dist}${min}${paceOrSpeed}${hr}`;
  };

  if (sessions.length === 1) {
    return `✅ 已同步 ${fmtLine(sessions[0])}`;
  }
  const cap = Math.max(1, maxSessions);
  const shown = sessions.length > cap ? sessions.slice(-cap) : sessions;
  const rawNote = added.length !== sessions.length ? `（原始 ${added.length} 段）` : "";
  const lines = [`✅ 已同步 ${sessions.length} 次训练${rawNote}：`];
  if (sessions.length > cap) {
    lines.push(`（仅展示最新 ${cap} 次，其余 ${sessions.length - cap} 次已省略）`);
  }
  for (const s of shown) lines.push(`- ${fmtLine(s)}`);
  return lines.join("\n");
}

/** read_repo_file：读仓库里的文本文件（日报、文档、计划、CSV 都行）。 */
export async function toolReadRepoFile(env: Env, file: string, maxChars = 6000): Promise<string> {
  const path = safeRepoPath(file);
  if (path === null) return "失败：文件路径不合法。";
  let mc = Math.trunc(Number(maxChars) || 6000);
  if (!Number.isFinite(mc)) mc = 6000;
  mc = Math.min(20000, Math.max(500, mc));
  const g = await ghGetFile(env, path).catch(() => null);
  if (!g?.text) {
    if (/\.(jpe?g|png|webp)$/i.test(path)) {
      return `失败：${path} 是图片，用 view_repo_image 打开（它会把图放进对话）。`;
    }
    return `失败：读不到 ${path}（不存在或不是文本文件）。`;
  }
  const text = g.text.slice(0, mc);
  return `${path}（共 ${g.text.length} 字符，已给前 ${text.length}）：\n${text}`
    + (text.length >= mc ? "\n…（截断，需要更多可提高 max_chars）" : "");
}

/** get_workout_series：单场运动的心率/步频明细（分钟级或秒级）。 */
export async function toolWorkoutSeries(
  env: Env, sql: SqlTag | undefined,
  opts: { date?: string; workout_id?: string; limit?: number; resolution?: string } = {},
): Promise<string> {
  const date = String(opts.date || "").trim();
  const wid = String(opts.workout_id || "").trim();
  const limit = Math.min(300, Math.max(10, Number(opts.limit) || 60));
  const sec = String(opts.resolution || "min").toLowerCase().startsWith("s");
  const nowYear = Number(bjToday().slice(0, 4));
  const years = /^\d{4}-\d{2}-\d{2}$/.test(date) ? [date.slice(0, 4)] : [String(nowYear), String(nowYear - 1)];

  if (sec) {
    let usedSecYear = years[0];
    let picked: Record<string, string>[] = [];
    for (const y of years) {
      const wg = await cachedGetFile(env, sql, `data/workouts/${y}.csv`).catch(() => null);
      const all = wg?.text ? parseCSV(wg.text) : [];
      if (!all.length) continue;
      const hit = wid
        ? all.filter((r) => r.id === wid)
        : date
          ? all.filter((r) => r.date === date)
          : (() => {
              const last = all[all.length - 1].date;
              return all.filter((r) => r.date === last);
            })();
      if (hit.length) {
        picked = hit;
        usedSecYear = y;
        break;
      }
    }
    if (!picked.length) return `没有 ${wid || date || "最近"} 的运动记录。`;
    const out: string[] = [];
    for (const w of picked.slice(0, 5)) {
      const g = await cachedGetFile(env, sql, `data/series_sec/${usedSecYear}/${w.id}.csv`).catch(() => null);
      if (!g?.text) { out.push(`${w.date} ${w.id}：没有秒级明细（可能这场太早或没同步到）。`); continue; }
      const rows = parseCSV(g.text);
      if (!rows.length) { out.push(`${w.date} ${w.id}：秒级明细为空。`); continue; }
      const step = Math.max(1, Math.ceil(rows.length / limit));
      const hrs = rows.map((r) => Number(r.hr)).filter((n) => n > 0);
      const cads = rows.map((r) => Number(r.cadence)).filter((n) => n > 0);
      const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
      const diag = analyzeRunDecoupling(w, rows);
      const splitsBlock = formatKmSplitsBlock(w, rows);
      out.push(`${w.date} ${w.id}：${rows.length} 秒样本，均心率 ${avg(hrs)}，最高 ${hrs.length ? Math.max(...hrs) : 0}，均步频 ${avg(cads) || "无"} spm（每 ${step} 秒取一行）`);
      if (diag) out.push(`  诊断：${diag}`);
      if (splitsBlock) out.push(`  每公里分段（来自逐秒距离）：\n${splitsBlock}`);
      for (let i = 0; i < rows.length; i += step) {
        const r = rows[i];
        const t = Number(r.t) + 8 * 3600;
        const hhmmss = new Date(t * 1000).toISOString().slice(11, 19);
        out.push(`  ${hhmmss}  ${r.hr ? r.hr + " bpm" : "—"}  ${r.cadence ? r.cadence + " spm" : "—"}`);
      }
    }
    return `秒级明细（data/series_sec/${usedSecYear}/）：\n` + out.join("\n");
  }

  let rows: Record<string, string>[] = [];
  let usedYear = "";
  for (const y of years) {
    const g = await cachedGetFile(env, sql, `data/series/${y}.csv`).catch(() => null);
    if (!g?.text) continue;
    const all = parseCSV(g.text);
    const sel = wid
      ? all.filter((r) => r.workout_id === wid)
      : date
        ? all.filter((r) => r.date === date)
        : all;
    if (sel.length) { rows = sel; usedYear = y; break; }
  }
  if (!rows.length) {
    return wid
      ? `没有 ${wid} 的分钟级明细（可能这场太早，或云端没同步到心率）。`
      : `没有 ${date || "最近"} 的分钟级明细。`;
  }
  if (!wid && !date) {
    const lastDate = rows[rows.length - 1].date;
    rows = rows.filter((r) => r.date === lastDate);
  }
  const groups = new Map<string, Record<string, string>[]>();
  for (const r of rows) {
    const k = r.workout_id || "";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  // 顺手加载对应年份的 workouts 行，好把每场心率区间/跑姿以及逐秒每公里分段一并补全（即使默认 min 模式也能拿到真 Pa:HR 与 km splits）
  const wkById = new Map<string, Record<string, string>>();
  if (usedYear) {
    const wg = await cachedGetFile(env, sql, `data/workouts/${usedYear}.csv`).catch(() => null);
    if (wg?.text) {
      for (const r of parseCSV(wg.text)) {
        if (r.id) wkById.set(r.id, r);
      }
    }
  }
  const out: string[] = [];
  for (const [k, arr] of groups) {
    const hrs = arr.map((r) => Number(r.hr)).filter((n) => n > 0);
    const cads = arr.map((r) => Number(r.cadence)).filter((n) => n > 0);
    const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
    const wRow = wkById.get(k) || {};
    let secRows: Record<string, string>[] | undefined;
    if (usedYear && k) {
      const sg = await cachedGetFile(env, sql, `data/series_sec/${usedYear}/${k}.csv`).catch(() => null);
      if (sg?.text) secRows = parseCSV(sg.text);
    }
    const diag = analyzeRunDecoupling(wRow, secRows?.length ? secRows : arr);
    const splitsBlock = secRows?.length ? formatKmSplitsBlock(wRow, secRows) : "";
    out.push(`${arr[0].date} 场次 ${k}：${arr.length} 个分钟点，均心率 ${avg(hrs)}，最高 ${hrs.length ? Math.max(...hrs) : 0}，均步频 ${avg(cads)} spm`);
    if (diag) out.push(`  诊断：${diag}`);
    if (splitsBlock) out.push(`  每公里分段（来自逐秒距离）：\n${splitsBlock}`);
    for (const r of arr.slice(0, limit)) {
      out.push(`  ${r.t_beijing}  ${r.hr ? r.hr + " bpm" : "—"}  ${r.cadence ? r.cadence + " spm" : "—"}`);
    }
    if (arr.length > limit) out.push(`  …还有 ${arr.length - limit} 个点`);
  }
  return `分钟级明细（data/series/${usedYear}.csv）：\n` + out.join("\n");
}

/** 读单场运动的心率/步频序列（先试秒级，再退回分钟级），供同步复盘计算解耦用。 */
export async function loadWorkoutSeriesRows(
  env: Env, sql: SqlTag | undefined, workout: Row,
): Promise<Array<{ hr?: string; cadence?: string }>> {
  const year = (workout._year || String(workout.date || "").slice(0, 4)).trim();
  if (!/^\d{4}$/.test(year) || !workout.id) return [];
  const sec = await cachedGetFile(env, sql, `data/series_sec/${year}/${workout.id}.csv`).catch(() => null);
  if (sec?.text) {
    const rows = parseCSV(sec.text);
    if (rows.length) return rows;
  }
  const min = await cachedGetFile(env, sql, `data/series/${year}.csv`).catch(() => null);
  if (min?.text) {
    return parseCSV(min.text).filter((r) => r.workout_id === workout.id);
  }
  return [];
}

export const WELLNESS_PATH = "data/wellness.csv";
const WELLNESS_COLS = ["date", "rpe", "pain", "pain_area", "sleep_feel", "note", "updated_at"];

export interface WellnessEntry {
  date: string;
  rpe?: number;
  pain?: number;
  pain_area?: string;
  sleep_feel?: string;
  note?: string;
}

/** 读最近 N 条体感/伤痛流水（走 60s 缓存，不存在返回空数组）。 */
export async function loadWellness(
  env: Env, sql?: SqlTag, limit = 5,
): Promise<WellnessEntry[]> {
  const g = await cachedGetFile(env, sql, WELLNESS_PATH).catch(() => null);
  if (!g?.text) return [];
  const rows = parseCSV(g.text)
    .filter((r) => DATE_RE.test(r.date || ""))
    .sort((a, b) =>
      String(a.date || "").localeCompare(String(b.date || ""))
      || Number(a.updated_at || 0) - Number(b.updated_at || 0));
  return rows.slice(-limit).reverse().map((r) => ({
    date: r.date,
    ...(r.rpe ? { rpe: Number(r.rpe) } : {}),
    ...(r.pain !== "" && r.pain != null ? { pain: Number(r.pain) } : {}),
    ...(r.pain_area ? { pain_area: r.pain_area } : {}),
    ...(r.sleep_feel ? { sleep_feel: r.sleep_feel } : {}),
    ...(r.note ? { note: r.note } : {}),
  }));
}

/** 把近期体感格式化成紧凑行列表，供 data_snapshot 注入。 */
export function formatWellnessLines(entries: WellnessEntry[]): string[] {
  return entries.map((e) => {
    const bits: string[] = [];
    if (e.rpe != null && Number.isFinite(e.rpe)) bits.push(`RPE ${e.rpe}/10`);
    if (e.pain != null && Number.isFinite(e.pain)) {
      bits.push(`${e.pain_area || "伤痛"} ${e.pain}/10`);
    } else if (e.pain_area) {
      bits.push(`部位:${e.pain_area}`);
    }
    if (e.sleep_feel) bits.push(`状态:${e.sleep_feel}`);
    if (e.note) bits.push(e.note);
    return `- ${e.date} ${bits.join("，") || "已记录"}`;
  });
}

/** 记录一条身体体感/RPE/伤痛分值到 data/wellness.csv（低风险状态记录，无需二次确认）。 */
export async function toolLogWellness(
  env: Env,
  args: { date?: string; rpe?: number; pain?: number; pain_area?: string; sleep_feel?: string; note?: string },
  sql?: SqlTag,
): Promise<string> {
  if (!env.GH_PAT) return "失败：未配 GH_PAT，无法写入体感记录。";
  const date = String(args.date || bjToday()).trim();
  if (!DATE_RE.test(date)) return `失败：日期格式不对（${date}），用 YYYY-MM-DD。`;
  const rpe = args.rpe != null && Number.isFinite(Number(args.rpe))
    ? String(Math.min(10, Math.max(1, Math.round(Number(args.rpe))))) : "";
  const pain = args.pain != null && Number.isFinite(Number(args.pain))
    ? String(Math.min(10, Math.max(0, Math.round(Number(args.pain))))) : "";
  const painArea = String(args.pain_area || "").replace(/[\r\n]+/g, " ").trim().slice(0, 40);
  const sleepFeel = String(args.sleep_feel || "").replace(/[\r\n]+/g, " ").trim().slice(0, 40);
  const note = String(args.note || "").replace(/[\r\n]+/g, " ").trim().slice(0, 160);
  if (!rpe && !pain && !painArea && !sleepFeel && !note) {
    return "失败：至少给一项体感内容（rpe / pain / pain_area / sleep_feel / note）。";
  }
  const entry: Record<string, string> = {
    date, rpe, pain, pain_area: painArea, sleep_feel: sleepFeel, note,
    updated_at: String(Date.now()),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = await ghGetFile(env, WELLNESS_PATH).catch(() => null);
    const eol = cur?.text?.includes("\r\n") ? "\r\n" : "\n";
    const rows = cur?.text ? parseCSV(cur.text) : [];
    const last = rows[rows.length - 1];
    // 防重复写：同日最后一条内容一致或 10 分钟内同日同备注就不重复追加
    const dup = last && last.date === date && (
      (last.rpe === rpe && last.pain === pain && last.pain_area === painArea && last.note === note)
      || (Date.now() - Number(last.updated_at || 0) < 600_000 && last.note === note && last.pain === pain)
    );
    if (dup) {
      return `今天（${date}）已记过相同体感，未重复写入。`;
    }
    rows.push(entry);
    const next = stringifyCSV(WELLNESS_COLS, rows, eol);
    try {
      await ghPutFile(env, WELLNESS_PATH, next, cur?.sha || "", `bot: 体感记录 ${date}`);
      invalidateCache(sql, WELLNESS_PATH);
      return `已记下 ${date} 体感：${formatWellnessLines([{
        date,
        ...(rpe ? { rpe: Number(rpe) } : {}),
        ...(pain !== "" ? { pain: Number(pain) } : {}),
        ...(painArea ? { pain_area: painArea } : {}),
        ...(sleepFeel ? { sleep_feel: sleepFeel } : {}),
        ...(note ? { note } : {}),
      }])[0].slice(2)}。`;
    } catch (e) {
      const msg = String((e as Error).message || e);
      if (msg.startsWith("Conflict:") && attempt === 0) continue;
      return `失败：写入体感记录异常（${msg.slice(0, 100)}）。`;
    }
  }
  return "失败：体感记录写入连续冲突，稍后再试。";
}

/** write_plan：把训练计划写进 plans/（两阶段确认）。只允许写这个目录，绝不碰 data/。 */
export async function toolWritePlan(
  env: Env, file: string, content: string, confirmed: boolean, actor: string, sql?: SqlTag,
): Promise<string> {
  if (!env.GH_PAT) return "失败：写库未授权（缺 GH_PAT）。";
  const path = safeRepoPath(file);
  if (path === null) return "失败：文件路径不合法（示例：plans/2026-11-half-marathon.md）。";
  if (!path.startsWith("plans/") || !path.endsWith(".md")) {
    return "失败：只能写 plans/ 下的 .md 文件，运动数据不在这里改。";
  }
  const body = String(content || "");
  if (body.length < 20) return "失败：内容太短，像是没写完，先把完整计划写出来。";
  if (body.length > 60000) return "失败：内容太长（>6 万字符），拆成多个文件。";
  const cur = await ghGetFile(env, path).catch(() => null);
  if (!confirmed) {
    return `预览（尚未写入）：${cur ? "覆盖" : "新建"} ${path}，共 ${body.length} 字符。`
      + `开头：${body.slice(0, 120).replace(/\n/g, " ")}…\n`
      + "得到用户明确说“确认”后，再用相同 path+content 带 confirmed=true 调一次。";
  }
  await ghPutFile(env, path, body, cur?.sha || "", `bot: plan ${path} via ${actor}`);
  invalidateCache(sql, path);
  return `已${cur ? "更新" : "新建"} ${path}（${body.length} 字符）。以后用户问“我的计划呢”就用 read_repo_file 读它。`;
}

/** 健康检查用：一次轻量鉴权读，顺带报剩余配额。 */
export async function ghHealth(env: Env): Promise<string> {
  const r = await ghFetch(`https://api.github.com/repos/${env.REPO}`, { headers: ghHeaders(env) });
  if (r.status === 401 || r.status === 403) throw new Error(`鉴权失败 ${r.status}（PAT 过期或权限不足）`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const left = r.headers.get("x-ratelimit-remaining");
  return left ? `OK（剩余配额 ${left}）` : "OK";
}

/** stats_workouts 工具：按月/年聚合，替代把几百行全拉回来的查法。 */
export function toolStatsWorkouts(
  all: Row[],
  args: { group_by?: string; type?: string; date_from?: string; date_to?: string },
): string {
  const dateErr = checkDates(args);
  if (dateErr) return dateErr;
  const mode = args.group_by === "year" ? "year" : "month";
  const len = mode === "year" ? 4 : 7;
  const groups = new Map<string, Row[]>();
  for (const r of all) {
    if (args.type && r.type !== args.type) continue;
    if (args.date_from && (r.date || "") < args.date_from) continue;
    if (args.date_to && (r.date || "") > args.date_to) continue;
    const k = (r.date || "").slice(0, len);
    if (!/^\d/.test(k)) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  if (groups.size > 36) {
    return `区间太大（${groups.size} 个${mode === "year" ? "年" : "月"}），请缩小 date_from/date_to 再查。`;
  }
  const out = [...groups.entries()].sort().map(([k, rs]) => {
    const runs = rs.filter((r) => RUN_TYPES.includes(r.type || ""));
    const pd = runs.reduce((a, w) => a + num(w.distance_m), 0);
    const pt = runs.reduce((a, w) => a + num(w.duration_s), 0);
    const hrs = runs.map((w) => num(w.avg_hr)).filter((x) => x);
    return {
      period: k, count: rs.length,
      run_count: runs.length, run_km: +(pd / 1000).toFixed(1),
      avg_pace: pd > 0 && pt > 0 ? fmtPace(pt / (pd / 1000)) : null,
      avg_hr: hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : null,
    };
  });
  return JSON.stringify({ total_periods: out.length, rows: out });
}

/** 周一日期（YYYY-MM-DD）作为周 key。 */
function mondayOf(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00+08:00`);
  if (Number.isNaN(d.getTime())) return dateStr.slice(0, 7);
  const bj = new Date(d.getTime() + 8 * 36e5);
  const wd = (bj.getUTCDay() + 6) % 7;
  const mon = new Date(bj.getTime() - wd * 864e5);
  return mon.toISOString().slice(0, 10);
}

/** trends 工具：“有没有进步”看这个——配速/心率/跑量随时间序列，不用翻明细。 */
export function toolTrends(
  all: Row[],
  args: { metric?: string; per?: string; date_from?: string; date_to?: string; limit?: number },
): string {
  const dateErr = checkDates(args);
  if (dateErr) return dateErr;
  const metric = ["pace", "hr", "distance"].includes(args.metric || "") ? args.metric! : "pace";
  const per = args.per === "month" ? "month" : "week";
  let lim = Math.trunc(Number(args.limit) || 26);
  if (!Number.isFinite(lim)) lim = 26;
  lim = Math.min(52, Math.max(4, lim));
  const groups = new Map<string, Row[]>();
  for (const r of all) {
    if (!RUN_TYPES.includes(r.type || "")) continue;
    if (args.date_from && (r.date || "") < args.date_from) continue;
    if (args.date_to && (r.date || "") > args.date_to) continue;
    const k = per === "month" ? (r.date || "").slice(0, 7) : mondayOf(r.date || "");
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  const keys = [...groups.keys()].sort().slice(-lim);
  const points = keys.map((k) => {
    const rs = groups.get(k)!;
    const pd = rs.reduce((a, w) => a + num(w.distance_m), 0);
    const pt = rs.reduce((a, w) => a + num(w.duration_s), 0);
    const hrs = rs.map((w) => num(w.avg_hr)).filter((x) => x);
    return {
      period: k, count: rs.length,
      run_km: +(pd / 1000).toFixed(1),
      avg_pace: pd > 0 && pt > 0 ? fmtPace(pt / (pd / 1000)) : null,
      avg_hr: hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : null,
    };
  });
  const pick = (p: (typeof points)[number]) =>
    metric === "hr" ? p.avg_hr : metric === "distance" ? p.run_km : p.avg_pace;
  const vals = points.map(pick).filter((v) => v != null) as (string | number)[];
  return JSON.stringify({ metric, per, points, note: `共${points.length}个点，数值列见 ${metric}（配速越小越快）` , values: vals });
}

/** records 工具：PB 榜——最长单次、最快配速、月最高跑量、累计。 */
export function toolRecords(all: Row[]): string {
  const runs = all.filter((r) => RUN_TYPES.includes(r.type || "") && num(r.distance_m) > 0);
  if (!runs.length) return "库里还没有跑步记录。";
  const byDist = [...runs].sort((a, b) => num(b.distance_m) - num(a.distance_m))[0];
  const paced = runs
    .map((r) => ({ r, p: num(r.duration_s) > 0 ? num(r.duration_s) / (num(r.distance_m) / 1000) : 0 }))
    .filter((x) => x.p > 0 && num(x.r.distance_m) >= 3000)
    .sort((a, b) => a.p - b.p)[0];
  const byMonth = new Map<string, number>();
  for (const r of runs) {
    const k = (r.date || "").slice(0, 7);
    byMonth.set(k, (byMonth.get(k) || 0) + num(r.distance_m));
  }
  const bestMonth = [...byMonth.entries()].sort((a, b) => b[1] - a[1])[0];
  const totalKm = runs.reduce((a, w) => a + num(w.distance_m), 0) / 1000;
  return JSON.stringify({
    longest_run: { date: byDist.date, km: +(num(byDist.distance_m) / 1000).toFixed(2) },
    fastest_pace_3k: paced
      ? { date: paced.r.date, km: +(num(paced.r.distance_m) / 1000).toFixed(2), pace: fmtPace(paced.p) }
      : null,
    best_month: bestMonth ? { month: bestMonth[0], km: +(bestMonth[1] / 1000).toFixed(1) } : null,
    total_runs: runs.length, total_km: +totalKm.toFixed(1),
  });
}

function summarizeSpan(all: Row[], from?: string, to?: string) {
  const rs = all.filter((r) =>
    (!from || (r.date || "") >= from) && (!to || (r.date || "") <= to));
  const runs = rs.filter((r) => RUN_TYPES.includes(r.type || ""));
  const pd = runs.reduce((a, w) => a + num(w.distance_m), 0);
  const pt = runs.reduce((a, w) => a + num(w.duration_s), 0);
  const hrs = runs.map((w) => num(w.avg_hr)).filter((x) => x);
  return {
    count: rs.length, run_count: runs.length, run_km: +(pd / 1000).toFixed(1),
    avg_pace_s: pd > 0 && pt > 0 ? Math.round(pt / (pd / 1000)) : null,
    avg_hr: hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : null,
  };
}

/** compare 工具：两段时间对照（本月vs上月），直接给变化百分比。 */
export function toolCompare(
  all: Row[],
  args: { a_from?: string; a_to?: string; b_from?: string; b_to?: string },
): string {
  const dateErr = checkDates({ date_from: args.a_from, date_to: args.a_to })
    || checkDates({ date_from: args.b_from, date_to: args.b_to });
  if (dateErr) return dateErr;
  if (!args.a_from || !args.a_to || !args.b_from || !args.b_to) {
    return "失败：要给齐两段区间的起止（a_from/a_to/b_from/b_to，YYYY-MM-DD），如本月和上月。";
  }
  const a = summarizeSpan(all, args.a_from, args.a_to);
  const b = summarizeSpan(all, args.b_from, args.b_to);
  const delta = (x: number | null, y: number | null) =>
    x == null || y == null || y === 0 ? null : +(((x - y) / y) * 100).toFixed(1);
  return JSON.stringify({
    a: { range: `${args.a_from}~${args.a_to}`, ...a },
    b: { range: `${args.b_from}~${args.b_to}`, ...b },
    delta_pct: {
      run_km: delta(a.run_km, b.run_km),
      run_count: delta(a.run_count, b.run_count),
      avg_pace_s: delta(a.avg_pace_s, b.avg_pace_s),
      avg_hr: delta(a.avg_hr, b.avg_hr),
    },
    note: "配速delta为负=变快（秒数减少），心率delta为正=同强度更累，供教练解读",
  });
}

/** streaks 工具：连击——当前连续天数、历史最长、活跃天数（按 session 去重计数）。 */
export function toolStreaks(all: Row[]): string {
  const sessions = mergeSessions(all);
  const days = [...new Set(sessions.map((s) => s.date).filter(Boolean))].sort();
  if (!days.length) return "库里还没有记录。";
  const today = new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 10);
  const set = new Set(days);
  let cur = 0;
  let d = today;
  if (!set.has(d)) {
    d = new Date(Date.parse(`${d}T12:00:00+08:00`) - 864e5).toISOString().slice(0, 10);
  }
  while (set.has(d)) {
    cur++;
    d = new Date(Date.parse(`${d}T12:00:00+08:00`) - 864e5).toISOString().slice(0, 10);
  }
  let best = 0, run = 1;
  for (let i = 1; i < days.length; i++) {
    const gap = Math.round((Date.parse(`${days[i]}T12:00:00+08:00`) - Date.parse(`${days[i - 1]}T12:00:00+08:00`)) / 864e5);
    run = gap === 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  best = Math.max(best, run, cur);
  return JSON.stringify({
    today, current_streak_days: cur, longest_streak_days: best,
    active_days: days.length, total_sessions: sessions.length,
  });
}
