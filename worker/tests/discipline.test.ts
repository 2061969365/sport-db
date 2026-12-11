// 纪律不变量 + 答复整形回归。
// prompts 是最容易改坏又最难发现的东西：这里把"必须有的话"和"必须不能有的行为"钉住。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { finalReplyText, clip } from "../src/notify.ts";

const SRC = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf-8");

test("底线还在：预览确认、不编数字、安全优先、工具边界", () => {
  // 人设可以放松，这四条是职业底线，删了就会出事
  assert.match(SRC, /先给预览/, "改数据的预览要求没了");
  assert.match(SRC, /等他说确认再写/, "两阶段确认没了");
  assert.match(SRC, /绝不编/, "防幻觉约束没了");
  assert.match(SRC, /疼、晕、胸闷、夜间心悸永远压过任何训练计划/, "安全优先被删了");
  assert.match(SRC, /【场景协议】/, "场景协议没了");
  assert.match(SRC, /【回答示例】/, "正反示例没了");
  assert.match(SRC, /一次性问清 2~4 个最关键问题并停住等回答/, "缺信息先问并停住等回答的规则没了");
  assert.match(SRC, /调 set_context 更新 user_profile/, "记忆落盘触发规则没了");
});

test("铁律：仍然明确禁止用 workspace 内置文件工具", () => {
  assert.match(SRC, /workspace 的内置文件工具/, "workspace 禁令被删了");
  assert.equal(/workspaceBash\s*=\s*true/.test(SRC), false, "workspaceBash 被误开");
});

test("铁律：失败必须如实说，不许把失败讲成没有数据", () => {
  assert.match(SRC, /绝不编|不许编造|不编数据|查不到就说查不到/, "防幻觉约束被删了");
});

test("工具集：精简后的 27 个核心工具都注册了（少一个说明改坏了）", () => {
  const names = [
    "get_summary", "query_workouts", "workout_series", "stats_workouts", "trends", "records",
    "compare_periods", "update_workout", "delete_workout",
    "append_workout", "list_review", "confirm_review", "retry_review",
    "weather", "web_search", "fetch_url",
    "list_repo_dir", "read_repo_file", "view_repo_image", "refresh_data",
    "set_reminder", "list_reminders", "cancel_reminder",
    "plan_save", "plan_list", "plan_progress", "plan_mark",
  ];
  for (const n of names) {
    assert.ok(new RegExp(`\\b${n}:\\s*tool\\(`).test(SRC), `工具 ${n} 没注册`);
  }
});

test("故障不静默：onChatError 兜底还在", () => {
  assert.match(SRC, /async onChatError\(/, "onChatError 没了 → 网关挂了用户会静默失联");
  assert.match(SRC, /模型服务这会儿不可用|模型服务不可用/, "故障提示文案没了");
});

test("主动教练：定时自查、静默时段、高门槛与频率闸门都还在", () => {
  assert.match(SRC, /scheduleEvery\(\s*6 \* 3600/, "主动自查的定时没挂上");
  assert.match(SRC, /12 \* 3600_000/, "频率闸门被删了 → 会变骚扰");
  assert.match(SRC, /weight >= 75/, "高价值门槛没了");
  assert.match(SRC, /isRecoveryProfile/, "未接入结构化恢复期判断");
  assert.match(SRC, /hour < 8 \|\| hour >= 22/, "静默时段没了 → 会半夜推送（踩过：凌晨 2 点提醒）");
  assert.match(SRC, /channel !== "tg" && channel !== "feishu"/, "网页版不该走主动推送");
  assert.match(SRC, /composeCoachNote/, "主动消息应交给模型生成，而不是固定模板");
});

test("答复整形：丢掉工具调用间隙的旁白，只留最终答复", () => {
  const msg = {
    parts: [
      { type: "text", text: "收到，我来帮你查一下。" },
      { type: "tool-query_workouts", state: "output-available" },
      { type: "reasoning", text: "内部思考不该出现" },
      { type: "text", text: "结论：近30天跑了59.9km。" },
    ],
  };
  assert.equal(finalReplyText({ message: msg }), "结论：近30天跑了59.9km。");
});

test("答复整形：没有工具调用时保留全部文本", () => {
  const msg = { parts: [{ type: "text", text: "你好" }, { type: "text", text: "，在的" }] };
  assert.equal(finalReplyText({ message: msg }), "你好，在的");
});

test("答复整形：工具之后只剩一句「记好了」也不能丢掉前面的正文", () => {
  const msg = {
    parts: [
      { type: "text", text: "四组配速几乎一致，控速是历史最好的一次。" },
      { type: "tool-set_context", state: "output-available" },
      { type: "text", text: "记好了。明天全休。" },
    ],
  };
  assert.equal(
    finalReplyText({ message: msg }),
    "四组配速几乎一致，控速是历史最好的一次。\n\n记好了。明天全休。",
  );
});

test("答复整形：工具收尾且后面没字，保留前面的正文", () => {
  const msg = {
    parts: [
      { type: "step-start" },
      { type: "text", text: "结论：这周改成骑车。" },
      { type: "tool-set_context", state: "output-available" },
    ],
  };
  assert.equal(finalReplyText({ message: msg }), "结论：这周改成骑车。");
});

test("答复整形：工具前的「我查一下」旁白仍被丢掉", () => {
  const msg = {
    parts: [
      { type: "text", text: "我先帮你查一下最近的数据。" },
      { type: "tool-query_workouts", state: "output-available" },
      { type: "text", text: "结论：今天该全休。" },
    ],
  };
  assert.equal(finalReplyText({ message: msg }), "结论：今天该全休。");
});

test("答复整形：content 字符串直通（兼容旧格式）", () => {
  assert.equal(finalReplyText({ message: { content: "纯文本" } }), "纯文本");
});

test("截断按码点，emoji 不被切碎", () => {
  const s = "🏃".repeat(10);
  const out = clip(s, 5);
  assert.equal([...out].length, 5);
  assert.equal(out, "🏃🏃🏃🏃🏃");
});
