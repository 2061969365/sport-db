// 工具清单守卫：注册的工具必须都在 RULES_BLOCK 里点过名，规则块也不能超预算被截断。
// 起因：30 个工具里有 8 个从没在规则里出现过，模型只能靠猜；write_plan 和 plan_save 还有歧义。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");

function rulesText(): string {
  const i = SRC.indexOf("const RULES_BLOCK =");
  const j = SRC.indexOf("export class SportDbAgent", i);
  const block = SRC.slice(i, j);
  const strs: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block))) strs.push(m[1]);
  return strs.join("").replace(/\\n/g, "");
}

function toolNames(): string[] {
  const i = SRC.indexOf("getTools()");
  const j = SRC.indexOf("\n  }\n}", i);
  const body = SRC.slice(i, j);
  const out: string[] = [];
  const re = /^\s{6}([a-z_]+): tool\(\{/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out.push(m[1]);
  return out;
}

test("精简后的 16 个高内聚工具注册完整，且规则自然无机器人腔、包含记忆落盘", () => {
  const tools = toolNames();
  assert.equal(tools.length, 16, `工具数量应精简为 16 个，实际 ${tools.length}（${tools.join(", ")}）`);
  const rules = rulesText();
  assert.match(rules, /【像真人一样说话】/, "缺少去机器腔人设指引");
  assert.match(rules, /【先洞察，再开口】/, "缺少数据串联洞察指引");
  assert.match(rules, /【自然追问，拒绝审讯问卷】/, "缺少自然追问指引");
  assert.match(rules, /set_context/, "缺少 set_context 明确触发条件");
  assert.match(rules, /log_wellness/, "缺少 log_wellness 体感记账说明");
  assert.match(rules, /confirm_action/, "缺少 confirm_action 说明");
});

test("规则块不能被 maxTokens 截断", () => {
  const rules = rulesText();
  const cap = Number(/label: "rules",[\s\S]{0,200}?maxTokens: (\d+)/.exec(SRC)?.[1] || 0);
  assert.ok(cap >= 3200, `rules 的 maxTokens 太小：${cap}（会被截断，尾部规则失效）`);
  assert.ok(rules.length < cap - 100, `规则正文 ${rules.length} 字，已顶到 ${cap} 上限`);
});

test("计划统一走 manage_plan，已移除冗余的 write_plan", () => {
  const tools = toolNames();
  assert.equal(tools.includes("manage_plan"), true, "缺少 manage_plan");
  assert.equal(tools.includes("write_plan"), false, "write_plan 应当已移除");
});

test("目标只能来自用户：规则里不许写死个人赛事或具体伤病", () => {
  const rules = rulesText();
  assert.doesNotMatch(rules, /半马|11-15|2026-11-15|右膝|右腰/, "规则里写死了个人情况（模型会当成用户设定过的目标）");
  assert.match(rules, /目标是他的，不是你的/, "没写「目标只能来自用户」这条底线");
  assert.match(rules, /user_profile 里他确认过的条目/, "没说明目标只能来自画像/亲口说过的话");
});
