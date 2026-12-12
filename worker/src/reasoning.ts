// 同轮工具调用间的思考链续传（Interleaved Thinking）：
// - DeepSeek 推理模型跨轮对话时应丢弃上一轮 reasoning_content，
//   但在「同一轮多步调工具」期间，把上一步 assistant(tool_calls) 的 reasoning_content 带回，
//   模型可接续推理、避免工具返回后失忆重想。
// - 纯函数 + 零延迟 TransformStream，方便单测且绝不阻塞流式输出。

export interface SseStepCapture {
  think: string;
  content: string;
  toolNames: string[];
  toolCallIds: string[];
  usage: unknown;
  firstChunkMs: number;
  firstContentMs: number;
}

/**
 * 在请求体中，仅为「最后一条 user 消息之后」且含 tool_calls 的 assistant 消息注入上一步的 reasoning_content。
 * 跨轮历史消息绝不注入，非 deepseek 模型默认不注入。
 */
export function injectTurnReasoning(
  body: string | null,
  reasoningByToolCallId: ReadonlyMap<string, string>,
  model: string,
): { body: string | null; injected: number } {
  if (!body || !reasoningByToolCallId.size || !/deepseek/i.test(model)) {
    return { body, injected: 0 };
  }
  try {
    const parsed = JSON.parse(body) as { messages?: Array<Record<string, unknown>> };
    const msgs = parsed.messages;
    if (!Array.isArray(msgs) || !msgs.length) return { body, injected: 0 };

    let lastUserIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx < 0) return { body, injected: 0 };

    let injected = 0;
    for (let i = lastUserIdx + 1; i < msgs.length; i++) {
      const m = msgs[i];
      if (m?.role !== "assistant" || m.reasoning_content) continue;
      const tcs = m.tool_calls;
      if (!Array.isArray(tcs) || !tcs.length) continue;
      for (const tc of tcs as Array<{ id?: string }>) {
        const id = typeof tc?.id === "string" ? tc.id : "";
        const saved = id ? reasoningByToolCallId.get(id) : undefined;
        if (saved) {
          m.reasoning_content = saved;
          injected++;
          break;
        }
      }
    }
    if (!injected) return { body, injected: 0 };
    return { body: JSON.stringify(parsed), injected };
  } catch {
    return { body, injected: 0 };
  }
}

/** 当网关拒绝 assistant.reasoning_content（如 400）时剥离该字段，便于无感降级重试。 */
export function stripTurnReasoning(body: string | null): string | null {
  if (!body) return body;
  try {
    const parsed = JSON.parse(body) as { messages?: Array<Record<string, unknown>> };
    if (!Array.isArray(parsed.messages)) return body;
    let changed = false;
    for (const m of parsed.messages) {
      if (m && "reasoning_content" in m) {
        delete m.reasoning_content;
        changed = true;
      }
    }
    return changed ? JSON.stringify(parsed) : body;
  } catch {
    return body;
  }
}

export interface TapSseOptions {
  /** 相邻两个 SSE 分片（含 reasoning_content）的最大空闲毫秒数；超时触发 onIdleTimeout 主动中止死流。 */
  idleTimeoutMs?: number;
  onIdleTimeout?: () => void;
}

/**
 * 零延迟透传 SSE 流：原样把字节交给下游 AI SDK，同时在 flush() 前同步完成
 * reasoning_content / tool_call_id / usage 的提取，保证下一步请求发出前缓存已就绪。
 * 若配置 idleTimeoutMs，只要持续收到任意 SSE 字节（包含 reasoning_content）就会重置计时，
 * 既绝不误杀正常长思考，又能及时掐断真正卡死的半开连接。
 */
export function tapSseStream(
  body: ReadableStream<Uint8Array>,
  startedAt: number,
  onDone: (cap: SseStepCapture) => void,
  opts?: TapSseOptions,
): ReadableStream<Uint8Array> {
  const dec = new TextDecoder();
  let buf = "";
  let think = "";
  let content = "";
  const toolNames: string[] = [];
  const toolCallIds: string[] = [];
  let usage: unknown = null;
  let firstChunkMs = -1;
  let firstContentMs = -1;
  const idleMs = opts?.idleTimeoutMs && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const clearIdle = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const armIdle = () => {
    if (!idleMs || finished) return;
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (!finished) opts?.onIdleTimeout?.();
    }, idleMs);
  };
  armIdle();

  const parseLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const obj = JSON.parse(payload) as {
        usage?: unknown;
        choices?: Array<{ delta?: Record<string, unknown> }>;
      };
      if (obj.usage) usage = obj.usage;
      const delta = obj.choices?.[0]?.delta;
      if (!delta) return;
      const rc = typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
          ? delta.reasoning
          : typeof delta.thinking === "string"
            ? delta.thinking
            : "";
      if (rc) think += rc;
      if (typeof delta.content === "string" && delta.content) {
        if (firstContentMs < 0) firstContentMs = Date.now() - startedAt;
        content += delta.content;
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls as Array<{ id?: string; function?: { name?: string } }>) {
          if (typeof tc?.id === "string" && tc.id && !toolCallIds.includes(tc.id)) {
            toolCallIds.push(tc.id);
          }
          if (typeof tc?.function?.name === "string" && tc.function.name) {
            toolNames.push(tc.function.name);
          }
        }
      }
    } catch { /* 忽略非 JSON SSE 行 */ }
  };

  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      armIdle();
      if (firstChunkMs < 0) firstChunkMs = Date.now() - startedAt;
      controller.enqueue(chunk);
      try {
        buf += dec.decode(chunk, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          parseLine(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
        }
      } catch { /* 采样失败不影响主响应流 */ }
    },
    flush() {
      finished = true;
      clearIdle();
      try {
        buf += dec.decode();
        if (buf.trim()) parseLine(buf);
      } catch { /* 忽略 */ }
      try {
        onDone({ think, content, toolNames, toolCallIds, usage, firstChunkMs, firstContentMs });
      } catch { /* 回调异常不破坏流结束 */ }
    },
  }));
}
