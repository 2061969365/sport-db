// 同轮工具调用间思考链续传（Interleaved Thinking）单测。
import { test } from "node:test";
import assert from "node:assert/strict";
import { injectTurnReasoning, stripTurnReasoning, tapSseStream, type SseStepCapture } from "../src/reasoning.ts";

test("injectTurnReasoning：仅在最后一条 user 之后的 assistant(tool_calls) 注入，跨轮历史不注入", () => {
  const map = new Map<string, string>([
    ["call_old", "上一轮思考"],
    ["call_now", "本轮第一步思考"],
  ]);
  const req = JSON.stringify({
    model: "deepseek-v4.1-flash-free",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "第一轮问题" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_old", type: "function", function: { name: "a", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_old", content: "ok" },
      { role: "assistant", content: "第一轮答复" },
      { role: "user", content: "第二轮问题" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_now", type: "function", function: { name: "b", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_now", content: "data" },
    ],
  });

  const out = injectTurnReasoning(req, map, "deepseek-v4.1-flash-free");
  assert.equal(out.injected, 1);
  const parsed = JSON.parse(out.body!) as { messages: Array<Record<string, unknown>> };
  assert.equal(parsed.messages[2].reasoning_content, undefined, "跨轮历史绝不注入");
  assert.equal(parsed.messages[6].reasoning_content, "本轮第一步思考");

  // 非 deepseek 模型不注入
  const nonDs = injectTurnReasoning(req, map, "mimo-v2.6-flash-free");
  assert.equal(nonDs.injected, 0);

  // stripTurnReasoning 可干净剥离，用于 400 降级重试
  const stripped = JSON.parse(stripTurnReasoning(out.body)!) as { messages: Array<Record<string, unknown>> };
  assert.equal(stripped.messages[6].reasoning_content, undefined);
});

test("tapSseStream：零改动透传原始字节，并在流结束前同步提取 reasoning_content 与 tool_call_id", async () => {
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", reasoning_content: "先查 " } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "12-10 数据" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_xyz", function: { name: "workout_series", arguments: "{}" } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens_details: { reasoning_tokens: 42 } } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");

  const src = new ReadableStream<Uint8Array>({
    start(c) {
      const enc = new TextEncoder();
      c.enqueue(enc.encode(sse.slice(0, 80)));
      c.enqueue(enc.encode(sse.slice(80)));
      c.close();
    },
  });

  let captured: SseStepCapture | null = null;
  const tapped = tapSseStream(src, Date.now(), (cap) => { captured = cap; });
  const reader = tapped.getReader();
  const dec = new TextDecoder();
  let passthrough = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    passthrough += dec.decode(value, { stream: true });
  }
  passthrough += dec.decode();

  assert.equal(passthrough, sse, "原始 SSE 字节必须一字不差透传给 AI SDK");
  assert.ok(captured, "流结束前必须已触发 onDone");
  assert.equal(captured!.think, "先查 12-10 数据");
  assert.deepEqual(captured!.toolCallIds, ["call_xyz"]);
  assert.deepEqual(captured!.toolNames, ["workout_series"]);
});

test("tapSseStream：持续推 reasoning_content 时续命不触发空闲超时，真正卡死才触发", async () => {
  let timedOut = 0;
  const enc = new TextEncoder();
  const src = new ReadableStream<Uint8Array>({
    async start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "a" } }] })}\n\n`));
      await new Promise((r) => setTimeout(r, 35));
      c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "b" } }] })}\n\n`));
      await new Promise((r) => setTimeout(r, 35));
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  const tapped = tapSseStream(src, Date.now(), () => {}, {
    idleTimeoutMs: 70,
    onIdleTimeout: () => { timedOut++; },
  });
  const r = tapped.getReader();
  while (!(await r.read()).done) { /* drain */ }
  assert.equal(timedOut, 0, "每 35ms 有分片时不应触发 70ms 空闲超时");

  let stalled = 0;
  const hung = new ReadableStream<Uint8Array>({
    start() { /* 故意不推送也不关闭，模拟死连接 */ },
  });
  const tappedHung = tapSseStream(hung, Date.now(), () => {}, {
    idleTimeoutMs: 40,
    onIdleTimeout: () => { stalled++; },
  });
  await new Promise((res) => setTimeout(res, 90));
  await tappedHung.cancel().catch(() => null);
  assert.equal(stalled, 1, "超过 idleTimeoutMs 无任何分片必须触发空闲回调");
});
