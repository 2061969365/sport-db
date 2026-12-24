// 通知层：从 turn 结果里取文本、按码点裁剪、往 Telegram 回消息。
// server.ts（同步路径）与 sport-agent.ts（异步 onChatResponse）共用，避免两份实现。
import type { Env } from "./env";

/** 按码点截断（slice 会切散 emoji/代理对），留 3500 给 TG 4096 上限。 */
export function clip(text: string, n = 3500): string {
  const units = Array.from(text);
  return units.length <= n ? text : units.slice(0, n).join("");
}

/** 从 turn 结果 / UIMessage / runTurn 返回值里取纯文本（含中间旁白）。 */
export function messageText(result: unknown): string {
  const msg = (result as { message?: { content?: unknown; parts?: { type?: string; text?: string }[] } })?.message;
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.parts)) {
    return msg.parts.filter((p) => p?.type === "text").map((p) => p.text ?? "").join("");
  }
  return "";
}

/** 工具调用前常见的「我查一下」旁白：短、且含过程动词，才丢。 */
const CHATTER = /(稍等|稍候|马上|这就|正在|我先|让我|帮你(查|看|翻|对|拉|排|算)|我(去|来)?(查|看|翻|对)一下)/;

/**
 * 只取「最终答复」：多步 turn 里模型会在工具调用之间插旁白
 * （实测计划类回答开头会粘出「收到…我来帮你排…刚看到你的近况…」一串碎片）。
 * 这里按 step / 工具把文本切成段，丢掉非最后一段里的短旁白，其余按顺序保留。
 *
 * 关键：不能只取「最后一次工具调用之后」——模型常把完整分析写在前面，
 * 再调 set_context 存备忘，最后补一句「记好了」，那样整段分析会被丢掉，
 * 用户就只收到一句「记好了」。
 */
export function finalReplyText(result: unknown): string {
  const msg = (result as { message?: { content?: unknown; parts?: { type?: string; text?: string }[] } })?.message;
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  const parts = Array.isArray(msg.parts) ? msg.parts : [];
  if (!parts.length) return "";
  const typeOf = (p: { type?: string }) => String(p?.type || "");
  const segments: string[] = [];
  let cur = "";
  for (const p of parts) {
    const t = typeOf(p);
    if (t.startsWith("text")) { cur += p.text ?? ""; continue; }
    if (t === "reasoning" || t === "source-url") continue;
    if (cur.trim()) segments.push(cur.trim());
    cur = "";
  }
  if (cur.trim()) segments.push(cur.trim());
  if (!segments.length) return "";
  const kept = segments.filter((s, i) =>
    !(i < segments.length - 1 && s.length <= 80 && CHATTER.test(s)));
  return (kept.length ? kept : segments).join("\n\n");
}

export function tgApi(env: Env, method: string, payload: unknown) {
  return fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 轻量 Markdown → Telegram HTML 转换：
 * 保留代码块/行内代码原样转义，将标题、加粗、链接、无序列表转为 TG 支持的 HTML。
 */
export function mdToTgHtml(md: string): string {
  const slots: string[] = [];
  const hold = (html: string): string => {
    const idx = slots.length;
    slots.push(html);
    return `\u0000TGSLOT${idx}\u0000`;
  };

  let s = String(md ?? "");
  // 1) 保护代码块
  s = s.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_m, code: string) =>
    hold(`<pre><code>${escHtml(code.replace(/\n$/, ""))}</code></pre>`));
  // 2) 保护行内代码
  s = s.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    hold(`<code>${escHtml(code)}</code>`));

  // 3) 转义普通文本中的 HTML 特殊字符
  s = escHtml(s);

  // 4) 链接 [text](https://...)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
    `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`);

  // 5) 标题行 (# ~ ######) → 加粗
  s = s.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");

  // 6) 加粗 **text**（避免跨段落误伤）
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, "<b>$1</b>");

  // 7) 列表前缀 - / * → •
  s = s.replace(/^([ \t]*)[-*]\s+/gm, "$1• ");

  // 8) 还原代码占位
  s = s.replace(/\u0000TGSLOT(\d+)\u0000/g, (_m, n: string) => slots[Number(n)] ?? "");
  return s;
}

export interface TgSendOptions {
  replyMarkup?: Record<string, unknown>;
}

