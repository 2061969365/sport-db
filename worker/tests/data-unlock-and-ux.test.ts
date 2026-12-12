// 数据全解锁 + 交互体验升级回归：
// 每公里配速分段、真 Pa:HR 解耦、跑姿推算、体重/BMI 与陈旧日报过滤、Prompt Cache 顺序、TG 进度编辑与一键体感按钮。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { analyzeRunDecoupling, computeKmSplits, formatKmSplitsBlock, runningFormMetrics } from "../src/coachload.ts";
import { loadDailySummary, type Row } from "../src/github.ts";
import { buildSnapshot } from "../src/proactive.ts";
import { buildWellnessMarkup, tgEditMessage, tgSendReturnId } from "../src/notify.ts";
import { installFetch, makeEnv, makeSql, makeStore } from "./helpers.ts";

test("computeKmSplits & analyzeRunDecoupling：正确识别 0.1m 逐秒位移、负配速与真 Pa:HR 有氧解耦", () => {
  // 构造一场 2km 负配速跑：第 1km 4'20" (260s, HR 165)，第 2km 4'00" (240s, HR 175)
  // 每秒 distance_m 按小米云端 0.1m（分米）存：1km = 10000 分米
  const rows: Array<{ offset_s: number; hr: number; distance_m: number; cadence: number }> = [];
  for (let s = 0; s < 260; s++) {
    rows.push({ offset_s: s, hr: 165, distance_m: 10000 / 260, cadence: 170 });
  }
  for (let s = 260; s < 500; s++) {
    rows.push({ offset_s: s, hr: 175, distance_m: 10000 / 240, cadence: 174 });
  }
  const workout = {
    distance_m: "2000",
    duration_s: "500",
    steps: "1430",
    value_json: JSON.stringify({ max_cadence: 184, max_pace: 230, min_pace: 265 }),
  };

  const res = computeKmSplits(workout, rows);
  assert.ok(res);
  assert.equal(res.splits.length, 2);
  assert.equal(res.splits[0].label, "1K");
  assert.equal(res.splits[1].label, "2K");
  assert.ok(res.splits[1].paceSec < res.splits[0].paceSec, "第 2 公里应明显快于第 1 公里");
  assert.match(res.paceTrend || "", /负配速/);
  // EF1 = (1000/260)/165 = 0.02331, EF2 = (1000/240)/175 = 0.02381 -> 解耦约 -2%（效率反而略升）
  assert.ok(Math.abs(res.paHrDecouplingPct ?? 99) <= 4, `真 Pa:HR 解耦应很稳，实际 ${res.paHrDecouplingPct}`);

  const diag = analyzeRunDecoupling(workout, rows);
  assert.match(diag, /真 Pa:HR 解耦/);
  assert.match(diag, /负配速/);
  assert.match(diag, /均步频 172 spm（峰值 184）/);
  assert.match(diag, /均步幅 1\.40m/);
  assert.match(diag, /配速极值 3'50"~4'25"\/km/);

  const block = formatKmSplitsBlock(workout, rows);
  assert.match(block, /1K\s+4'19"|1K\s+4'20"/);
  assert.match(block, /2K\s+(3'59"|4'00"|4'01")/);
});

test("runningFormMetrics：缺失 cadence/avg_stride 列时自动由 steps 和 value_json 推算", () => {
  const out = runningFormMetrics({
    distance_m: "10020",
    duration_s: "2515",
    steps: "7169",
    value_json: JSON.stringify({ max_cadence: 186, max_pace: 236, min_pace: 263 }),
  });
  assert.match(out, /均步频 171 spm（峰值 186）/);
  assert.match(out, /均步幅 1\.40m/);
  assert.match(out, /配速极值 3'56"~4'23"\/km/);
});

test("loadDailySummary & buildSnapshot：展示体重/BMI 趋势，过滤陈旧压力与失真高日均心率", async () => {
  const csv = [
    "date,tag,key,time_utc,time_beijing,uid_hash,sid_hash,update_utc,value_json",
    `2026-05-13,daily_report,weight,0,,u,s,0,"{""weight"":67.2,""bmi"":24.7}"`,
    `2026-11-17,daily_report,weight,0,,u,s,0,"{""weight"":63.2,""bmi"":23.2}"`,
    `2026-10-19,daily_report,stress,0,,u,s,0,"{""avg_stress"":46}"`,
    `2026-12-10,daily_report,heart_rate,0,,u,s,0,"{""avg_hr"":139,""min_hr"":68,""max_hr"":185}"`,
    `2026-12-11,daily_report,steps,0,,u,s,0,"{""steps"":829}"`,
  ].join("\n");
  installFetch(makeStore({ "data/daily/2026.csv": { text: csv, sha: "s1" } }));
  const now = Date.parse("2026-12-12T10:00:00+08:00");
  const daily = await loadDailySummary(makeEnv(), makeSql(), now);
  assert.ok(daily);
  assert.equal(daily.weightLast, 63.2);
  assert.equal(daily.bmiLast, 23.2);
  assert.equal(daily.weightDeltaKg, -4);
  assert.equal(daily.stressDate, "2026-10-19");

  const row = {
    id: "r1", date: "2026-12-10", type: "outdoor_running",
    distance_m: "10020", duration_s: "2515", avg_hr: "173", max_hr: "185", _year: "2026",
  } as unknown as Row;
  const snap = buildSnapshot([row], now, daily);
  assert.match(snap, /体重 63\.2kg（BMI 23\.2，2026-11-17，年内 -4kg）/);
  assert.doesNotMatch(snap, /压力均值 46/, "2 个月前的陈旧压力值不应进入快照");
  assert.doesNotMatch(snap, /日均心率 139/, "运动佩戴导致的 >105 日均心率不应误导教练");
});

test("buildWellnessMarkup & tgEditMessage & tgSendReturnId：一键体感按钮与进度原地编辑降级正常", async () => {
  const m = buildWellnessMarkup("2026-12-12") as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
  assert.equal(m.inline_keyboard[0].length, 4);
  assert.equal(m.inline_keyboard[0][0].callback_data, "well:2026-12-12:3:轻松");
  assert.equal(m.inline_keyboard[0][3].callback_data, "well:2026-12-12:9:很顶");

  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const old = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    const url = String(u);
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    calls.push({ url, body });
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true, result: { message_id: 99 } });
    if (url.endsWith("/editMessageText") && calls.filter((c) => c.url.endsWith("/editMessageText")).length === 1) {
      return new Response(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }), { status: 400 });
    }
    return Response.json({ ok: true });
  };
  try {
    const env = makeEnv({ TG_BOT_TOKEN: "t" });
    const mid = await tgSendReturnId(env, 123, "⏳ 正在分析…");
    assert.equal(mid, 99);
    const ok = await tgEditMessage(env, 123, 99, "**复盘结果**");
    assert.equal(ok, true);
    const edits = calls.filter((c) => c.url.endsWith("/editMessageText"));
    assert.equal(edits.length, 2);
    assert.equal(edits[0].body.parse_mode, "HTML");
    assert.equal(edits[1].body.parse_mode, undefined);
  } finally {
    globalThis.fetch = old;
  }
});

test("Prompt Cache 顺序与 TG 进度/体感按钮链路守卫", () => {
  const agentSrc = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");
  const serverSrc = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const ctxSlice = agentSrc.slice(agentSrc.indexOf("configureContext()"), agentSrc.indexOf("async claimUpdate("));
  assert.ok(ctxSlice.indexOf('label: "rules"') < ctxSlice.indexOf('label: "data_snapshot"'),
    "静态 rules 必须排在动态 data_snapshot 之前以保住 KV Prompt Cache 前缀");
  assert.match(agentSrc, /startTgProgress\(/);
  assert.match(agentSrc, /stopTgProgress\(/);
  assert.match(agentSrc, /async logQuickWellness\(/);
  assert.match(serverSrc, /agent\.logQuickWellness\(/);
});
