// 同步追踪、能力基线、快照合并、结构化恢复状态与 query_workouts 过滤排序测试。
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffNewWorkouts, formatSyncDiff, formatSyncSummary, toolQueryWorkouts, type Row } from "../src/github.ts";
import { buildAbilityBaseline } from "../src/coachload.ts";
import { buildSnapshot } from "../src/proactive.ts";
import { isRecoveryProfile } from "../src/profile.ts";

function makeRow(over: Partial<Record<string, string>>): Row {
  return {
    id: over.id ?? `id-${over.date}-${over.distance_m ?? "5000"}`,
    date: over.date ?? "2026-12-01",
    type: over.type ?? "outdoor_running",
    distance_m: over.distance_m ?? "5000",
    duration_s: over.duration_s ?? "1500",
    avg_pace_s: over.avg_pace_s ?? "300",
    avg_hr: over.avg_hr ?? "155",
    max_hr: over.max_hr ?? "180",
    start_utc: over.start_utc ?? "",
    value_json: over.value_json ?? "",
    _year: (over.date ?? "2026-12-01").slice(0, 4),
    ...over,
  } as Row;
}

test("diffNewWorkouts & formatSyncDiff：识别新增、去重与空新增文案", () => {
  const beforeIds = ["r1", "r2"];
  const after = [
    makeRow({ id: "r1", date: "2026-12-04" }),
    makeRow({ id: "r2", date: "2026-12-05" }),
    makeRow({ id: "r3", date: "2026-12-06", distance_m: "5200", duration_s: "1430", avg_hr: "158" }),
  ];
  const added = diffNewWorkouts(beforeIds, after);
  assert.equal(added.length, 1);
  assert.equal(added[0].id, "r3");

  const msg = formatSyncDiff(added);
  assert.match(msg, /新增 1 条/);
  assert.match(msg, /2026-12-06 outdoor_running 5\.20km 24分钟 4'35[”"]\/km HR158/);
  assert.match(formatSyncDiff([]), /暂无新增运动记录/);

  // 传入 sinceDate 时，只统计窗口内的新增，忽略早于窗口的历史旧记录
  const withOld = [
    makeRow({ id: "old-2023", date: "2023-10-01" }),
    makeRow({ id: "old-1101", date: "2026-11-01" }),
    ...after,
  ];
  const scoped = diffNewWorkouts(beforeIds, withOld, "2026-11-22");
  assert.deepEqual(scoped.map((r) => r.id), ["r3"]);

  // 超过 15 条时只展示最新 15 条，防止刷屏
  const many = Array.from({ length: 20 }, (_, i) =>
    makeRow({ id: `m-${i}`, date: `2026-12-${String(i + 1).padStart(2, "0")}` }));
  const capped = formatSyncDiff(many);
  assert.match(capped, /新增 20 条记录/);
  assert.match(capped, /仅展示最新 15 条，其余 5 条已省略/);
  assert.doesNotMatch(capped, /2026-12-01 /);
  assert.match(capped, /2026-12-20 /);
});

test("formatSyncSummary：同场间歇合并为一行精简摘要，多场次按上限折叠", () => {
  assert.match(formatSyncSummary([]), /暂无新增运动记录/);

  // 1 段热身 + 4×300m 间歇（同一天、相邻间隔 <30 分钟）→ 合并成一行，不平铺 5 条原始明细
  const baseUtc = 1797152986;
  const intervalSession = [
    makeRow({ id: "s1", date: "2026-12-13", start_utc: String(baseUtc), distance_m: "2400", duration_s: "895", avg_hr: "145" }),
    makeRow({ id: "s2", date: "2026-12-13", start_utc: String(baseUtc + 1156), distance_m: "300", duration_s: "57", avg_hr: "165" }),
    makeRow({ id: "s3", date: "2026-12-13", start_utc: String(baseUtc + 1318), distance_m: "300", duration_s: "82", avg_hr: "170" }),
    makeRow({ id: "s4", date: "2026-12-13", start_utc: String(baseUtc + 1503), distance_m: "300", duration_s: "59", avg_hr: "174" }),
    makeRow({ id: "s5", date: "2026-12-13", start_utc: String(baseUtc + 1651), distance_m: "300", duration_s: "85", avg_hr: "176" }),
  ];
  const oneLine = formatSyncSummary(intervalSession);
  assert.equal(oneLine.split("\n").length, 1);
  assert.match(oneLine, /^✅ 已同步 2026-12-13 跑步（5 段） 3\.60km 20分钟 均配 5'27[”"]\/km 均心率 151$/);

  // 单场普通跑不显示“（1 段）”
  const single = formatSyncSummary([
    makeRow({ id: "r10", date: "2026-12-10", start_utc: "1796890000", distance_m: "10000", duration_s: "2510", avg_hr: "173" }),
  ]);
  assert.match(single, /^✅ 已同步 2026-12-10 跑步 10\.00km 42分钟 均配 4'11[”"]\/km 均心率 173$/);

  // 多场次超过上限时折叠
  const manyDays = Array.from({ length: 7 }, (_, i) =>
    makeRow({ id: `d-${i}`, date: `2026-12-0${i + 1}`, start_utc: String(1796000000 + i * 86400) }));
  const multi = formatSyncSummary(manyDays, 5);
  assert.match(multi, /✅ 已同步 7 次训练：/);
  assert.match(multi, /仅展示最新 5 次，其余 2 次已省略/);
  assert.doesNotMatch(multi, /2026-12-01/);
  assert.match(multi, /2026-12-07/);
});

test("buildAbilityBaseline：准确算出各距离最佳、最高心率与 E/T/I 区间", () => {
  const rows = [
    makeRow({ id: "a1", date: "2026-10-24", distance_m: "1000", duration_s: "190", max_hr: "185" }), // 3'10"
    makeRow({ id: "a5", date: "2026-11-16", distance_m: "5010", duration_s: "1192", max_hr: "190" }), // 3'58"
    makeRow({ id: "aL", date: "2026-11-21", distance_m: "8010", duration_s: "2249", max_hr: "183" }),
  ];
  const out = buildAbilityBaseline(rows);
  assert.match(out, /1K最佳 3'10"\/km\(2026-10-24\)/);
  assert.match(out, /5K最佳 3'58"\/km\(2026-11-16\)/);
  assert.match(out, /最长单次 8\.0km\(2026-11-21\)/);
  assert.match(out, /实测最高心率 190/);
  assert.match(out, /E轻松跑 4'58"~5'28"\/km/);
  assert.match(out, /T阈值 4'13"~4'23"\/km/);
  assert.match(out, /E心率上限≤143/);
  assert.equal(buildAbilityBaseline([]), "");
});

test("buildSnapshot：合并同场间歇，并输出负荷、区间占比与能力基线", () => {
  const now = Date.parse("2026-12-06T10:00:00+08:00");
  const tBase = Math.floor(Date.parse("2026-12-05T08:00:00+08:00") / 1000);
  const zones = JSON.stringify({
    hrm_warm_up_duration: 600,
    hrm_fat_burning_duration: 1200,
    hrm_aerobic_duration: 600,
    hrm_anaerobic_duration: 300,
    hrm_extreme_duration: 0,
  });
  const rows = [
    makeRow({ id: "prev", date: "2026-12-01", distance_m: "6000", duration_s: "1800", avg_hr: "152", value_json: zones }),
    makeRow({ id: "i1", date: "2026-12-05", start_utc: String(tBase), distance_m: "1000", duration_s: "210", avg_hr: "162", value_json: zones }),
    makeRow({ id: "i2", date: "2026-12-05", start_utc: String(tBase + 400), distance_m: "1000", duration_s: "212", avg_hr: "166" }),
  ];
  const snap = buildSnapshot(rows, now);
  assert.match(snap, /负荷与强度：近7天 TRIMP/);
  assert.match(snap, /ACWR/);
  assert.match(snap, /Z1-2 占比/);
  assert.match(snap, /能力基线/);
  // i1 和 i2 应合并为 2.00km 的一条记录，不再拆成两条占最近 5 次
  assert.match(snap, /- 2026-12-05 outdoor_running 2\.00km/);
});

test("isRecoveryProfile：只认当前训练阶段字段，不受其他文本干扰", () => {
  assert.equal(isRecoveryProfile("## 当前目标与状态\n- 当前训练阶段：交叉训练（膝痛恢复）"), true);
  assert.equal(isRecoveryProfile("## 当前目标与状态\n- 当前训练阶段：伤停恢复"), true);
  assert.equal(isRecoveryProfile("## 当前目标与状态\n- 当前训练阶段：正常训练\n- 伤病史：以前有过交叉训练"), false);
});

test("toolQueryWorkouts：支持 min_km/max_km 与 fastest/longest 排序", () => {
  const rows = [
    makeRow({ id: "slow8", date: "2026-11-01", distance_m: "8000", duration_s: "2400", avg_pace_s: "300" }),
    makeRow({ id: "fast5", date: "2026-11-16", distance_m: "5010", duration_s: "1192", avg_pace_s: "238" }),
    makeRow({ id: "short1", date: "2026-11-20", distance_m: "1000", duration_s: "190", avg_pace_s: "190" }),
  ];
  const fastest3kPlus = JSON.parse(toolQueryWorkouts(rows, { min_km: 4.5, max_km: 5.5, sort: "fastest" })) as {
    total: number; rows: Array<{ id: string }>;
  };
  assert.equal(fastest3kPlus.total, 1);
  assert.equal(fastest3kPlus.rows[0].id, "fast5");

  const longest = JSON.parse(toolQueryWorkouts(rows, { sort: "longest", limit: 2 })) as {
    rows: Array<{ id: string }>;
  };
  assert.deepEqual(longest.rows.map((r) => r.id), ["slow8", "fast5"]);
});