/** 生成写库确认内联按钮（每个待确认动作一行：[✅ 确认] [❌ 取消]）。 */
export function buildConfirmMarkup(actions: Array<{ id: string; label?: string }>): Record<string, unknown> | undefined {
  if (!actions.length) return undefined;
  return {
    inline_keyboard: actions.slice(-3).map((a) => {
      const short = a.label ? ` ${a.label.slice(0, 14)}` : "";
      return [
        { text: `✅ 确认${short}`, callback_data: `act:ok:${a.id}` },
        { text: "❌ 取消", callback_data: `act:no:${a.id}` },
      ];
    }),
  };
}

/** 生成跑后一键体感打卡按钮（点击 0 token 写入 data/wellness.csv）。 */
export function buildWellnessMarkup(date: string): Record<string, unknown> | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  return {
    inline_keyboard: [[
      { text: "😌 轻松", callback_data: `well:${date}:3:轻松` },
      { text: "🙂 适中", callback_data: `well:${date}:5:适中` },
      { text: "😮‍💨 偏累", callback_data: `well:${date}:7:偏累` },
      { text: "🥵 很顶", callback_data: `well:${date}:9:很顶` },
    ]],
  };
}

export async function tgSend(
  env: Env, chatId: number | string, text: string, opts?: TgSendOptions,
): Promise<boolean> {
  // 长回复按行切成多条发，不再 clip 掉后半段（分析/计划类回答经常超过 3500 字）。
  // 默认用 HTML 渲染 Markdown；仅当 TG 返回实体解析 400 时降级纯文本重发一次。
  // 429/5xx 退避重试 3 次（429 读 retry_after）；最终失败返回 false，让上层可重放。
  let allOk = true;
  const pieces = splitForTg(text);
  for (let idx = 0; idx < pieces.length; idx++) {
    const piece = pieces[idx];
    const markup = idx === pieces.length - 1 ? opts?.replyMarkup : undefined;
    let sent = false;
    let useHtml = true;
    for (let attempt = 0; attempt < 3; attempt++) {
      const payload = useHtml
        ? {
          chat_id: chatId,
          text: mdToTgHtml(piece),
          parse_mode: "HTML",
          disable_web_page_preview: true,
          ...(markup ? { reply_markup: markup } : {}),
        }
        : {
          chat_id: chatId,
          text: piece,
          disable_web_page_preview: true,
          ...(markup ? { reply_markup: markup } : {}),
        };
      const r = await tgApi(env, "sendMessage", payload).catch(() => null);
      if (r && r.ok) { sent = true; break; }
      if (!r) {
        await new Promise((x) => setTimeout(x, 800 * (attempt + 1)));
        continue;
      }
      const body = await r.text().catch(() => "");
      console.error(`[tgSend-fail chat=${chatId}]`, r.status, body.slice(0, 200));
      if (r.status === 400 && useHtml && /can't parse entities|parse/i.test(body)) {
        useHtml = false;
        continue;
      }
      if (r.status !== 429 && r.status < 500) break;
      let wait = 800 * (attempt + 1);
      try {
        const j = JSON.parse(body) as { parameters?: { retry_after?: number } };
        const ra = Number(j?.parameters?.retry_after);
        if (ra > 0) wait = Math.min(10_000, ra * 1000);
      } catch { /* 非 JSON 就按退避 */ }
      await new Promise((x) => setTimeout(x, wait));
    }
    if (!sent) allOk = false;
  }
  return allOk;
}

/** 回应 Telegram 按钮点击（消掉按钮加载圈）。 */
export async function tgAnswerCallback(env: Env, callbackQueryId: string, text = ""): Promise<void> {
  if (!callbackQueryId) return;
  await tgApi(env, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: text.slice(0, 120) } : {}),
  }).catch(() => null);
}

/** 清掉旧消息上的内联按钮，防止重复点击。 */
export async function tgClearButtons(env: Env, chatId: number | string, messageId?: number): Promise<void> {
  if (!messageId) return;
  await tgApi(env, "editMessageReplyMarkup", {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: [] },
  }).catch(() => null);
}

/** 发送一条短消息并返回 message_id（用于长思考进度占位，出结果后原地编辑替换）。 */
export async function tgSendReturnId(
  env: Env, chatId: number | string, text: string,
): Promise<number | null> {
  if (!env.TG_BOT_TOKEN) return null;
  const r = await tgApi(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    disable_notification: true,
  }).catch(() => null);
  if (!r || !r.ok) return null;
  try {
    const j = await r.json() as { ok?: boolean; result?: { message_id?: number } };
    return j?.ok && typeof j.result?.message_id === "number" ? j.result.message_id : null;
  } catch {
    return null;
  }
}

