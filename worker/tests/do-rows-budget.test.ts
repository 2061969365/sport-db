// DO SQLite rows_written 预算守卫测试：
// 1. 禁止 pwa-* 实例挂载或残留后台周期任务（visionRetry / proactiveCheck）；
// 2. 移除 24×7 每 15 分钟空转的 visionRetry scheduleEvery(900)，改为收图失败按需单次调度 + proactiveCheck 兜底；
// 3. 历史年份 CSV 长缓存（24h）+ 当前文件 TTL 过期重拉但内容/sha 未变时，跳过重复的 SQLite INSERT OR REPLACE 写入。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadWorkouts } from "../src/github.ts";
import { repoProfileProvider, PROFILE_SEED } from "../src/profile.ts";
import { loadCfg } from "../src/modelcfg.ts";
import { installFetch, makeEnv, makeSql, makeStore } from "./helpers.ts";

const HEAD = "id,date,type,category,distance_m,duration_s,avg_pace_s,avg_hr,source\n";
const ROW_2025 = HEAD + "mi-2025-run,2025-10-01,outdoor_running,outdoor_running,5000,1500,300,150,mi_backup\n";
const ROW_2026 = HEAD + "mi-2026-run,2026-10-01,outdoor_running,outdoor_running,6000,1800,300,152,mi_backup\n";

test("csv_cache：历史年份 24h 内不重拉；当年文件 TTL 过期但 sha/内容未变时不重复写 SQLite", async () => {
  const store = makeStore({
    "data/workouts/2025.csv": { text: ROW_2025, sha: "sha-25" },
    "data/workouts/2026.csv": { text: ROW_2026, sha: "sha-26-v1" },
  });
  const sql = makeSql();
  const stats = installFetch(store);
  const env = makeEnv();

  // 首次冷加载：写入缓存
  const first = await loadWorkouts(env, sql);
  assert.equal(first.length, 2);
  const countWrites = () => sql.calls.filter((c: string) => c.startsWith("INSERT") || c.startsWith("UPDATE")).length;
  const writesAfterFirst = countWrites();
  assert.ok(writesAfterFirst > 0);

  // 模拟过了 10 分钟（超过当年 CSV 5 分钟 TTL，但未超过历史年份 24h TTL，且未满 1h SQLite 静默窗口）
  for (const [k, v] of sql.mem.entries()) {
    sql.mem.set(k, { ...v, updated_at: Date.now() - 10 * 60_000 });
  }
  const getsBefore = stats.gets;
  const second = await loadWorkouts(env, sql);
  assert.equal(second.length, 2);
  // 历史年份（2022-2025 共 4 个文件）24h 内不该重新 GET，只该重查当年 2026.csv（1 次 GET）
  assert.equal(stats.gets - getsBefore, 1, `应只重查当年 CSV，实际 GET 了 ${stats.gets - getsBefore} 次`);
  // 2026.csv 的 sha 与内容完全没变，1 小时内不应再执行 SQLite INSERT/UPDATE（0 rowsWritten）
  assert.equal(countWrites(), writesAfterFirst, "内容未变时不应重复写 SQLite csv_cache");

  // 一旦远端文件真变了（新同步了运动），TTL 过期重查必须写回新数据
  for (const [k, v] of sql.mem.entries()) {
    sql.mem.set(k, { ...v, updated_at: Date.now() - 10 * 60_000 });
  }
  const ROW_2026_V2 = ROW_2026 + "mi-2026-run2,2026-10-02,outdoor_running,outdoor_running,8000,2400,300,155,mi_backup\n";
  store.seed("data/workouts/2026.csv", ROW_2026_V2, "sha-26-v2");
  // 清掉同实例内存复核戳（模拟下一次冷唤醒 DO）
  const sqlColdWake = makeSql();
  for (const [k, v] of sql.mem.entries()) sqlColdWake.mem.set(k, { ...v });
  const third = await loadWorkouts(env, sqlColdWake);
  assert.equal(third.length, 3, "远端内容变化后必须读到新增记录");
  const coldWrites = sqlColdWake.calls.filter((c: string) => c.startsWith("INSERT") || c.startsWith("UPDATE")).length;
  assert.equal(coldWrites, 1, "只有变化的 2026.csv 写 1 次 SQLite");
});

