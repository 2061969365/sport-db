// profile/soul.md 人格拆分、校验、全链路注入与确认进化守卫测试
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SOUL_PATH, SOUL_SEED, validateSoulContent } from "../src/profile.ts";

test("validateSoulContent 拦截空值、过短和过长内容，放行合理正文", () => {
  assert.equal(validateSoulContent("").ok, false);
  assert.equal(validateSoulContent("   \n  ").ok, false);
  assert.equal(validateSoulContent("太短的人格").ok, false);
  assert.equal(validateSoulContent("a".repeat(3001)).ok, false);

  const ok = validateSoulContent(`  ${SOUL_SEED}  `);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.text, SOUL_SEED.trim());
});

test("仓库 profile/soul.md 存在、与 SOUL_SEED 一致，且不含写死的个人事实", () => {
  const fileText = readFileSync(new URL("../../profile/soul.md", import.meta.url), "utf8").replace(/\r\n/g, "\n").trim();
  assert.equal(SOUL_PATH, "profile/soul.md");
  assert.equal(fileText, SOUL_SEED.trim());
  assert.ok(fileText.length >= 200);
  assert.doesNotMatch(fileText, /半马|11-15|2026-11-15|右膝|右腰/, "soul.md 不应写死个人伤病或比赛日期");
});

test("源码守卫：soul 只读挂载在 rules 前、全链路注入主动消息、支持预览确认进化与 /soul", () => {
  const agentSrc = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");
  const serverSrc = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const notifySrc = readFileSync(new URL("../src/notify.ts", import.meta.url), "utf8");

  // 1. configureContext 中 soul 在 rules 之前，只读（无 set）且 whenChanged=remind
  const ctxStart = agentSrc.indexOf("configureContext()");
  const ctxBlock = agentSrc.slice(ctxStart, agentSrc.indexOf("@callable()", ctxStart));
  const soulIdx = ctxBlock.indexOf('label: "soul"');
  const rulesIdx = ctxBlock.indexOf('label: "rules"');
  assert.ok(soulIdx > 0 && rulesIdx > soulIdx, "soul 块必须放在 rules 之前");
  const soulEntry = ctxBlock.slice(soulIdx, rulesIdx);
  assert.match(soulEntry, /whenChanged:\s*"remind"/);
  assert.match(soulEntry, /self\.loadSoul\(\)/);
  assert.doesNotMatch(soulEntry, /\bset\s*:/, "soul 块不能暴露 set 给 set_context 直接改写");

  // 2. ensurePromptFresh 将 loadSoul() 纳入 rulesFingerprint
  const freshBlock = agentSrc.slice(agentSrc.indexOf("private async ensurePromptFresh()"), agentSrc.indexOf("async proactiveCheck()"));
  assert.match(freshBlock, /loadSoul/);
  assert.match(freshBlock, /rulesFingerprint\(`\$\{soulText\}/);

  // 3. composeCoachNote 支持并注入 soul，且所有 6 处调用均传入 soul
  const composeBlock = agentSrc.slice(agentSrc.indexOf("async function composeCoachNote("), agentSrc.indexOf("function scrubMarker"));
  assert.match(composeBlock, /soul\s*=\s*""/);
  assert.match(composeBlock, /你的人格与说话方式/);
  const callMatches = agentSrc.match(/await composeCoachNote\([\s\S]*?\.catch\(\(\) => ""\)/g) || [];
  assert.equal(callMatches.length, 6, `预期 6 处 composeCoachNote 调用，实际 ${callMatches.length}`);
  for (const call of callMatches) {
    assert.match(call, /,\s*soul,?\s*\)/, `composeCoachNote 调用未传入 soul：${call}`);
  }

  // 4. handlePendingAction 与 update_soul 工具完整接入
  assert.match(agentSrc, /else if \(row\.kind === "update_soul"\)/);
  assert.match(agentSrc, /update_soul:\s*tool\(/);
  assert.match(agentSrc, /async soulSummary\(\)/);

  // 5. server.ts 与 TG 菜单接入 /soul
  assert.match(serverSrc, /\/\^\\\/soul\(@\\w\+\)\?\(\\s\|\$\)\//);
  assert.match(serverSrc, /soulSummary\(\)/);
  assert.match(notifySrc, /command:\s*"soul"/);
  assert.match(agentSrc, /tg_commands_v3/);
});