/** 原地编辑 Telegram 消息（默认 HTML，实体解析 400 自动降级纯文本），用于进度占位无缝替换成最终回复。 */
export async function tgEditMessage(
  env: Env, chatId: number | string, messageId: number, text: string, opts?: TgSendOptions,
): Promise<boolean> {
  if (!env.TG_BOT_TOKEN || !messageId) return false;
  let useHtml = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    const payload = useHtml
      ? {
        chat_id: chatId,
        message_id: messageId,
        text: mdToTgHtml(text),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(opts?.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
      }
      : {
        chat_id: chatId,
        message_id: messageId,
        text,
        disable_web_page_preview: true,
        ...(opts?.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
      };
    const r = await tgApi(env, "editMessageText", payload).catch(() => null);
    if (r && r.ok) return true;
    const body = r ? await r.text().catch(() => "") : "";
    if (r?.status === 400 && /message is not modified/i.test(body)) return true;
    if (r?.status === 400 && useHtml && /can't parse entities|parse/i.test(body)) {
      useHtml = false;
      continue;
    }
    break;
  }
  return false;
}

/** 删除占位消息（当最终回复过长需分片发送或原地编辑失败时清理）。 */
export async function tgDeleteMessage(
  env: Env, chatId: number | string, messageId?: number,
): Promise<void> {
  if (!env.TG_BOT_TOKEN || !messageId) return;
  await tgApi(env, "deleteMessage", { chat_id: chatId, message_id: messageId }).catch(() => null);
}

/** 注册 Telegram 快捷命令菜单（幂等，由 TG DO 首次唤醒时调用）。 */
export async function tgSetCommands(env: Env): Promise<boolean> {
  if (!env.TG_BOT_TOKEN) return false;
  const commands = [
    { command: "today", description: "0 token 秒看今日计划、倒计时与本周跑量" },
    { command: "profile", description: "查看当前跑者档案与教练备忘" },
    { command: "soul", description: "查看教练人格 (soul.md)" },
    { command: "status", description: "查看上下文水位与近7天用量" },
    { command: "new", description: "清空当前对话（保留长期档案）" },
    { command: "usage", description: "查看模型调用与 token 统计" },
    { command: "backup", description: "备份当前对话到私有仓" },
    { command: "model", description: "查看或切换模型与网关" },
    { command: "help", description: "使用指南与指令速查" },
  ];
  const r = await tgApi(env, "setMyCommands", { commands }).catch(() => null);
  return !!(r && r.ok);
}

/** 「正在输入」指示（Telegram 侧有效约 5 秒）：长 turn 每步刷新一次，别让用户以为死了。 */
export async function tgTyping(env: Env, chatId: number | string): Promise<void> {
  await tgApi(env, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => null);
}

/** 长回复按行切成多条（体检报告可能超过单条上限）；超长单行按码点硬切。 */
export function splitForTg(text: string, per = 3500): string[] {
  if (Array.from(text).length <= per) return [text];
  const out: string[] = [];
  let buf = "";
  const pushBuf = () => { if (buf) { out.push(buf); buf = ""; } };
  for (const rawLine of text.split("\n")) {
    let line = rawLine;
    // 单行本身超过上限：先整行硬切，别把 4000 字的段落整段塞给 Telegram。
    while (Array.from(line).length > per) {
      pushBuf();
      const units = Array.from(line);
      out.push(units.slice(0, per).join(""));
      line = units.slice(per).join("");
    }
    if (Array.from(buf + line).length + 1 > per) {
      pushBuf();
      buf = line;
    } else {
      buf = buf ? `${buf}\n${line}` : line;
    }
  }
  pushBuf();
  return out;
}

/** 飞书回消息（先在回调里取 tenant_access_token，再按 chat_id 推）。未配置则静默跳过。 */
export async function feishuSend(env: Env, chatId: string, text: string): Promise<void> {
  if (!env.FEISHU_APP_ID || !env.FEISHU_APP_SECRET) return;
  try {
    const tr = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
    });
    const tok = (await tr.json()) as { code?: number; tenant_access_token?: string };
    if (tok.code !== 0 || !tok.tenant_access_token) {
      console.error("[feishu-token-fail]", tr.status, tok.code);
      return;
    }
    const r = await fetch("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok.tenant_access_token}` },
      body: JSON.stringify({ receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: clip(text, 8000) }) }),
    });
    if (!r.ok) console.error(`[feishuSend-fail chat=${chatId}]`, r.status);
  } catch (e) {
    console.error("[feishuSend-error]", e instanceof Error ? e.message : String(e));
  }
}