test("profile_cache 与 cfg_cache：TTL 过期但远端内容未变时不重复写 SQLite", async () => {
  const store = makeStore({
    "profile/user_profile.md": { text: "## 基础信息\n- 体重：63kg", sha: "p-sha1" },
    "config/model.json": { text: JSON.stringify({ endpoint: "https://panel.popq.cc.cd/v1", model: "deepseek-v4.1-flash-free", streaming: true }), sha: "c-sha1" },
  });
  installFetch(store);
  const env = makeEnv();

  const sql = makeSql();
  const prov = repoProfileProvider(env, "profile/user_profile.md", sql, PROFILE_SEED);
  await prov.get();
  await loadCfg(env, sql, false);
  const countWrites = () => sql.calls.filter((c: string) => c.startsWith("INSERT") || c.startsWith("UPDATE")).length;
  const w1 = countWrites();

  // 模拟 15 分钟后另一次 DO 冷唤醒（新 isolate，但 SQLite 里已有 15 分钟前的相同文本）
  const sqlWake2 = makeSql();
  for (const [k, v] of sql.mem.entries()) {
    sqlWake2.mem.set(k, { ...v, updated_at: Date.now() - 15 * 60_000, at: Date.now() - 15 * 60_000 });
  }
  const prov2 = repoProfileProvider(env, "profile/user_profile.md", sqlWake2, PROFILE_SEED);
  const pText = await prov2.get();
  assert.match(String(pText), /63kg/);
  await loadCfg(env, sqlWake2, false);
  const w2 = sqlWake2.calls.filter((c: string) => c.startsWith("INSERT") || c.startsWith("UPDATE")).length;
  assert.equal(w2, 0, `远端画像与配置未变时冷唤醒应 0 次 SQLite 写入（实际 ${w2}）`);
  void w1;
});

test("调度守卫：清理 pwa-* 僵尸定时器、移除 15 分钟空转 visionRetry、改为按需单次重试", () => {
  const agentSrc = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");
  const serverSrc = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");

  // 1. 严禁再挂每 15 分钟永久轮询的 visionRetry
  assert.doesNotMatch(agentSrc, /scheduleEvery\(\s*900\s*,\s*"visionRetry"/, "必须移除 24×7 每 15 分钟空转的 visionRetry");

  // 2. onStart 必须清理非 tg-/fs- 实例上的残留调度，且不强制 force 刷 cfg_cache
  const onStartBlock = agentSrc.slice(agentSrc.indexOf("async onStart()"), agentSrc.indexOf("async visionRetry("));
  assert.match(onStartBlock, /cancelSchedule/, "onStart 必须自动清理旧周期任务");
  assert.doesNotMatch(onStartBlock, /currentCfg\(\s*true\s*\)/, "onStart 不应每次唤醒都强制穿透 cfg_cache");

  // 3. armProactive 只允许在 tg-/fs- 实例上挂 6 小时主动自查
  const armBlock = agentSrc.slice(agentSrc.indexOf("private armProactive()"), agentSrc.indexOf("private async pushChannelMessage"));
  assert.match(armBlock, /startsWith\("tg-"\)\s*\|\|\s*this\.name\.startsWith\("fs-"\)/, "armProactive 必须拦截 pwa-* 实例");

  // 4. restoreReminders 必须有一次性 bot_meta 守卫，避免每次闹钟唤醒都读 GitHub
  const restoreBlock = agentSrc.slice(agentSrc.indexOf("private async restoreReminders()"), agentSrc.indexOf("async listReminders()"));
  assert.match(restoreBlock, /reminders_restored_v1/);

  // 5. server.ts 收图失败写入 review 时按需触发 scheduleVisionRetry
  assert.match(serverSrc, /scheduleVisionRetry/);
});
