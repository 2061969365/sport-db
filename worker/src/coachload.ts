// 训练负荷（Edwards TRIMP）与会话合并：自包含纯函数。
// 故意不 import github.ts —— 并行开发期间避免互相牵制；Lead 之后统一口径。
// 注：显式 .ts 后缀是为了 node --test 能直接跑（tsconfig 已开 allowImportingTsExtensions）。

/** 只要求行是字符串字典：github.ts 的 Row 天然满足，测试也能直接造。 */
export type LoadRow = Record<string, string | undefined>;

export interface ZoneMinutes {
  /** 热身区（< 心率区间 1）分钟 */
  z1: number;
  /** 燃脂区分钟 */
  z2: number;
  /** 有氧区分钟 */
  z3: number;
  /** 无氧区分钟 */
  z4: number;
  /** 极限区分钟 */
  z5: number;
}

export interface LoadStats {
  /** 近 7 个自然日（含今天）的 TRIMP 合计 */
  trimp7: number;
  /** 近 28 个自然日（含今天）的 TRIMP 合计 */
  trimp28: number;
  /** 急慢性负荷比 = trimp7 / (trimp28 / 4)；分母 <= 0 时为 0 */
  acwr: number;
  /** 单调性 = 近 7 天日均负荷 / 标准差；标准差 <= 0 时为 0 */
  monotony: number;
  /** 应变 = trimp7 * monotony */
  strain: number;
  /** 近 7 天有训练记录的天数 */
  days7: number;
}

const ZONES = [
  { zone: "z1", key: "hrm_warm_up_duration" },
  { zone: "z2", key: "hrm_fat_burning_duration" },
  { zone: "z3", key: "hrm_aerobic_duration" },
  { zone: "z4", key: "hrm_anaerobic_duration" },
  { zone: "z5", key: "hrm_extreme_duration" },
] as const;

function num(v: unknown): number {
  const n = parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : 0;
}

