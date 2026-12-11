// 第二批功能回归：TG 确认按钮、体感记录 data/wellness.csv、单场心率解耦诊断、快照接入计划与体感。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildConfirmMarkup, tgSend } from "../src/notify.ts";
import { analyzeRunDecoupling, buildTrainingDiagnosis, sessionIntensityTag } from "../src/coachload.ts";
import { buildSnapshot } from "../src/proactive.ts";
import { formatWellnessLines, loadWellness, toolLogWellness, type Row } from "../src/github.ts";
import { installFetch, makeEnv, makeSql, makeStore } from "./helpers.ts";

test("buildConfirmMarkup & tgSend：确认按钮仅附在最后一片消息上", async () => {
  const markup = buildConfirmMarkup([{ id: "act_1", label: "补录运动" }]);
  assert.ok(markup);
  const calls: Array<Record<string, unknown>> = [];
  const old = globalThis.fetch;
  globalThis.fetch = async (_u, init) => {
    calls.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
    return Response.json({ ok: true });
  };
  try {
    const long = "跑".repeat(4000);
    const ok = await tgSend(makeEnv({ TG_BOT_TOKEN: "t" }), 1, long, { replyMarkup: markup });
    assert.equal(ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].reply_markup, undefined);
    assert.deepEqual(calls[1].reply_markup, markup);
  } finally {
    globalThis.fetch = old;
  }
});

test("analyzeRunDecoupling：正确算出单场区间占比与前后半程心率漂移", () => {
  const workout = {
    value_json: JSON.stringify({
      hrm_warm_up_duration: 120,
      hrm_fat_burning_duration: 480,
      hrm_aerobic_duration: 600,
      hrm_anaerobic_duration: 600,
      hrm_extreme_duration: 0,
    }),
  };
  const series = [
    { hr: 150, cadence: 176 }, { hr: 152, cadence: 176 }, { hr: 154, cadence: 175 },
    { hr: 164, cadence: 171 }, { hr: 166, cadence: 170 }, { hr: 168, cadence: 169 },
  ];
  const out = analyzeRunDecoupling(workout, series);
  assert.match(out, /区间分布：Z1-2 33%\(10分\) \/ Z3 33%\(10分\) \/ Z4-5 33%\(10分\)/);
  assert.match(out, /前后半程心率：152 → 166 bpm（\+14 \/ \+9\.2%）/);
  assert.match(out, /步频：前半 176 → 后半 170 spm/);
});

test("toolLogWellness & loadWellness：写入 data/wellness.csv 并能读回格式化", async () => {
  const store = makeStore({});
  installFetch(store);
  const env = makeEnv();
  const sql = makeSql();
  const res = await toolLogWellness(env, {
    date: "2026-12-11",
    rpe: 7,
    pain: 1,
    pain_area: "右腰",
    sleep_feel: "偏累",
    note: "跑完轻微发紧，拉伸后缓解",
  }, sql);
  assert.match(res, /已记下 2026-12-11 体感/);
  const list = await loadWellness(env, sql, 3);
  assert.equal(list.length, 1);
  assert.equal(list[0].rpe, 7);
  assert.equal(list[0].pain, 1);
  assert.equal(list[0].pain_area, "右腰");
  const lines = formatWellnessLines(list);
  assert.match(lines[0], /2026-12-11 RPE 7\/10，右腰 1\/10，状态:偏累/);
  // 同日完全相同体感自动去重，不重复写库
  const dup = await toolLogWellness(env, {
    date: "2026-12-11",
    rpe: 7,
    pain: 1,
    pain_area: "右腰",
    sleep_feel: "偏累",
    note: "跑完轻微发紧，拉伸后缓解",
  }, sql);
  assert.match(dup, /已记过相同体感/);
  const list2 = await loadWellness(env, sql, 3);
  assert.equal(list2.length, 1);
});

test("buildTrainingDiagnosis & analyzeRunDecoupling：一站式月度诊断、起跑急冲与单次强度标签", () => {
  const now = Date.parse("2026-12-12T12:00:00+08:00");
  const rows = [
    { id: "a", date: "2026-11-18", start_utc: "1794960000", type: "outdoor_running", distance_m: "10000", duration_s: "3000", avg_hr: "148", max_hr: "198" },
    { id: "b", date: "2026-12-10", start_utc: "1796860800", type: "outdoor_running", distance_m: "10020", duration_s: "2515", avg_hr: "173", max_hr: "200" },
  ];
  assert.equal(sessionIntensityTag(rows[1], 200), "[高强度/阈值]");
  assert.equal(sessionIntensityTag(rows[0], 200), "[轻松有氧]");
  const diag = buildTrainingDiagnosis(rows, 30, now);
  assert.match(diag, /训练结构诊断（近 30 天/);
  assert.match(diag, /近几周跑量走势/);
  assert.match(diag, /2026-12-10 10\.02km .* \[高强度\/阈值\]/);

  const fastStart = [
    { hr: 145 }, { hr: 168 }, { hr: 175 }, { hr: 172 },
    { hr: 174 }, { hr: 176 }, { hr: 180 }, { hr: 185 },
  ];
  const dec = analyzeRunDecoupling({}, fastStart);
  assert.match(dec, /起跑偏急/);
  assert.match(dec, /后段峰值心率 185 bpm/);
});

test("buildSnapshot：正确注入近 4 周跑量走势、单次强度标签、当前活跃计划与近期体感", () => {
  const now = Date.parse("2026-12-11T12:00:00+08:00");
  const row = {
    id: "r1", date: "2026-12-10", type: "outdoor_running",
    distance_m: "10000", duration_s: "2520", avg_hr: "173", max_hr: "200", _year: "2026",
  } as unknown as Row;
  const snap = buildSnapshot([row], now, undefined, {
    activePlan: "「冬季有氧打底」(base-2026-12) 完成率 50%（2/4）；接下来：2026-12-12 8km E",
    wellness: ["- 2026-12-11 RPE 6/10，右腰 0/10"],
  });
  assert.match(snap, /近 4 周跑量：.*本周 10km/);
  assert.match(snap, /HR173 \[高强度\/阈值\]/);
  assert.match(snap, /当前计划：「冬季有氧打底」/);
  assert.match(snap, /近期体感：\n- 2026-12-11 RPE 6\/10，右腰 0\/10/);
});

test("sport-agent.ts：剥离 Think 内置 workspace 文件工具并接入 diagnosis 模式与无城市天气守卫", () => {
  const agentSrc = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");
  assert.match(agentSrc, /WORKSPACE_TOOL_NAMES/);
  assert.match(agentSrc, /activeTools/);
  assert.match(agentSrc, /mode === "diagnosis"/);
  assert.match(agentSrc, /未知城市时绝不空调/);
  assert.doesNotMatch(agentSrc, /pwa-bench-/);
});

test("server.ts & sport-agent.ts：已接入 callback_query 与 handlePendingAction", () => {
  const serverSrc = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const agentSrc = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");
  assert.match(serverSrc, /update\.callback_query/);
  assert.match(serverSrc, /agent\.handlePendingAction\(/);
  assert.match(agentSrc, /async handlePendingAction\(/);
  assert.match(agentSrc, /queuePendingAction\(/);
});
