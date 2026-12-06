// 10 项审查修复的回归测试：配速进位、快照合并与骑行时速、近12个月心率基线、
// 计划漏练权重、图片标记范围、同日补录去重、跨年日报、大状态写回与路由鉴权。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fmtPace, loadDailySummary, toolAppendWorkout, type Row } from "../src/github.ts";
import { buildAbilityBaseline } from "../src/coachload.ts";
import { buildSnapshot } from "../src/proactive.ts";
import { planSignals } from "../src/plan.ts";
import { hasRecentImageMarker } from "../src/imageparts.ts";
import { writeStateJson } from "../src/state.ts";
import { installFetch, makeEnv, makeSql, makeStore } from "./helpers.ts";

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

test("fmtPace(299.6) 正确进位为 5'00\"，不会出现 4'60\"", () => {
  assert.equal(fmtPace(299.6), "5'00”/km");
  assert.equal(fmtPace(239.8), "4'00”/km");
});

test("buildSnapshot：本周次数按 session 合并，骑行显示 km/h", () => {
  const now = Date.parse("2026-12-06T12:00:00+08:00");
  const t0 = Math.floor(Date.parse("2026-12-03T07:00:00+08:00") / 1000);
  const rows = [
    makeRow({ id: "i1", date: "2026-12-03", start_utc: String(t0), distance_m: "1000", duration_s: "210", avg_hr: "162" }),
    makeRow({ id: "i2", date: "2026-12-03", start_utc: String(t0 + 400), distance_m: "1000", duration_s: "210", avg_hr: "166" }),
    makeRow({ id: "r1", date: "2026-12-02", start_utc: String(t0 - 86400), distance_m: "5000", duration_s: "1498", avg_hr: "160" }),
    makeRow({ id: "bike", date: "2026-11-29", type: "outdoor_riding", distance_m: "20000", duration_s: "3600", avg_hr: "138" }),
  ];
  const snap = buildSnapshot(rows, now);
  // 12-03 的 2 段合并为 1 次，加上 12-02 共 2 次
  assert.match(snap, /本周（2026-11-30~2026-12-06）：跑 2 次/);
  // 1498s / 5km = 299.6s/km -> 5'00"
  assert.match(snap, /5'00"\/km/);
  // 骑行显示时速 km/h，不显示 /km
  assert.match(snap, /2026-11-29 outdoor_riding 20\.00km 60分钟 20\.0km\/h/);
  assert.doesNotMatch(snap, /outdoor_riding[^\n]+\/km/);
});

test("buildAbilityBaseline：最高心率优先近12个月跑步记录，忽略3年前214毛刺", () => {
  const now = Date.parse("2026-12-06T12:00:00+08:00");
  const rows = [
    makeRow({ id: "old-spike", date: "2023-11-21", distance_m: "3120", duration_s: "900", max_hr: "214" }),
    makeRow({ id: "bike-spike", date: "2026-06-01", type: "outdoor_riding", distance_m: "18000", duration_s: "3200", max_hr: "213" }),
    makeRow({ id: "recent-5k", date: "2026-11-16", distance_m: "5010", duration_s: "1192", max_hr: "190" }),
    makeRow({ id: "recent-max", date: "2026-12-03", distance_m: "1000", duration_s: "200", max_hr: "201" }),
  ];
  const out = buildAbilityBaseline(rows, now);
  assert.match(out, /实测最高心率 201/);
  assert.doesNotMatch(out, /214|213/);
  assert.match(out, /E心率上限≤151/);
});

test("planSignals：漏练信号权重 >= 75，不会被 proactiveCheck 过滤掉", () => {
  const sigs = planSignals({
    name: "测试",
    created: "2026-12-01",
    sessions: [{ date: "2026-12-05", type: "easy", target: "6km", status: "planned" }],
  }, "2026-12-06");
  assert.equal(sigs.length, 1);
  assert.ok(sigs[0].weight >= 75, `expected weight >= 75, got ${sigs[0].weight}`);
});

test("hasRecentImageMarker：只检查最近 4 条消息，历史旧标记不触发切图模型", () => {
  const oldBody = JSON.stringify({
    messages: [
      { role: "assistant", content: "看图：@@IMG@@https://raw.githubusercontent.com/o/r/main/images/a.jpg" },
      { role: "user", content: "1" },
      { role: "assistant", content: "2" },
      { role: "user", content: "3" },
      { role: "assistant", content: "4" },
    ],
  });
  assert.equal(hasRecentImageMarker(oldBody), false);

  const recentBody = JSON.stringify({
    messages: [
      { role: "user", content: "1" },
      { role: "assistant", content: "看图：@@IMG@@https://raw.githubusercontent.com/o/r/main/images/a.jpg" },
    ],
  });
  assert.equal(hasRecentImageMarker(recentBody), true);
});

test("toolAppendWorkout：支持 source=image 且同日同距离补录两次生成不同 ID", async () => {
  const existing = makeRow({
    id: "manual-1796529600-outdoor_running-5000",
    date: "2026-12-06",
    distance_m: "5000",
    duration_s: "1500",
  });
  const csv = "id,date,type,category,distance_m,duration_s,source\n"
    + `${existing.id},2026-12-06,outdoor_running,outdoor_running,5000,1500,manual\n`;
  const store = makeStore({ "data/workouts/2026.csv": { text: csv, sha: "s0" } });
  installFetch(store);
  const env = makeEnv();
  const sql = makeSql();

  const outManual = await toolAppendWorkout(env, [existing], {
    type: "outdoor_running",
    date: "2026-12-06",
    distance_m: 5000,
    duration_s: 1520,
    confirmed: true,
  }, sql);
  assert.match(outManual, /manual-1796529600-outdoor_running-5000-2/);

  const outImg = await toolAppendWorkout(env, [existing], {
    type: "outdoor_running",
    date: "2026-12-06",
    distance_m: 5000,
    duration_s: 1510,
    source: "image",
    confirmed: true,
  }, sql);
  assert.match(outImg, /image-1796529600-outdoor_running-5000/);
  assert.match(store.text("data/workouts/2026.csv"), /,image(\r?\n|,)/);
});

test("loadDailySummary：1 月前 7 天跨年读取前一年 12 月日报", async () => {
  const csv2026 = "date,tag,key,value_json\n"
    + `2026-12-28,daily_report,sleep,"{""segment_details"":[{""duration"":420}],""sleep_score"":80}"\n`
    + `2026-12-29,daily_report,sleep,"{""segment_details"":[{""duration"":430}],""sleep_score"":82}"\n`
    + `2026-12-30,daily_report,sleep,"{""segment_details"":[{""duration"":410}],""sleep_score"":79}"\n`
    + `2026-12-31,daily_report,sleep,"{""segment_details"":[{""duration"":440}],""sleep_score"":84}"\n`;
  const csv2027 = "date,tag,key,value_json\n"
    + `2027-01-01,daily_report,sleep,"{""segment_details"":[{""duration"":450}],""sleep_score"":85}"\n`;
  const store = makeStore({
    "data/daily/2026.csv": { text: csv2026, sha: "s1" },
    "data/daily/2027.csv": { text: csv2027, sha: "s2" },
  });
  installFetch(store);
  const now = Date.parse("2027-01-02T10:00:00+08:00");
  const summary = await loadDailySummary(makeEnv(), makeSql(), now);
  assert.ok(summary, "跨年日报应有结果");
  assert.equal(summary.sleepDate, "2027-01-01");
  assert.equal(summary.sleepDays7, 5, "应合并去年 12 月末 4 天 + 今年 1 天共 5 天");
});

test("writeStateJson：大 JSON 分块编码不会栈溢出", async () => {
  const store = makeStore({});
  installFetch(store);
  const big = { payload: "x".repeat(150_000) };
  const ok = await writeStateJson(makeEnv(), "state/big.json", big, "big");
  assert.equal(ok, true);
  assert.equal(JSON.parse(store.text("state/big.json")).payload.length, 150_000);
});

test("安全与工程守卫：/api/diag 与 /agents 必须鉴权，visionRetry 只对 tg-/fs- 挂载", () => {
  const serverSrc = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const agentSrc = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");
  assert.match(serverSrc, /diag disabled \(no ADMIN_TOKEN\/PWA_TOKEN\)/);
  assert.match(serverSrc, /got !== expected/);
  assert.match(serverSrc, /if \(adminToken\) \{[\s\S]*routeAgentRequest/);
  assert.match(agentSrc, /this\.name\.startsWith\("tg-"\) \|\| this\.name\.startsWith\("fs-"\)/);
});
