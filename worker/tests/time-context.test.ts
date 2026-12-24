// 时间上下文与系统提示词自动刷新守卫测试
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  appendTurnTimeHint,
  bjClock,
  bjTimePeriod,
  formatCurrentTimeNote,
  rulesFingerprint,
} from "../src/proactive.ts";

test("bjTimePeriod 覆盖全天 7 个中文时段边界", () => {
  assert.equal(bjTimePeriod(0), "凌晨");
  assert.equal(bjTimePeriod(4), "凌晨");
  assert.equal(bjTimePeriod(5), "早上");
  assert.equal(bjTimePeriod(8), "早上");
  assert.equal(bjTimePeriod(9), "上午");
  assert.equal(bjTimePeriod(11), "上午");
  assert.equal(bjTimePeriod(12), "中午");
  assert.equal(bjTimePeriod(13), "中午");
  assert.equal(bjTimePeriod(14), "下午");
  assert.equal(bjTimePeriod(17), "下午");
  assert.equal(bjTimePeriod(18), "晚上");
  assert.equal(bjTimePeriod(21), "晚上");
  assert.equal(bjTimePeriod(22), "深夜");
  assert.equal(bjTimePeriod(23), "深夜");
});

test("bjClock 正确处理 UTC 到北京时间跨日换算", () => {
  const t1 = Date.parse("2026-12-12T17:00:00Z"); // 北京时间 12-13 01:00
  assert.equal(bjClock(t1), "2026-12-13 周日 01:00（凌晨）");

  const t2 = Date.parse("2026-12-13T09:54:00Z"); // 北京时间 12-13 17:54
  assert.equal(bjClock(t2), "2026-12-13 周日 17:54（下午）");
});

test("formatCurrentTimeNote 包含完整日期、时间、时段与冲突裁决规则", () => {
  const t = Date.parse("2026-12-13T17:54:00+08:00");
  const note = formatCurrentTimeNote(t);
  assert.match(note, /\[当前时间：2026-12-13 周日 17:54（下午） 北京时间/);
  assert.match(note, /冲突，一律以当前时间为准\]/);
});

test("appendTurnTimeHint 支持 string 与 Array 内容、保持不可变并避免重复追加", () => {
  const t = Date.parse("2026-12-13T17:54:00+08:00");

  // 1. string content
  const origStr = [
    { role: "assistant", content: "昨天聊过" },
    { role: "user", content: "今天跑不跑？" },
  ];
  const outStr = appendTurnTimeHint(origStr, t) as { role: string; content: unknown }[];
  assert.notEqual(outStr, origStr);
  assert.equal(typeof origStr[1].content, "string");
  assert.ok(Array.isArray(outStr[1].content));
  const strParts = outStr[1].content as { type: string; text: string }[];
  assert.equal(strParts[0].text, "今天跑不跑？");
  assert.match(strParts[1].text, /\[当前时间：2026-12-13 周日 17:54（下午）/);

  // 幂等：再次追加不重复
  const outStr2 = appendTurnTimeHint(outStr, t) as { role: string; content: { type: string; text: string }[] }[];
  assert.equal(outStr2[1].content.length, 2);

  // 2. Array 多模态内容 + stripReminder
  const origArr = [
    {
      role: "user",
      content: [
        { type: "text", text: "看看这张配速图" },
        { type: "image", image: "data:image/jpeg;base64,abc" },
        { type: "text", text: "These context blocks changed after the system prompt was written.\n\nDATA_SNAPSHOT..." },
      ],
    },
  ];
  const outArr = appendTurnTimeHint(origArr, t, { stripReminder: true }) as {
    role: string;
    content: { type: string; text?: string; image?: string }[];
  }[];
  assert.equal(origArr[0].content.length, 3);
  assert.equal(outArr[0].content.length, 3);
  assert.equal(outArr[0].content[0].text, "看看这张配速图");
  assert.equal(outArr[0].content[1].type, "image");
  assert.match(String(outArr[0].content[2].text), /^\[当前时间：2026-12-13 周日 17:54/);

  // 3. 末条非 user 或空数组原样返回
  const nonUser = [{ role: "assistant", content: "ok" }];
  assert.equal(appendTurnTimeHint(nonUser, t), nonUser);
  assert.deepEqual(appendTurnTimeHint([], t), []);
});

test("rulesFingerprint 具有确定性且对改动敏感", () => {
  const a = rulesFingerprint("hello rules");
  const b = rulesFingerprint("hello rules");
  const c = rulesFingerprint("hello rules!");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^v1-\d+-[0-9a-z]+$/);
});

test("源码回归守卫：上下文块启用 whenChanged=remind，且 onStart/beforeTurn 自动刷新并注入时间", () => {
  const src = readFileSync(new URL("../src/sport-agent.ts", import.meta.url), "utf8");
  const ctxStart = src.indexOf("configureContext()");
  const ctxBlock = src.slice(ctxStart, src.indexOf("@callable()", ctxStart));

  const remindMatches = ctxBlock.match(/whenChanged:\s*"remind"/g) || [];
  assert.equal(remindMatches.length, 6, "soul, user_profile(x2), coaching_notes(x2), data_snapshot 均应配置 whenChanged: 'remind'");

  const onStartBlock = src.slice(src.indexOf("async onStart()"), src.indexOf("async visionRetry()"));
  assert.match(onStartBlock, /ensurePromptFresh/);

  const beforeTurnBlock = src.slice(src.indexOf("async beforeTurn("), src.indexOf("async modelCommand("));
  assert.match(beforeTurnBlock, /ensurePromptFresh/);
  assert.match(beforeTurnBlock, /appendTurnTimeHint/);
});
