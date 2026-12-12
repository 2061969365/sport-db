// 计划自动核销、周日复盘与赛前提醒闸门、赛事倒计时提取、/today 零 token 卡片与 /status 异常可见性回归测试。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planSignals, reconcilePlanWithWorkouts, type Plan } from "../src/plan.ts";
import { extractRaceGoals } from "../src/profile.ts";
import { formatTodayCard, pickRaceEveGoal, shouldSendWeeklyRecap } from "../src/proactive.ts";
import type { Row } from "../src/github.ts";

function runRow(date: string, km: number, paceSecPerKm: number, avgHr: number): Row {
  return {
    id: `r-${date}-${km}`,
    date,
    start_utc: String(Math.floor(Date.parse(`${date}T08:00:00+08:00`) / 1000)),
    type: "outdoor_running",
    distance_m: String(Math.round(km * 1000)),
    duration_s: String(Math.round(km * paceSecPerKm)),
    avg_hr: String(avgHr),
  } as unknown as Row;
}

test("reconcilePlanWithWorkouts & planSignals：真实跑步自动核销计划并消除误报漏练", () => {
  const plan: Plan = {
    name: "赛前五天冲刺",
    goal: "2026-12-16 校运会 1500m",
    created: "2026-12-12",
    sessions: [
      { date: "2026-12-12", type: "easy", target: "30分 E 跑", status: "planned" },
      { date: "2026-12-13", type: "interval", target: "4x300m @3'20\"", status: "planned" },
      { date: "2026-12-14", type: "rest", target: "完全休息", status: "planned" },
      { date: "2026-12-16", type: "race", target: "1500m 校运会", status: "planned" },
    ],
  };

  // 12-12 有一条极短 <300m 噪声，12-13 有真实 6.5km 跑步，12-16 是未来日期
  const workouts: Row[] = [
    runRow("2026-12-12", 0.15, 360, 120),
    runRow("2026-12-13", 6.5, 290, 162),
    runRow("2026-12-16", 1.5, 200, 188),
  ];

  const rec = reconcilePlanWithWorkouts(plan, workouts, "2026-12-14");
  assert.equal(rec.changed, true);
  assert.deepEqual(rec.matchedDates, ["2026-12-13"]);
  assert.equal(rec.plan.sessions[0].status, "planned", "低于 300m 噪声不得误核销");
  assert.equal(rec.plan.sessions[1].status, "done");
  assert.match(rec.plan.sessions[1].actual || "", /6\.5km @4'50”\/km HR162（自动核销）/);
  assert.equal(rec.plan.sessions[2].status, "planned", "rest 日不核销");
  assert.equal(rec.plan.sessions[3].status, "planned", "未来日期不提前核销");

  // 当天 500m 热身不得误核销 1500m 比赛或 10km 长距离
  const sameDayPlan: Plan = {
    name: "当天防护",
    created: "2026-12-12",
    sessions: [
      { date: "2026-12-14", type: "long", target: "16km E跑", status: "planned" },
      { date: "2026-12-14", type: "race", target: "1500m 决赛", status: "planned" },
    ],
  };
  const shakeout = [runRow("2026-12-14", 0.5, 340, 130)];
  const recToday = reconcilePlanWithWorkouts(sameDayPlan, shakeout, "2026-12-14");
  assert.equal(recToday.changed, false, "当天短热身不能提前核销主课或比赛");

  // 如果 12-12 也有真实跑步，planSignals(today="2026-12-14", workouts) 应无漏练告警
  const fullWorkouts = [runRow("2026-12-12", 5.0, 320, 148), ...workouts];
  assert.deepEqual(planSignals(plan, "2026-12-14", fullWorkouts), []);
  // 没传 workouts 时保持老行为（仍有漏练信号）
  assert.equal(planSignals(plan, "2026-12-14").length, 1);
});

test("extractRaceGoals：只从「当前目标与状态」提取未来目标，绝不误读伤病史日期", () => {
  const md = [
    "## 基础信息",
    "- 静息心率 / 实测最大心率：静息心率待确认；实测最高心率 201（2026-12-03）",
    "",
    "## 当前目标与状态",
    "- 当前训练阶段：赛前减量（校运会 1500m，2026-12-16）",
    "- 训练目标与日期：2026-12-16 校运会 1500m",
    "- 远期目标：待确认（2026-12-20）",
    "",
    "## 伤病与身体限制",
    "- 2026-12-15 复查右腰（这是伤病分区，不是比赛）",
  ].join("\n");

  const goals = extractRaceGoals(md, "2026-12-12");
  assert.equal(goals.length, 1);
  assert.equal(goals[0].date, "2026-12-16");
  assert.equal(goals[0].daysLeft, 4);
  assert.equal(goals[0].label, "校运会 1500m");
});

test("shouldSendWeeklyRecap & pickRaceEveGoal：周日傍晚复盘与赛前一天提醒时间闸门", () => {
  const satEvening = Date.parse("2026-12-12T20:00:00+08:00");
  const sunMorning = Date.parse("2026-12-13T10:00:00+08:00");
  const sunAfternoon = Date.parse("2026-12-13T15:30:00+08:00");
  const sunEvening = Date.parse("2026-12-13T20:00:00+08:00");
  assert.equal(shouldSendWeeklyRecap(satEvening, ""), false);
  assert.equal(shouldSendWeeklyRecap(sunMorning, ""), false);
  assert.equal(shouldSendWeeklyRecap(sunAfternoon, ""), true);
  assert.equal(shouldSendWeeklyRecap(sunEvening, ""), true);
  assert.equal(shouldSendWeeklyRecap(sunEvening, "2026-12-07"), false, "同一周周一标记去重");
  assert.equal(shouldSendWeeklyRecap(sunEvening, "2026-11-30"), true);

  const goals = [{ date: "2026-12-16", daysLeft: 1, label: "校运会 1500m" }];
  const eveMorning = Date.parse("2026-12-15T09:00:00+08:00");
  const eveAfternoon = Date.parse("2026-12-15T16:00:00+08:00");
  assert.equal(pickRaceEveGoal(goals, eveMorning, ""), null);
  assert.equal(pickRaceEveGoal(goals, eveAfternoon, "")?.date, "2026-12-16");
  assert.equal(pickRaceEveGoal(goals, eveAfternoon, "race-eve-2026-12-16"), null);
});

test("formatTodayCard：零 token 输出倒计时、计划、周跑量、负荷、最近一跑与备忘", () => {
  const now = Date.parse("2026-12-12T21:00:00+08:00");
  const card = formatTodayCard({
    all: [runRow("2026-12-10", 10.02, 251, 173)],
    now,
    goals: [{ date: "2026-12-16", daysLeft: 4, label: "校运会 1500m" }],
    activePlan: "「赛前五天」完成率 50%（2/4）",
    wellness: ["- 2026-12-12 偏累"],
    notes: "[2026-12-12] 赛前安排：12-13 做 4×300m 刺激",
  });
  assert.match(card, /今日速览（2026-12-12 周六）/);
  assert.match(card, /校运会 1500m.*还有 \*\*4 天\*\*/);
  assert.match(card, /计划：「赛前五天」/);
  assert.match(card, /本周（2026-12-07~2026-12-12）：\*\*1 次 \/ 10\.0km\*\*/);
  assert.match(card, /最近一次：2026-12-10 跑步 10\.02km/);
  assert.match(card, /近期体感：2026-12-12 偏累/);
  assert.match(card, /备忘：\[2026-12-12\] 赛前安排/);
});

test("接线守卫：TG /today 菜单与路由、v2 注册键、/status 48h 异常可见", () => {
  const notifySrc = readFileSync(new URL("../src/notify.ts", import.meta.url), "utf8");
  const serverSrc = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const agentSrc = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");
  assert.match(notifySrc, /command: "today"/);
  assert.match(serverSrc, /agent\.todaySummary\(\)/);
  assert.match(agentSrc, /tg_commands_v2/);
  assert.match(agentSrc, /async todaySummary\(/);
  assert.match(agentSrc, /最近 48h 异常/);
  assert.match(agentSrc, /syncActivePlanWithWorkouts/);
});
