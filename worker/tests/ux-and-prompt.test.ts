// 第一批体验与提示词优化回归：TG HTML 渲染与降级、动态思考档位、/profile 与即时 typing。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mdToTgHtml, tgSend } from "../src/notify.ts";
import { pickReasoningEffort } from "../src/effort.ts";
import { makeEnv } from "./helpers.ts";

test("mdToTgHtml：标题/加粗/列表/链接/代码正确转换，且转义 HTML 特殊字符", () => {
  const md = [
    "### 本周复盘",
    "- 跑量 **15.2km**，心率 < 151 & 恢复良好",
    "- 用 `query_workouts` 查 [报告](https://example.com/a?x=1&y=2)",
    "```ts",
    "const x = a < b && c > d;",
    "```",
  ].join("\n");
  const html = mdToTgHtml(md);
  assert.match(html, /^<b>本周复盘<\/b>/);
  assert.match(html, /• 跑量 <b>15\.2km<\/b>，心率 &lt; 151 &amp; 恢复良好/);
  assert.match(html, /<code>query_workouts<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2">报告<\/a>/);
  assert.match(html, /<pre><code>const x = a &lt; b &amp;&amp; c &gt; d;<\/code><\/pre>/);
});

test("tgSend：默认带 HTML parse_mode；实体解析 400 自动降级纯文本重试成功", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const old = globalThis.fetch;
  globalThis.fetch = async (_u, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    calls.push(body);
    if (calls.length === 1) {
      return new Response(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }), { status: 400 });
    }
    return Response.json({ ok: true });
  };
  try {
    const ok = await tgSend(makeEnv({ TG_BOT_TOKEN: "t" }), 1, "**加粗**测试");
    assert.equal(ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].parse_mode, "HTML");
    assert.equal(calls[0].text, "<b>加粗</b>测试");
    assert.equal(calls[1].parse_mode, undefined);
    assert.equal(calls[1].text, "**加粗**测试");
  } finally {
    globalThis.fetch = old;
  }
});

test("pickReasoningEffort：机械口令与速查用 off，常规/带图用 low，教练分析/计划/伤病用 high（不自动开 max）", () => {
  assert.equal(pickReasoningEffort("确认"), "off");
  assert.equal(pickReasoningEffort("刷新一下数据"), "off");
  assert.equal(pickReasoningEffort("谢谢"), "off");
  assert.equal(pickReasoningEffort("本周跑了多少公里"), "off");
  assert.equal(pickReasoningEffort("这周跑了几次"), "off");
  assert.equal(pickReasoningEffort("查一下上周的明细"), "low");
  assert.equal(pickReasoningEffort("这是一张截图", true), "low");
  assert.equal(pickReasoningEffort("明天怎么跑"), "high");
  assert.equal(pickReasoningEffort("明天想出去跑一下，怎么安排比较合适？"), "high");
  assert.equal(pickReasoningEffort("我这样正常吗"), "high");
  assert.equal(pickReasoningEffort("帮我出个下周训练计划"), "high");
  assert.equal(pickReasoningEffort("跑完右腰有点隐隐作痛"), "high");
  assert.equal(pickReasoningEffort("复盘一下昨天那场 5 公里"), "high");
  assert.equal(pickReasoningEffort("今天好累啊，完全不想动"), "low");
  assert.equal(pickReasoningEffort("最近跑完总是很累，正常吗"), "high");
});

test("server.ts 与 sport-agent.ts：已接入 /profile 命令、TG 菜单注册与即时 typing", () => {
  const serverSrc = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const agentSrc = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");
  assert.match(serverSrc, /\/profile/);
  assert.match(serverSrc, /agent\.profileSummary\(\)/);
  assert.match(serverSrc, /await tgTyping\(env, chatId\)/);
  assert.match(agentSrc, /tgSetCommands\(this\.env\)/);
  assert.match(agentSrc, /pickReasoningEffort\(/);
});