function parseValueJson(row: LoadRow): Record<string, unknown> {
  const raw = row.value_json;
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(String(raw));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** value_json 里各心率区间时长（秒）→ 分钟。缺字段/坏 JSON 一律按 0。 */
export function zoneMinutes(row: LoadRow): ZoneMinutes {
  const v = parseValueJson(row);
  const out: ZoneMinutes = { z1: 0, z2: 0, z3: 0, z4: 0, z5: 0 };
  for (const { zone, key } of ZONES) {
    out[zone] = Math.max(0, num(v[key])) / 60;
  }
  return out;
}

/** 单条记录的 Edwards TRIMP：z1*1 + z2*2 + z3*3 + z4*4 + z5*5。 */
export function rowTrimp(row: LoadRow): number {
  const z = zoneMinutes(row);
  return z.z1 * 1 + z.z2 * 2 + z.z3 * 3 + z.z4 * 4 + z.z5 * 5;
}

/** 记录所属的北京日期；date 不是 YYYY-MM-DD 时退回 start_utc（秒）换算。 */
function bjDateOf(row: LoadRow): string {
  const d = String(row.date ?? "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const t = num(row.start_utc);
  if (t > 0) return new Date(t * 1000 + 8 * 36e5).toISOString().slice(0, 10);
  return "";
}

/** 北京时间的今天（YYYY-MM-DD） */
function bjToday(now: number): string {
  return new Date(now + 8 * 36e5).toISOString().slice(0, 10);
}

/** 纯日期字符串平移（不经过本地时区，避免 DST 干扰）。 */
function shift(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 864e5).toISOString().slice(0, 10);
}

/**
 * 近 7 / 28 天训练负荷。按北京日期聚合，跨项目（跑步+骑行…）都算。
 * 单调性用近 7 个自然日的日负荷（没有训练的日子记 0）计算；
 * 分母为 0 时 acwr / monotony 返回 0，调用方据此跳过信号，绝不除零。
 */
export function computeLoad(rows: LoadRow[], now = Date.now()): LoadStats {
  const today = bjToday(now);
  const start28 = shift(today, -27);
  const byDate = new Map<string, number>();
  const trainDays = new Set<string>();

  for (const r of rows) {
    const d = bjDateOf(r);
    if (!d || d < start28 || d > today) continue;
    trainDays.add(d);
    byDate.set(d, (byDate.get(d) ?? 0) + rowTrimp(r));
  }

  const daily = (d: string) => byDate.get(d) ?? 0;
  const win7 = Array.from({ length: 7 }, (_, i) => shift(today, -(6 - i)));
  const trimp7 = win7.reduce((a, d) => a + daily(d), 0);

  let trimp28 = 0;
  for (let i = 0; i < 28; i++) trimp28 += daily(shift(today, -i));

  const avg28 = trimp28 / 4;
  const acwr = avg28 > 0 ? trimp7 / avg28 : 0;

  const mean7 = trimp7 / 7;
  const variance = win7.reduce((a, d) => a + (daily(d) - mean7) ** 2, 0) / 7;
  const std = Math.sqrt(variance);
  const monotony = std > 0 ? mean7 / std : 0;

  return {
    trimp7,
    trimp28,
    acwr,
    monotony,
    strain: trimp7 * monotony,
    days7: win7.filter((d) => trainDays.has(d)).length,
  };
}

function weightedHr(a: LoadRow, b: LoadRow): string {
  const durA = num(a.duration_s), durB = num(b.duration_s);
  const hrA = num(a.avg_hr), hrB = num(b.avg_hr);
  if (hrA > 0 && hrB > 0) {
    if (durA + durB > 0) return String(Math.round((hrA * durA + hrB * durB) / (durA + durB)));
    return String(Math.round((hrA + hrB) / 2));
  }
  const one = hrA > 0 ? hrA : hrB;
  return one > 0 ? String(Math.round(one)) : "";
}

function combine<T extends LoadRow>(a: T, b: T): T {
  const durA = num(a.duration_s), durB = num(b.duration_s);
  const dur = durA + durB;
  const dist = num(a.distance_m) + num(b.distance_m);
  const start = Math.min(num(a.start_utc), num(b.start_utc));
  const end = Math.max(num(a.start_utc) + durA, num(b.start_utc) + durB);
  const pace = dist > 0 && dur > 0
    ? dur / (dist / 1000)
    : (num(a.avg_pace_s) || num(b.avg_pace_s));
  return {
    ...a,
    start_utc: String(start),
    end_utc: String(end),
    distance_m: String(dist),
    duration_s: String(dur),
    avg_hr: weightedHr(a, b),
    avg_pace_s: pace > 0 ? String(Math.round(pace)) : "",
  } as T;
}

/**
 * 合并「同日同 type、相邻间隔 < 30 分钟」的记录（间歇常被设备拆成多行）。
 * 距离/时长相加，avg_hr 按 duration_s 加权，配速按合并后的距离/时长重算。
 * 泛型只为保留调用方的行类型（如 github 的 Row），不引入依赖。
 */
export function mergeSessions<T extends LoadRow>(rows: T[]): T[] {
  const groups = new Map<string, T[]>();
  const loose: T[] = [];

  for (const r of rows) {
    const d = bjDateOf(r);
    const type = String(r.type ?? "");
    if (!d || !type || num(r.start_utc) <= 0) {
      loose.push(r);
      continue;
    }
    const key = `${d}|${type}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }

  const out: T[] = [...loose];
  for (const g of groups.values()) {
    g.sort((a, b) => num(a.start_utc) - num(b.start_utc));
    let cur: T | null = null;
    for (const r of g) {
      if (!cur) {
        cur = { ...r } as T;
        continue;
      }
      const curEnd = num(cur.start_utc) + num(cur.duration_s);
      if (num(r.start_utc) - curEnd < 1800) cur = combine(cur, r);
      else {
        out.push(cur);
        cur = { ...r } as T;
      }
    }
    if (cur) out.push(cur);
  }

  return out.sort((a, b) =>
    String(a.date ?? "").localeCompare(String(b.date ?? ""))
    || num(a.start_utc) - num(b.start_utc));
}

const RUN_TYPES = new Set(["outdoor_running", "indoor_running", "outdoor_run_class"]);

function fmtPaceSec(secPerKm: number): string {
  if (!Number.isFinite(secPerKm) || secPerKm <= 0) return "—";
  const rounded = Math.round(secPerKm);
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return `${m}'${String(s).padStart(2, "0")}"`;
}

export interface ZoneSummary {
  totalMin: number;
  z1: number;
  z2: number;
  z3: number;
  z4: number;
  z5: number;
  /** Z1+Z2 占比（0~100） */
  easyPct: number;
  /** Z4+Z5 占比（0~100） */
  hardPct: number;
}

/** 汇总多场记录的心率区间分钟数与低/高强度占比。 */
export function zoneSummary(rows: LoadRow[]): ZoneSummary {
  let z1 = 0, z2 = 0, z3 = 0, z4 = 0, z5 = 0;
  for (const r of rows) {
    const z = zoneMinutes(r);
    z1 += z.z1;
    z2 += z.z2;
    z3 += z.z3;
    z4 += z.z4;
    z5 += z.z5;
  }
  const totalMin = z1 + z2 + z3 + z4 + z5;
  return {
    totalMin: Math.round(totalMin),
    z1: Math.round(z1),
    z2: Math.round(z2),
    z3: Math.round(z3),
    z4: Math.round(z4),
    z5: Math.round(z5),
    easyPct: totalMin > 0 ? Math.round(((z1 + z2) / totalMin) * 100) : 0,
    hardPct: totalMin > 0 ? Math.round(((z4 + z5) / totalMin) * 100) : 0,
  };
}

/**
 * 基于全历史跑步记录计算真实跑力基线：
 * 1K/3K/5K/10K 最佳配速、最长单次、实测最高心率，以及推算的 E/T/I 参考训练区间。
 */
export function buildAbilityBaseline(rows: LoadRow[], now = Date.now()): string {
  const runs = rows.filter((r) => RUN_TYPES.has(String(r.type ?? "")) && num(r.distance_m) > 0);
  if (!runs.length) return "";

  const bestInBand = (minM: number, maxM: number) => {
    let best: { pace: number; km: number; date: string } | null = null;
    for (const r of runs) {
      const dist = num(r.distance_m);
      const dur = num(r.duration_s);
      if (dist < minM || dist > maxM || dur <= 0) continue;
      const pace = dur / (dist / 1000);
      if (pace < 120 || pace > 900) continue;
      if (!best || pace < best.pace) {
        best = { pace, km: dist / 1000, date: String(r.date ?? "") };
      }
    }
    return best;
  };

  const b1k = bestInBand(900, 1200);
  const b3k = bestInBand(2800, 3300);
  const b5k = bestInBand(4800, 5300);
  const b10k = bestInBand(9700, 10500);

  const merged = mergeSessions(runs);
  let longest: { km: number; date: string } | null = null;
  let fallback3k: { pace: number; km: number; date: string } | null = null;
  for (const r of merged) {
    const dist = num(r.distance_m);
    const dur = num(r.duration_s);
    const km = dist / 1000;
    if (!longest || km > longest.km) {
      longest = { km, date: String(r.date ?? "") };
    }
    if (dist >= 3000 && dur > 0) {
      const pace = dur / km;
      if (pace >= 120 && pace <= 900 && (!fallback3k || pace < fallback3k.pace)) {
        fallback3k = { pace, km, date: String(r.date ?? "") };
      }
    }
  }

  const yearAgo = shift(bjToday(now), -365);
  const pickMaxHr = (pool: LoadRow[]) => {
    let best = 0;
    for (const r of pool) {
      const hr = num(r.max_hr);
      if (hr >= 120 && hr <= 210 && hr > best) best = Math.round(hr);
    }
    return best;
  };
  // 优先用近 12 个月跑步记录的最高心率，避免被几年前的设备毛刺拉偏；没有再回退到全历史跑步记录。
  const maxHr = pickMaxHr(runs.filter((r) => String(r.date ?? "") >= yearAgo)) || pickMaxHr(runs);

  const parts: string[] = [];
  if (b1k) parts.push(`1K最佳 ${fmtPaceSec(b1k.pace)}/km(${b1k.date})`);
  if (b3k) parts.push(`3K最佳 ${fmtPaceSec(b3k.pace)}/km(${b3k.date})`);
  if (b5k) parts.push(`5K最佳 ${fmtPaceSec(b5k.pace)}/km(${b5k.date})`);
  if (b10k) parts.push(`10K最佳 ${fmtPaceSec(b10k.pace)}/km(${b10k.date})`);
  if (longest && longest.km > 0) parts.push(`最长单次 ${longest.km.toFixed(1)}km(${longest.date})`);
  if (maxHr > 0) parts.push(`实测最高心率 ${maxHr}`);

  const base5kPace = b5k?.pace
    ?? (b3k ? b3k.pace * 1.04 : undefined)
    ?? (b10k ? b10k.pace * 0.95 : undefined)
    ?? fallback3k?.pace;

  const zones: string[] = [];
  if (base5kPace) {
    const eLow = fmtPaceSec(base5kPace + 60);
    const eHigh = fmtPaceSec(base5kPace + 90);
    const tLow = fmtPaceSec(base5kPace + 15);
    const tHigh = fmtPaceSec(base5kPace + 25);
    const iLow = fmtPaceSec(Math.max(150, base5kPace - 10));
    const iHigh = fmtPaceSec(Math.max(155, base5kPace - 5));
    zones.push(`E轻松跑 ${eLow}~${eHigh}/km`, `T阈值 ${tLow}~${tHigh}/km`, `I间歇 ${iLow}~${iHigh}/km`);
  }
  if (maxHr > 0) {
    zones.push(`E心率上限≤${Math.round(maxHr * 0.75)}`, `T心率 ${Math.round(maxHr * 0.85)}~${Math.round(maxHr * 0.90)}`);
  }

  if (!parts.length && !zones.length) return "";
  const head = parts.length ? `能力基线（按历史记录推算，仅供参考）：${parts.join("；")}` : "能力基线（按历史记录推算，仅供参考）：";
  return zones.length ? `${head}\n参考训练区间：${zones.join("；")}` : head;
}

export interface SeriesPoint {
  hr?: string | number;
  cadence?: string | number;
  distance_m?: string | number;
  offset_s?: string | number;
  t?: string | number;
}

export interface KmSplit {
  label: string;
  distM: number;
  durS: number;
  paceSec: number;
  avgHr: number;
  avgCad: number;
}

export interface KmSplitAnalysis {
  splits: KmSplit[];
  firstHalfPaceSec?: number;
  secondHalfPaceSec?: number;
  firstHalfHr?: number;
  secondHalfHr?: number;
  paHrDecouplingPct?: number;
  paceTrend?: string;
}

/**
 * 从单场秒级明细（data/series_sec/YYYY/<id>.csv）计算真实每公里配速分段与 Pa:HR 有氧解耦率。
 * 自动识别小米云端每秒 distance_m 的 0.1m（分米）或 1m 单位，避免单位错配。
 */
export function computeKmSplits(workout: LoadRow, seriesRows?: SeriesPoint[]): KmSplitAnalysis | null {
  if (!Array.isArray(seriesRows) || seriesRows.length < 20) return null;
  const rawDists = seriesRows.map((r) => {
    const v = num(r.distance_m);
    return v > 0 ? v : 0;
  });
  const rawSum = rawDists.reduce((a, b) => a + b, 0);
  if (rawSum <= 0) return null;

  const wDist = num(workout.distance_m);
  let scale = 1;
  if (wDist > 0) {
    const ratio = rawSum / wDist;
    if (ratio >= 8.5 && ratio <= 11.5) scale = wDist / rawSum; // 小米云端 0.1m（分米）增量
    else if (ratio >= 0.85 && ratio <= 1.15) scale = wDist / rawSum; // 米增量
    else return null;
  } else {
    const avgInc = rawSum / Math.max(1, rawDists.filter((d) => d > 0).length);
    scale = avgInc > 12 ? 0.1 : 1;
  }

  const totalM = rawSum * scale;
  if (totalM < 800) return null;

  const t0 = num(seriesRows[0].t);
  const offOf = (idx: number): number => {
    const r = seriesRows[idx];
    if (r.offset_s !== undefined && r.offset_s !== "") {
      const o = Number(r.offset_s);
      if (Number.isFinite(o) && o >= 0) return o;
    }
    const tv = num(r.t);
    if (tv > 0 && t0 > 0) return Math.max(0, tv - t0);
    return idx;
  };

  const splits: KmSplit[] = [];
  let cumM = 0;
  let kmIdx = 1;
  let segStartT = offOf(0);
  let segStartM = 0;
  let segHrs: number[] = [];
  let segCads: number[] = [];

  // 同时按半程距离（totalM / 2）统计前后半程速度与心率，用于真 Pa:HR 解耦
  const halfM = totalM / 2;
  let halfCrossT = -1;
  let halfCrossM = 0;
  const firstHrs: number[] = [];
  const secondHrs: number[] = [];

  for (let i = 0; i < seriesRows.length; i++) {
    const d = rawDists[i] * scale;
    const prevCum = cumM;
    cumM += d;
    const curT = offOf(i);
    const hr = num(seriesRows[i].hr);
    const cad = num(seriesRows[i].cadence);

    if (hr > 0) {
      segHrs.push(hr);
      if (cumM <= halfM) firstHrs.push(hr);
      else secondHrs.push(hr);
    }
    if (cad > 0) segCads.push(cad);

    if (halfCrossT < 0 && cumM >= halfM) {
      halfCrossT = curT;
      halfCrossM = cumM;
    }

    while (cumM >= kmIdx * 1000) {
      const targetM = kmIdx * 1000;
      const dt = Math.max(1, curT - segStartT);
      const segDist = Math.max(1, targetM - segStartM);
      const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
      splits.push({
        label: `${kmIdx}K`,
        distM: Math.round(segDist),
        durS: Math.round(dt),
        paceSec: dt / (segDist / 1000),
        avgHr: avg(segHrs),
        avgCad: avg(segCads),
      });
      kmIdx++;
      segStartT = curT;
      segStartM = targetM;
      segHrs = [];
      segCads = [];
      if (prevCum >= targetM) break;
    }
  }

  // 尾段余距 >= 200m 且用时 >= 20s 才保留，避免最后几米噪声
  const endT = offOf(seriesRows.length - 1);
  const remM = cumM - segStartM;
  const remDt = endT - segStartT;
  if (remM >= 200 && remDt >= 20) {
    const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
    splits.push({
      label: `尾段${(remM / 1000).toFixed(2)}K`,
      distM: Math.round(remM),
      durS: Math.round(remDt),
      paceSec: remDt / (remM / 1000),
      avgHr: avg(segHrs),
      avgCad: avg(segCads),
    });
  }

  if (!splits.length) return null;

  const out: KmSplitAnalysis = { splits };
  const startT0 = offOf(0);
  if (totalM >= 2000 && halfCrossT > startT0 && endT > halfCrossT && firstHrs.length >= 10 && secondHrs.length >= 10) {
    const dt1 = halfCrossT - startT0;
    const dt2 = endT - halfCrossT;
    const d1 = halfCrossM;
    const d2 = totalM - halfCrossM;
    if (d1 > 0 && d2 > 0 && dt1 > 0 && dt2 > 0) {
      const p1 = dt1 / (d1 / 1000);
      const p2 = dt2 / (d2 / 1000);
      const hr1 = firstHrs.reduce((a, b) => a + b, 0) / firstHrs.length;
      const hr2 = secondHrs.reduce((a, b) => a + b, 0) / secondHrs.length;
      const ef1 = (d1 / dt1) / hr1;
      const ef2 = (d2 / dt2) / hr2;
      const decPct = ef1 > 0 ? ((ef1 - ef2) / ef1) * 100 : 0;
      const paceDiff = p2 - p1; // 负值=后半更快（负配速）
      out.firstHalfPaceSec = p1;
      out.secondHalfPaceSec = p2;
      out.firstHalfHr = Math.round(hr1);
      out.secondHalfHr = Math.round(hr2);
      out.paHrDecouplingPct = Math.round(decPct * 10) / 10;
      if (paceDiff <= -3) out.paceTrend = `负配速（后半快 ${Math.abs(Math.round(paceDiff))} 秒/km）`;
      else if (paceDiff >= 5) out.paceTrend = `正配速掉速（后半慢 ${Math.round(paceDiff)} 秒/km）`;
      else out.paceTrend = `匀速（前后差 ${Math.abs(Math.round(paceDiff))} 秒/km）`;
    }
  }
  return out;
}

/** 把每公里分段格式化成紧凑文本块（供 workout_series 工具直接展示给模型）。 */
export function formatKmSplitsBlock(workout: LoadRow, seriesRows?: SeriesPoint[]): string {
  const res = computeKmSplits(workout, seriesRows);
  if (!res || !res.splits.length) return "";
  const lines = res.splits.map((s) =>
    `  ${s.label.padEnd(4)} ${fmtPaceSec(s.paceSec)}/km`
    + `${s.avgHr ? `  HR${s.avgHr}` : ""}`
    + `${s.avgCad ? `  ${s.avgCad}spm` : ""}`,
  );
  return lines.join("\n");
}

/** 从单场记录及 value_json 提取跑姿与配速极值（均步频、峰值步频、均步幅、最快~最慢配速）。 */
export function runningFormMetrics(workout: LoadRow): string {
  const dist = num(workout.distance_m);
  const dur = num(workout.duration_s);
  const steps = num(workout.steps);
  let vj: Record<string, unknown> = {};
  try { vj = workout.value_json ? JSON.parse(workout.value_json) as Record<string, unknown> : {}; } catch { vj = {}; }

  const rawCad = num(workout.cadence);
  const calcCad = steps > 0 && dur >= 60 ? Math.round(steps / (dur / 60)) : 0;
  const avgCad = rawCad >= 120 && rawCad <= 220 ? Math.round(rawCad) : (calcCad >= 120 && calcCad <= 220 ? calcCad : 0);
  const maxCad = num(vj.max_cadence);

  const rawStride = num(workout.avg_stride);
  const calcStride = dist > 0 && steps > 0 ? dist / steps : 0;
  const avgStride = rawStride >= 0.5 && rawStride <= 2.5 ? rawStride : (calcStride >= 0.5 && calcStride <= 2.5 ? calcStride : 0);

  const pA = num(vj.max_pace);
  const pB = num(vj.min_pace);
  const validPaces = [pA, pB].filter((p) => p >= 120 && p <= 900);
  const fastPace = validPaces.length ? Math.min(...validPaces) : 0;
  const slowPace = validPaces.length >= 2 ? Math.max(...validPaces) : 0;

  const bits: string[] = [];
  if (avgCad > 0) {
    bits.push(`均步频 ${avgCad} spm${maxCad >= 130 && maxCad <= 240 ? `（峰值 ${Math.round(maxCad)}）` : ""}`);
  }
  if (avgStride > 0) bits.push(`均步幅 ${avgStride.toFixed(2)}m`);
  if (fastPace > 0 && slowPace > fastPace + 3) {
    bits.push(`配速极值 ${fmtPaceSec(fastPace)}~${fmtPaceSec(slowPace)}/km`);
  }
  return bits.length ? `跑姿：${bits.join("，")}` : "";
}

/**
 * 单场训练解耦与区间诊断（纯函数）：
 * - 从 workout.value_json 汇总本场 Z1-2 / Z3 / Z4-5 分钟与占比；
 * - 若有逐秒 distance_m，优先算真实前后半程配速差 + Pa:HR 有氧解耦（EF=速度/心率），避免把负配速提速误判成漂移；
 * - 否则回退到前后半程纯心率对比，并附起跑急冲、尾段峰值、步频与跑姿摘要。
 */
export function analyzeRunDecoupling(workout: LoadRow, seriesRows?: SeriesPoint[]): string {
  const bits: string[] = [];
  const z = zoneMinutes(workout);
  const total = z.z1 + z.z2 + z.z3 + z.z4 + z.z5;
  if (total >= 1) {
    const easy = z.z1 + z.z2;
    const mid = z.z3;
    const hard = z.z4 + z.z5;
    const pct = (v: number) => Math.round((v / total) * 100);
    bits.push(
      `区间分布：Z1-2 ${pct(easy)}%(${Math.round(easy)}分) / Z3 ${pct(mid)}%(${Math.round(mid)}分) / Z4-5 ${pct(hard)}%(${Math.round(hard)}分)`,
    );
  }

  const splitRes = computeKmSplits(workout, seriesRows);
  if (splitRes?.firstHalfPaceSec && splitRes.secondHalfPaceSec && splitRes.firstHalfHr && splitRes.secondHalfHr) {
    const dec = splitRes.paHrDecouplingPct ?? 0;
    const sign = dec >= 0 ? "+" : "";
    const evalTag = Math.abs(dec) <= 5 ? "有氧效率稳" : dec > 5 ? "后半程有氧效率下降" : "后半程效率反而提升";
    bits.push(
      `前后半程：${fmtPaceSec(splitRes.firstHalfPaceSec)}/km(HR${splitRes.firstHalfHr}) → `
      + `${fmtPaceSec(splitRes.secondHalfPaceSec)}/km(HR${splitRes.secondHalfHr})，`
      + `${splitRes.paceTrend}；真 Pa:HR 解耦 ${sign}${dec.toFixed(1)}%（${evalTag}）`,
    );
  }

  if (Array.isArray(seriesRows) && seriesRows.length >= 6) {
    const hrs = seriesRows.map((r) => num(r.hr)).filter((n) => n > 0);
    if (hrs.length >= 6) {
      const mid = Math.floor(hrs.length / 2);
      const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
      const h1 = avg(hrs.slice(0, mid));
      const h2 = avg(hrs.slice(mid));
      if (!splitRes?.firstHalfPaceSec) {
        const diff = h2 - h1;
        const diffPct = h1 > 0 ? (diff / h1) * 100 : 0;
        const sign = diff >= 0 ? "+" : "";
        bits.push(
          `前后半程心率：${Math.round(h1)} → ${Math.round(h2)} bpm（${sign}${Math.round(diff)} / ${sign}${diffPct.toFixed(1)}%，无逐秒距离仅供参考）`,
        );
      }
      // 热身/起跑急冲检测：分钟级看前 3 分钟，秒级看前 180 秒（60~180s）
      if (hrs.length >= 8) {
        const isSec = hrs.length >= 120;
        const earlySlice = isSec ? hrs.slice(60, Math.min(180, hrs.length)) : hrs.slice(1, Math.min(4, hrs.length));
        const earlyMax = earlySlice.length ? Math.max(...earlySlice) : 0;
        const peak = Math.max(...hrs);
        const peakIdx = hrs.lastIndexOf(peak);
        if (earlyMax >= 165 && earlyMax >= h1 - 2) {
          bits.push(`起跑前3分钟心率即达 ${Math.round(earlyMax)} bpm（起跑偏急/热身偏少）`);
        }
        if (peak >= 175 && peakIdx >= Math.floor(hrs.length * 0.7)) {
          const where = isSec ? `第 ${Math.round((peakIdx + 1) / 60)} 分钟` : `第 ${peakIdx + 1}/${hrs.length} 段`;
          bits.push(`后段峰值心率 ${Math.round(peak)} bpm（${where}）`);
        }
      }
    }
    const cads = seriesRows.map((r) => num(r.cadence)).filter((n) => n > 0);
    if (cads.length >= 6) {
      const mid = Math.floor(cads.length / 2);
      const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
      const c1 = Math.round(avg(cads.slice(0, mid)));
      const c2 = Math.round(avg(cads.slice(mid)));
      if (Math.abs(c2 - c1) >= 2) {
        bits.push(`步频：前半 ${c1} → 后半 ${c2} spm`);
      }
    }
  }

  const form = runningFormMetrics(workout);
  if (form) bits.push(form);

  return bits.join("；");
}

/** 推算近 12 个月跑步实测最高心率（过滤 >210 毛刺，缺失返回 0）。 */
export function estimateMaxHr(rows: LoadRow[], now = Date.now()): number {
  const runs = rows.filter((r) => RUN_TYPES.has(String(r.type ?? "")) && num(r.distance_m) > 0);
  if (!runs.length) return 0;
  const yearAgo = shift(bjToday(now), -365);
  const pick = (pool: LoadRow[]) => {
    let best = 0;
    for (const r of pool) {
      const hr = num(r.max_hr);
      if (hr >= 120 && hr <= 210 && hr > best) best = Math.round(hr);
    }
    return best;
  };
  return pick(runs.filter((r) => String(r.date ?? "") >= yearAgo)) || pick(runs);
}

/** 单次跑步强度标签：帮助模型一眼识别近期硬课，避免只看 ACWR 漏掉 72h 内的高强度课。 */
export function sessionIntensityTag(row: LoadRow, maxHr: number): string {
  if (!RUN_TYPES.has(String(row.type ?? ""))) return "";
  const hr = num(row.avg_hr);
  const km = num(row.distance_m) / 1000;
  if (hr <= 0 || maxHr <= 0) return "";
  const ratio = hr / maxHr;
  if (ratio >= 0.85 || (km >= 8 && ratio >= 0.82)) return "[高强度/阈值]";
  if (ratio >= 0.78) return "[混氧/中等]";
  return "[轻松有氧]";
}

/** 周一锚定（YYYY-MM-DD → 所在周一 YYYY-MM-DD）。 */
function mondayOf(dateStr: string): string {
  const t = new Date(`${dateStr}T00:00:00Z`).getTime();
  const dow = (new Date(t).getUTCDay() + 6) % 7;
  return new Date(t - dow * 864e5).toISOString().slice(0, 10);
}

/** 近 N 周（默认 4 周）跑步周跑量走势，供快照与月度诊断复用。 */
export function recentWeeklyKm(
  rows: LoadRow[], weeks = 4, now = Date.now(),
): Array<{ weekStart: string; km: number; runs: number; avgHr: number; hardRuns: number }> {
  const today = bjToday(now);
  const thisMon = mondayOf(today);
  const maxHr = estimateMaxHr(rows, now);
  const mergedRuns = mergeSessions(rows.filter((r) => RUN_TYPES.has(String(r.type ?? ""))));
  const out: Array<{ weekStart: string; km: number; runs: number; avgHr: number; hardRuns: number }> = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const ws = shift(thisMon, -7 * i);
    const we = i === 0 ? today : shift(ws, 6);
    const list = mergedRuns.filter((r) => {
      const d = bjDateOf(r);
      return d >= ws && d <= we;
    });
    const km = list.reduce((a, r) => a + num(r.distance_m), 0) / 1000;
    const hrs = list.map((r) => num(r.avg_hr)).filter((h) => h > 0);
    const avgHr = hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : 0;
    const hardRuns = list.filter((r) => sessionIntensityTag(r, maxHr) === "[高强度/阈值]").length;
    out.push({ weekStart: ws, km: Math.round(km * 10) / 10, runs: list.length, avgHr, hardRuns });
  }
  return out;
}

/**
 * 一站式月度训练结构诊断（纯函数，供 analyze_training(mode="diagnosis") 一次拿全）：
 * 整合窗口汇总 + Z1~Z5 区间分布 + 近 6 周周跑量/硬课趋势 + 合并后的逐次训练清单（带强度标签），
 * 让模型复盘与出方案只需 1 轮并行工具调用，不再分 2~3 步挤牙膏。
 */
export function buildTrainingDiagnosis(rows: LoadRow[], days = 30, now = Date.now()): string {
  const n = Math.max(7, Math.min(90, Math.trunc(days || 30)));
  const today = bjToday(now);
  const from = shift(today, -(n - 1));
  const maxHr = estimateMaxHr(rows, now);
  const winRows = rows.filter((r) => {
    const d = bjDateOf(r);
    return d >= from && d <= today;
  });
  const winRuns = winRows.filter((r) => RUN_TYPES.has(String(r.type ?? "")));
  const merged = mergeSessions(winRuns);
  const kmTotal = merged.reduce((a, r) => a + num(r.distance_m), 0) / 1000;
  const durTotal = merged.reduce((a, r) => a + num(r.duration_s), 0);
  const avgPace = kmTotal > 0 && durTotal > 0 ? `${fmtPaceSec(durTotal / kmTotal)}/km` : "—";
  const hrs = merged.map((r) => num(r.avg_hr)).filter((h) => h > 0);
  const avgHr = hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : 0;
  const zs = zoneSummary(winRows);
  const load = computeLoad(rows, now);

  const lines: string[] = [
    `训练结构诊断（近 ${n} 天：${from} ~ ${today}）：`,
    `- 跑步合计：${merged.length} 场（原始 ${winRuns.length} 条），${kmTotal.toFixed(1)}km，均配 ${avgPace}${avgHr ? `，均心率 ${avgHr}` : ""}`,
    `- 负荷与区间：近7天 TRIMP ${Math.round(load.trimp7)} / ACWR ${load.acwr.toFixed(2)}${zs.totalMin > 0 ? `；Z1-2 ${zs.easyPct}%(${zs.z1 + zs.z2}分) / Z3 ${Math.round((zs.z3 / zs.totalMin) * 100)}%(${zs.z3}分) / Z4-5 ${zs.hardPct}%(${zs.z4 + zs.z5}分)` : ""}`,
  ];

  const weeks = recentWeeklyKm(rows, Math.min(8, Math.max(4, Math.ceil(n / 7) + 1)), now);
  lines.push("- 近几周跑量走势（周一锚定）：" + weeks.map((w, idx) => {
    const label = idx === weeks.length - 1 ? "本周" : `${w.weekStart.slice(5)}周`;
    return `${label} ${w.km}km(${w.runs}次${w.hardRuns ? `/硬课${w.hardRuns}` : ""}${w.avgHr ? `/HR${w.avgHr}` : ""})`;
  }).join(" → "));

  if (merged.length) {
    lines.push("- 合并后的逐次跑步（新→旧，最多 15 场）：");
    for (const r of [...merged].reverse().slice(0, 15)) {
      const km = num(r.distance_m) / 1000;
      const dur = num(r.duration_s);
      const pace = km > 0 && dur > 0 ? ` ${fmtPaceSec(dur / km)}/km` : "";
      const hr = num(r.avg_hr) ? ` HR${Math.round(num(r.avg_hr))}` : "";
      const tag = sessionIntensityTag(r, maxHr);
      const steps = num(r.steps);
      const cad = num(r.cadence) || (steps > 0 && dur >= 60 ? Math.round(steps / (dur / 60)) : 0);
      const cadTxt = cad >= 120 && cad <= 220 ? ` ${cad}spm` : "";
      lines.push(`  · ${bjDateOf(r)} ${km.toFixed(2)}km${dur ? ` ${Math.round(dur / 60)}分` : ""}${pace}${hr}${cadTxt}${tag ? ` ${tag}` : ""}`);
    }
  }
  return lines.join("\n");
}
