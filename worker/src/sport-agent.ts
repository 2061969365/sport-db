// SportDbAgent：Think harness 上的运动教练 + 账本管理员。
// 记忆进 DO state/Session；运动数据仍在 GitHub（tools 经 Contents API）。
import { Think } from "@cloudflare/think";
import type { ThinkSession } from "@cloudflare/think";
import { createCompactFunction } from "agents/sessions";
import { callable } from "agents";
import { tool, type ModelMessage } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { z } from "zod";
import type { Env } from "./env";
import {
  buildConfirmMarkup, buildWellnessMarkup, feishuSend, finalReplyText, splitForTg,
  tgDeleteMessage, tgEditMessage, tgSend, tgSendReturnId, tgSetCommands, tgTyping,
  type TgSendOptions,
} from "./notify";
import { pickReasoningEffort, type ReasoningEffort } from "./effort";
import { injectTurnReasoning, stripTurnReasoning, tapSseStream } from "./reasoning";
import { isPaused } from "./pause";
import {
  analyzeSignals, appendTurnTimeHint, bjClock, bjHour, bjMonday, buildSnapshot, bjToday, formatTodayCard,
  pickRaceEveGoal, rulesFingerprint, shouldSendWeeklyRecap, shouldStaySilent,
} from "./proactive";
import { analyzeRunDecoupling, buildTrainingDiagnosis, formatKmSplitsBlock } from "./coachload";
import {
  activePlanSnapshot, listPlans, normalizePlan, pickActivePlan, planPath, planProgress,
  planSignals, readPlan, reconcilePlanWithWorkouts, syncActivePlanWithWorkouts, writePlan,
} from "./plan";
import { extractUsage, formatUsage, type DayMetric } from "./metrics";
import { gatewayError, nonStreamToSse, sseFromResponse, sseText, type ChatCompletionLike } from "./gateway";
import { countImageParts, hasImagePart, hasRecentImageMarker, injectImageParts } from "./imageparts";
import { autoRetryReviews, imageDataUrl, retryReview, UA_BROWSER } from "./photo.ts";
import { ghDeleteFile, ghGetFile } from "./github.ts";
import {
  defaultCfg, formatCfg, listGatewayModels, loadCfg, normalizeEndpoint, parseModelCommand,
  probeCfg, resetCfg, saveCfg, validModelId, type ModelCfg,
} from "./modelcfg";
import {
  CHAT_EXPORT_MIN_GAP_MS, REMINDERS_PATH, chatBackupEnabled, chatPath, formatTranscript,
  mergeReminders, readStateJson, rearmPlan, shouldExportChat, writeStateJson, writeStateText,
  type ReminderState,
} from "./state";
import {
  NOTES_PATH, NOTES_SEED, PROFILE_PATH, PROFILE_SEED, SOUL_PATH, SOUL_SEED,
  extractRaceGoals, isRecoveryProfile, profileShared, repoProfileProvider, validateSoulContent,
} from "./profile";
import { toolFetchUrl, toolWeather, toolWebSearch } from "./web";
import {
  RUN_TYPES, WORKOUT_TYPES, diffNewWorkouts, fetchLatestMiSyncRun, formatSyncDiff, formatSyncSummary, formatWellnessLines,
  invalidateAllDataCache, loadDailySummary, loadWellness, loadWorkoutSeriesRows, loadWorkouts,
  toolAppendWorkout, toolCompare, toolConfirmReview, toolDeleteWorkout, toolGetSummary, toolListDir,
  toolListReview, toolLogWellness, toolQueryWorkouts, toolReadRepoFile, toolRecords,
  toolStatsWorkouts, toolTrends, toolUpdateWorkout, toolWorkoutSeries,
  triggerMiSyncDispatch, type SqlTag,
} from "./github";

const COACH_SYS =
  "你是他的私人跑步教练与搭档。人格见 soul 上下文块，工程铁律见 rules 上下文块。";

/** 压缩用摘要：同网关直调（流式，和对话保持一致），4000 token 上限（推理预留，见实测）。 */
async function summarizeText(env: Env, prompt: string, cfg?: ModelCfg): Promise<string> {
  const ep = cfg?.endpoint || env.VISION_ENDPOINT;
  const r = await fetch(ep, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": UA_BROWSER,
      Accept: "text/event-stream",
      Authorization: `Bearer ${env.VISION_API_KEY || "1"}`,
    },
    body: JSON.stringify({
      model: cfg?.model || env.VISION_MODEL || "deepseek-v4.1-flash-free",
      reasoning_effort: "low",
      stream: true,
      max_tokens: 4000,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!r.ok) throw new Error(`摘要模型接口 ${r.status}`);
  const text = sseText(await r.text()).trim();
  if (!text) throw new Error("摘要返回为空");
  return text;
}

/**
 * 让模型写一条主动提醒（而不是发固定模板）。
 * 输入：今天、触发信号、数据快照；输出：2-4 句有判断的话。
 * 失败返回空串，调用方回退到模板文案。
 */
async function composeCoachNote(
  env: Env, cfg: ModelCfg | undefined, signal: string, snapshot: string, extra = "",
  history = "", soul = "",
): Promise<string> {
  const ep = cfg?.endpoint || env.VISION_ENDPOINT;
  const prompt =
    (soul.trim() ? `你的人格与说话方式（严格按这个感觉开口）：\n${soul.trim()}\n\n` : "")
    + "现在你要主动给他发一条消息（不是回答提问）。\n"
    + `现在时间：${bjClock()}（北京时间）\n`
    + `背景：\n${snapshot}\n` + (extra ? `\n${extra}\n` : "")
    + (history ? `\n你俩最近的实际对话（最后一条在下）：\n${history}\n` : "")
    + `\n今天触发的信号：${signal}\n\n`
    + "由你决定现在说不说、说什么：\n"
    + "- 如果上面有对话，必须接着最近的语境说，像同一个人继续说，不能像另一个人突然插话；已经说过的不要重复；\n"
    + "- 如果你判断不值得打扰（不紧急、刚提醒过、说了也是废话），只输出 SILENT，一个字都不要多；\n"
    + "- 要说就 2-4 句，口语，像教练随手发的微信：不要标题、不要列表、不要客套开场；\n"
    + "- 必须有具体数字（来自上面的背景），必须有明确判断（该练/该歇/该减量/该补哪块），模棱两可不如不说；\n"
    + "- 看到他没意识到的隐患（心率偏高、配速过快、碎片/重复、赛前该减量、计划漏练）直接点出来；\n"
    + "- 结尾最多问一个问题，或者干脆不问。\n"
    + "只输出消息本身，不要解释你的判断过程。";
  try {
    const r = await fetch(ep, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA_BROWSER,
        Accept: "text/event-stream",
        Authorization: `Bearer ${env.VISION_API_KEY || "1"}`,
      },
      body: JSON.stringify({
        model: cfg?.model || env.VISION_MODEL,
        reasoning_effort: "high",
        stream: true,
        max_tokens: 1200,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!r.ok) return "";
    return sseText(await r.text()).trim();
  } catch {
    return "";
  }
}

/** 把消息部件里残留的 @@IMG@@<url> 标记换成文字（否则此后每轮都当成图片轮）。 */
function scrubMarker<T>(value: T): T {
  if (typeof value === "string") {
    return value.replace(/@@IMG@@\S+/g, "（图片已看过）") as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => scrubMarker(v)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubMarker(v);
    }
    return out as T;
  }
  return value;
}

/** Date → 北京时间 ISO（带 +08:00），存/显示都用它，避免 UTC 被误读。 */
function bjIso(d: Date): string {
  const t = new Date(d.getTime() + 8 * 3600_000);
  return t.toISOString().replace(/\.\d{3}Z$/, "").replace(/Z$/, "") + "+08:00";
}

// Think 框架会自动挂 7 个本地 workspace 文件工具（read/write/edit/list/find/grep/delete），
// 本项目数据全在 GitHub 工具里，在 beforeTurn 里用 activeTools 剥离（放在 RULES_BLOCK 之前，避免干扰单测扫描）。
const WORKSPACE_TOOL_NAMES = new Set(["read", "write", "edit", "list", "find", "grep", "delete", "bash"]);

// 人格与说话质感已拆进 profile/soul.md（soul 上下文块）；这里只放工程、工具与数据安全铁律，避免把人设写成客服禁令。
const RULES_BLOCK =
  "【先洞察，再开口】\n"
  + "· 聊训练、复盘、排课或回答“怎么练/正常吗”时，开口前先把数据（近期跑量走势、ACWR、心率区间、能力基线、最近 5 次训练标签、当前计划）与体感/伤痛串成一条线：抓住最关键的一个矛盾或机会直接点破，用具体配速、心率、距离说话；如果是纯闲聊或情绪吐槽（未问训练安排、未报伤痛部位），数据只当背景心照不宣，不主动开课表或心率处方。\n"
  + "· 判断疲劳别只看周跑量或 ACWR：先扫一眼近 72 小时有没有单次高强度/长距离硬课（高心率或接近最佳配速），再结合近 30 天强度分布，把“量少但次次硬顶”和“真练过量”区分开。\n"
  + "· 工具一次调准：深度复盘或结构分析时，一次并行调完 `workout_series` 和 `analyze_training(mode=\"diagnosis\")`，别分两三轮挤牙膏；未知常驻城市时别空调 `weather`。\n"
  + "· 排课表或给提升方案时，如果 user_profile 缺决定性前提（目标、伤痛 0-10 分与诱发反应、每周可练天数与时长），绝不硬编通用模板；先给基于真实数据的眼下安排，最多在结尾留一个自然追问。\n"
  + "· 输出习惯：少用 `##` 大标题和 ①②③ 汇报清单，重点加粗点出即可；绝不在嘴里暴露工具名、快照名或“我已帮你更新档案”；真缺决定性前提时，结尾最多留一个自然追问（能不问就不问）。\n"
  + "【静默记账与底线】\n"
  + "· 只要他提到目标、体征（年龄/身高/体重/静息或最大心率）、伤痛变化、每周可练天数或训练阶段，回复前默默调 set_context 更新 user_profile 对应分区（保留其他分区，替换「待确认」）；提到当天累不累、RPE 或疼痛分值时默默调 log_wellness 记下（只记用户亲口说的，别猜数字，同日已有相同记录别重复记）；coaching_notes 最多留 5 条带 [YYYY-MM-DD] 的短期跟进，过期的删掉，不写规则和流水账。\n"
  + "· 当用户明确要求调整你的性格、语气、主见或相处方式时，调 update_soul 传入完整的更新后 soul.md 正文，先拿预览等他确认再写入（绝不用 set_context 改 soul）。\n"
  + "· 职业底线：1) 疼、晕、胸闷、夜间心悸永远压过任何训练计划；2) 数字必须来自快照或工具，查不到就说查不到，绝不编；3) 目标是他的，不是你的——只认他亲口说过的话或 user_profile 里他确认过的条目；4) 改/删/补录/存计划/改人格一律先给预览和影响，等他说确认再写（电报会自动附确认按钮，文字说确认时调 confirm_action）；5) 别碰 workspace 的内置文件工具，只在最终答复说话；6) 说周/月数字必带日期范围（本周从周一算，区别于近 7 天）。\n";

export class SportDbAgent extends Think<Env> {
  // 内置 workspace 的 bash 工具对本项目无用且危险，直接关闭；
  // 其余 workspace 文件工具用 rules block 约束（数据只在 GitHub 三个工具里）。
  workspaceBash = false;

  /** 运行时模型配置（来自仓里 config/model.json，30 秒缓存）。用 /model 命令可改。 */
  private cfgCache?: { cfg: ModelCfg; at: number };
  /** 补录已提交、但还没确认入库的 review 文件；等 onChatResponse 成功后再删。 */
  private pendingReviewDeletes: string[] = [];
  /** 本轮预览产生的待确认写操作：onChatResponse 推到 Telegram 时自动附内联确认按钮。 */
  private turnPendingButtons: Array<{ id: string; label: string }> = [];
  /** Telegram 长思考进度保活（连续 typing + 5.5 秒后发轻量占位，出结果后原地编辑替换）。 */
  private tgTypingTimer?: ReturnType<typeof setInterval>;
  private tgProgressDelay?: ReturnType<typeof setTimeout>;
  private tgProgressMsg?: { chatId: string; messageId: number; updated?: boolean };
  /** 流式空闲看门狗：DeepSeek 思考流（reasoning_content）对 AI SDK 不可见，给足 5 分钟防误杀；真实死连接由底层 60s 建连 + 90s SSE 空闲看门狗精准掐断。 */
  override chatStreamStallTimeoutMs = 300_000;

  /** 读取当前回复目标（供进度占位、推送、错误兜底复用）。 */
  private currentReplyTarget(): { channel: string; chatId: string } {
    try {
      const tv = this.sql`SELECT channel, chat_id FROM reply_target WHERE slot = 'current'` as
        { channel?: string; chat_id?: string }[];
      return { channel: tv[0]?.channel || "", chatId: tv[0]?.chat_id || "" };
    } catch {
      return { channel: "", chatId: "" };
    }
  }

  /** 启动 Telegram 长轮次进度保活：每 4.5s 续发 typing，超过 5.5s 发一条轻提示，完成后原地替换。 */
  private startTgProgress(effort: ReasoningEffort): void {
    this.stopTgProgress();
    const { channel, chatId } = this.currentReplyTarget();
    if (channel !== "tg" || !chatId || !this.env.TG_BOT_TOKEN) return;
    const startedAt = Date.now();
    this.tgTypingTimer = setInterval(() => {
      if (Date.now() - startedAt > 240_000) {
        if (this.tgTypingTimer) { clearInterval(this.tgTypingTimer); this.tgTypingTimer = undefined; }
        return;
      }
      void tgTyping(this.env, chatId);
    }, 4500);
    // off 档通常 5s 内直出，不发占位避免闪烁；low/high 超过 5.5s 给个轻提示消除干等感。
    if (effort !== "off") {
      const hint = effort === "high" ? "⏳ 正在翻你的训练数据并分析…" : "⏳ 正在查一下你的记录…";
      this.tgProgressDelay = setTimeout(() => {
        this.tgProgressDelay = undefined;
        void tgSendReturnId(this.env, chatId, hint).then((mid) => {
          // 如果异步发完时本轮已经结束（timer 已被清掉），立刻删掉避免留孤儿占位
          if (mid && this.tgTypingTimer) {
            this.tgProgressMsg = { chatId, messageId: mid };
          } else if (mid) {
            void tgDeleteMessage(this.env, chatId, mid);
          }
        });
      }, 5500);
    }
  }

  /** 结束进度保活并取出待原地替换的占位消息（若有）。 */
  private stopTgProgress(): { chatId: string; messageId: number } | null {
    if (this.tgTypingTimer) { clearInterval(this.tgTypingTimer); this.tgTypingTimer = undefined; }
    if (this.tgProgressDelay) { clearTimeout(this.tgProgressDelay); this.tgProgressDelay = undefined; }
    const msg = this.tgProgressMsg;
    this.tgProgressMsg = undefined;
    return msg ? { chatId: msg.chatId, messageId: msg.messageId } : null;
  }

  /** 跑后一键体感按钮回调（0 token 直接写 data/wellness.csv，并记入对话历史）。 */
  @callable()
  async logQuickWellness(date: string, rpe: number, feel: string): Promise<string> {
    const sql = this.sqlFn();
    const cleanFeel = String(feel || "").trim().slice(0, 16);
    const out = await toolLogWellness(this.env, {
      date,
      rpe,
      sleep_feel: cleanFeel,
      note: `跑后一键体感：${cleanFeel}`,
    }, sql);
    await this.rememberSpoken(out);
    return `${out} ✅`;
  }

  /** 把一次写操作预览存到 DO SQLite，返回短 actionId（供 TG 按钮或 confirm_action 零误差执行）。 */
  private queuePendingAction(kind: string, label: string, payload: Record<string, unknown>): string {
    const id = `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    try {
      this.sql`CREATE TABLE IF NOT EXISTS pending_actions (id TEXT PRIMARY KEY, kind TEXT, label TEXT, payload TEXT, created_at INTEGER)`;
      this.sql`DELETE FROM pending_actions WHERE created_at < ${Date.now() - 24 * 3600_000}`;
      this.sql`INSERT OR REPLACE INTO pending_actions(id, kind, label, payload, created_at) VALUES (${id}, ${kind}, ${label.slice(0, 60)}, ${JSON.stringify(payload)}, ${Date.now()})`;
      this.turnPendingButtons.push({ id, label: label.slice(0, 14) });
    } catch (e) {
      console.error("[pending-action-save-fail]", e instanceof Error ? e.message : String(e));
    }
    return id;
  }

  /** 执行或取消一个待确认写操作（TG 按钮直调 0 token，也供 confirm_action 工具调用）。 */
  @callable()
  async handlePendingAction(actionId: string, approve = true): Promise<string> {
    const id = String(actionId || "").trim();
    if (!id) return "失败：缺少待确认操作 ID。";
    this.sql`CREATE TABLE IF NOT EXISTS pending_actions (id TEXT PRIMARY KEY, kind TEXT, label TEXT, payload TEXT, created_at INTEGER)`;
    const rows = this.sql`SELECT id, kind, label, payload FROM pending_actions WHERE id = ${id}` as
      { id: string; kind: string; label: string; payload: string }[];
    if (!rows.length) return "这条待确认操作已过期或已处理过。";
    const row = rows[0];
    this.sql`DELETE FROM pending_actions WHERE id = ${id}`;
    if (!approve) {
      const msg = `已取消：${row.label}。`;
      await this.rememberSpoken(msg);
      return msg;
    }
    let p: Record<string, unknown> = {};
    try { p = JSON.parse(row.payload || "{}") as Record<string, unknown>; } catch { p = {}; }
    const sql = this.sqlFn();
    let result = "";
    try {
      if (row.kind === "update_workout") {
        const all = await loadWorkouts(this.env, sql);
        result = await toolUpdateWorkout(this.env, all, "think-agent", {
          id: String(p.id || ""),
          fields: (p.fields || {}) as Record<string, unknown>,
          confirmed: true,
        }, sql);
      } else if (row.kind === "delete_workout") {
        const all = await loadWorkouts(this.env, sql);
        result = await toolDeleteWorkout(this.env, all, "think-agent", {
          id: String(p.id || ""),
          confirmed: true,
        }, sql);
      } else if (row.kind === "append_workout") {
        const all = await loadWorkouts(this.env, sql);
        result = await toolAppendWorkout(this.env, all, {
          ...(p as Record<string, unknown>),
          confirmed: true,
        } as never, sql);
      } else if (row.kind === "plan_save") {
        const norm = normalizePlan(
          { name: p.name as string, goal: p.goal as string | undefined, created: bjToday(), sessions: p.sessions as never },
          bjToday(),
        );
        result = typeof norm === "string"
          ? norm
          : await writePlan(this.env, String(p.slug || ""), norm, "think-agent", sql);
      } else if (row.kind === "confirm_review") {
        result = await toolConfirmReview(this.env, String(p.path || ""), true, "think-agent", sql);
      } else if (row.kind === "retry_review") {
        result = await retryReview(this.env, String(p.path || ""), true, `agent:${this.name}`);
      } else if (row.kind === "update_soul") {
        if (!profileShared(this.env)) {
          result = "失败：未配置仓库写权限（GH_PAT 或 PROFILE_SHARED=false），无法写回 profile/soul.md。";
        } else {
          const v = validateSoulContent(String(p.content || ""));
          if (!v.ok) {
            result = v.error;
          } else {
            await repoProfileProvider(this.env, SOUL_PATH, sql, SOUL_SEED).set(v.text);
            this.setBotMeta("prompt_rules_hash", "");
            result = "已更新教练人格（profile/soul.md），下一轮对话立即生效。";
          }
        }
      } else {
        result = `失败：未知的待确认类型 ${row.kind}。`;
      }
    } catch (e) {
      result = `执行失败：${(e as Error).message}`;
    }
    await this.rememberSpoken(result);
    return result;
  }

  /** 取当前生效的模型配置（TTL 内直接用缓存，避免每轮都读 GitHub）。 */
  private async currentCfg(force = false): Promise<ModelCfg> {
    if (!force && this.cfgCache && Date.now() - this.cfgCache.at < 30_000) return this.cfgCache.cfg;
    try {
      const sql = this.sqlFn();
      const loaded = await loadCfg(this.env, sql, force);
      this.cfgCache = { cfg: loaded.cfg, at: Date.now() };
      return loaded.cfg;
    } catch (e) {
      console.error("[cfg-load-fail]", e instanceof Error ? e.message : String(e));
      return this.cfgCache?.cfg || defaultCfg(this.env);
    }
  }

  /** this.sql 的包装（必须以方法形式调用，摘出来会丢 ctx）。 */
  private sqlFn(): SqlTag {
    const self = this;
    return ((s: TemplateStringsArray, ...a: unknown[]) =>
      (self.sql(s, ...(a as (string | number | boolean | null)[])) as unknown as Array<Record<string, unknown>>)) as SqlTag;
  }

  async onStart(): Promise<void> {
    const isPushChannel = this.name.startsWith("tg-") || this.name.startsWith("fs-");
    if (!isPushChannel) {
      // 清理历史遗留在临时 pwa-* 会话上的后台周期任务，阻止空转耗尽 DO SQLite 每日写入配额。
      try {
        for (const s of await this.listSchedules()) {
          if (s.callback === "visionRetry" || s.callback === "proactiveCheck") {
            await this.cancelSchedule(s.id).catch(() => null);
          }
        }
      } catch { /* 忽略 */ }
      return;
    }
    // 卸载旧版 24×7 每 15 分钟空转的 visionRetry 周期定时器（改为收图失败按需单次调度 + proactiveCheck 兜底）。
    try {
      for (const s of await this.listSchedules()) {
        if (s.callback === "visionRetry" && (s as { type?: string }).type === "interval") {
          await this.cancelSchedule(s.id).catch(() => null);
        }
      }
    } catch { /* 忽略 */ }
    await this.currentCfg(false).catch(() => null);
    await this.restoreReminders().catch(() => null);
    // 幂等注册 Telegram 快捷命令菜单（按版本键只执行一次，v3 新增 /soul）
    if (this.name.startsWith("tg-") && this.env.TG_BOT_TOKEN) {
      try {
        this.sql`CREATE TABLE IF NOT EXISTS bot_meta (k TEXT PRIMARY KEY, v TEXT)`;
        const seen = this.sql`SELECT v FROM bot_meta WHERE k = 'tg_commands_v3'` as { v?: string }[];
        if (!seen.length) {
          const ok = await tgSetCommands(this.env).catch(() => false);
          if (ok) this.sql`INSERT OR REPLACE INTO bot_meta(k, v) VALUES ('tg_commands_v3', '1')`;
        }
      } catch { /* 菜单注册失败不影响主流程 */ }
    }
    await this.ensurePromptFresh().catch(() => null);
  }

  /**
   * 按需扫一遍 review（由收图失败单次调度或 6 小时主动自查顺带触发，不再 24×7 每 15 分钟空转）：
   * - "提交失败"的（新链路：图交给模型读）→ 重新提交一次多模态消息给模型；
   * - 老式"识图接口失败"的 → 走代码识图兜底。
   */
  async visionRetry(): Promise<void> {
    if (!(this.name.startsWith("tg-") || this.name.startsWith("fs-"))) return;
    const env = this.env;
    if (isPaused(env)) return;
    const results = await autoRetryReviews(env, 1).catch(() => []);
    let hasPending = false;
    for (const r of results) {
      const chat = String(r.chat || "");
      if (!r.ok) {
        hasPending = true;
        // 待重新提交的：把图取回来，当消息部件再丢给模型
        if (!/待重新提交/.test(r.text)) continue;
        const meta = await ghGetFile(env, r.path).catch(() => null);
        let imgPath = "";
        try {
          imgPath = String((JSON.parse(meta?.text || "{}") as { image?: string }).image || "");
        } catch { /* 忽略 */ }
        if (!imgPath) continue;
        const dataUrl = await imageDataUrl(env, imgPath).catch(() => null);
        if (!dataUrl) continue;
        const ok = await this.submitMessages([{
          id: crypto.randomUUID(),
          role: "user",
          parts: [
            { type: "text", text: `[补录] 这张运动截图之前没识别成功（已存档为 ${imgPath}），请读取并入库；已有同日同距离记录就别重复写。` },
            { type: "file", mediaType: "image/jpeg", filename: "retry.jpg", url: dataUrl },
          ],
        }] as never, { idempotencyKey: `retry-${r.path}` }).then(() => true).catch(() => false);
        if (ok) {
          // 提交成功 ≠ 入库成功：turn 是异步的，失败会走 onChatError。
          // 先记下来，等 onChatResponse 确认成功再删，避免网关抖动时静默丢图。
          this.pendingReviewDeletes.push(r.path);
          hasPending = false;
        }
        continue;
      }
      if (chat.startsWith("tg:")) {
        await tgSend(env, chat.slice(3), `补上了 ✅ ${r.text}`);
      }
      this.sql`CREATE TABLE IF NOT EXISTS vision_retry_log (path TEXT PRIMARY KEY, at INTEGER, ok INTEGER)`;
      this.sql`INSERT OR REPLACE INTO vision_retry_log(path, at, ok) VALUES (${r.path}, ${Date.now()}, 1)`;
    }
    if (hasPending) {
      const streak = Number(this.getBotMeta("vision_retry_streak") || "0") + 1;
      this.setBotMeta("vision_retry_streak", String(streak));
      if (streak < 4) {
        await this.schedule(900, "visionRetry", { v: 1 }, { idempotent: true }).catch(() => null);
      }
    } else if (this.getBotMeta("vision_retry_streak")) {
      this.setBotMeta("vision_retry_streak", "0");
    }
  }

  /** 收图失败写入 review 后按需挂一次后台补录定时器（默认 3 分钟后重试，避免平时空转）。 */
  @callable()
  async scheduleVisionRetry(delaySec = 180): Promise<void> {
    if (isPaused(this.env) || !(this.name.startsWith("tg-") || this.name.startsWith("fs-"))) return;
    this.setBotMeta("vision_retry_streak", "0");
    await this.schedule(Math.max(30, delaySec), "visionRetry", { v: 1 }, { idempotent: true }).catch(() => null);
  }

  /** 构建模型实例（配置参数化，/model 切换后立即生效）。 */
  private buildModel(cfg: ModelCfg, reasoningEffort?: ReasoningEffort) {
    // 免 Key 的 OpenAI-compatible 网关：用哑 key 占位，自定义 fetch 会剥掉 Authorization。
    //
    // 这一层同时负责「别让 agent 死在一个网关上」：
    //   1. 429/5xx/网络抖动 → 退避重试（最多 2 次）；
    //   2. 网关流式坏了（见 gateway.ts）→ 非流式 + 合成 SSE；
    //   3. 配了备用网关时全挂可切换；全挂 → 抛出去由 onChatError 明确告知用户。
    const env = this.env;
    const fallbackArmed = () => !!(env.VISION_ENDPOINT_ALT && env.VISION_MODEL_ALT);
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    // 强制流式：这个网关对非流式请求几乎必回 429/530（实测过很多次）。
    // 之前 /model streaming off 会把它写进 config/model.json，结果就是
    // 「/health 一切正常，聊天却一直说模型不可用」——因为健康检查本身是流式探活。
    const nativeStreaming = true;
    if (!cfg.streaming) {
      console.warn("[model-streaming] 配置里是 off，已忽略并强制流式（非流式会被网关限流）");
    }

    // 仅限本 turn 内的多步工具调用间续传 reasoning_content（下一轮重新 buildModel 自动清空）。
    const turnReasoning = new Map<string, string>();

    const raw: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      // 网关只认"有没有 Authorization"（值是假 key 也行）。不带就按匿名小额度算，容易被限流。
      headers.set("authorization", `Bearer ${env.VISION_API_KEY || "1"}`);
      const bodyText = typeof init?.body === "string" ? init.body : null;

      // 请求体预处理：注入网关原生的 reasoning_effort（支持 off/low/high/max，绕开 AI SDK 枚举限制）
      let sendBody = bodyText;
      let synthSse = false;
      let wantUsage = false;
      if (bodyText) {
        try {
          const b = JSON.parse(bodyText) as Record<string, unknown>;
          if (reasoningEffort) b.reasoning_effort = reasoningEffort;
          if (b.stream === true) {
            wantUsage = !!b.stream_options;
            if (!nativeStreaming) {
              synthSse = true;
              b.stream = false;
              delete b.stream_options;
            }
          }
          sendBody = JSON.stringify(b);
        } catch { /* 非 JSON 体就原样发 */ }
      }

      const send = async (targetUrl: string, body: string | null, extra?: Record<string, string>) => {
        const h = new Headers(headers);
        if (extra) for (const [k, v] of Object.entries(extra)) h.set(k, v);
        let reqModel = "";
        let reqEffort = "";
        let replayed = 0;
        try {
          const b = body ? JSON.parse(body) : null;
          // 工具 view_repo_image 的结果里带 @@IMG@@<url>：把它变成真正的图片部件，
          // 否则模型只看到一段链接文本（会说"看不到"）。见 imageparts.ts。
          const inj = injectImageParts(body);
          if (inj.injected) body = inj.body;
          reqModel = (() => {
            try { return String((JSON.parse(String(body)) as { model?: string }).model || ""); }
            catch { return String(b?.model || ""); }
          })();
          // 同轮工具调用间续传上一步思考链（Interleaved Thinking），仅对 deepseek 生效
          const rInj = injectTurnReasoning(body, turnReasoning, reqModel);
          if (rInj.injected) {
            body = rInj.body;
            replayed = rInj.injected;
          }
          reqEffort = String(b?.reasoning_effort || "");
          console.log("[model-req]", targetUrl.replace(/^https:\/\/[^/]+/, ""),
            JSON.stringify({
              keys: b ? Object.keys(b).join(",") : "-",
              tools: (b?.tools || []).length,
              msgs: (b?.messages || []).length,
              model: reqModel,
              kb: body ? Math.round(body.length / 1024) : 0,
              imgs: (b?.messages || []).reduce((n: number, m: { content?: unknown }) =>
                n + (Array.isArray(m.content)
                  ? m.content.filter((p: { type?: string }) => p?.type === "image_url").length : 0), 0),
              effort: reqEffort, replayed, stream: b?.stream, synth: synthSse,
            }));
        } catch { /* 记录失败无所谓 */ }
        const startedAt = Date.now();
        // 拆分「建连/首响头超时(60s)」与「流式活跃超时(90s无任何分片 / 240s总上限)」：
        // 晚高峰 DeepSeek 长思考期间只要每秒仍在推 reasoning_content 就不掐断，真正卡死的死连接 60s 内快速失败重试。
        const ac = new AbortController();
        const onCallerAbort = () => ac.abort(init?.signal?.reason || new Error("请求已取消"));
        if (init?.signal) {
          if (init.signal.aborted) onCallerAbort();
          else init.signal.addEventListener("abort", onCallerAbort, { once: true });
        }
        let connectTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
          connectTimer = undefined;
          ac.abort(new Error("网关建连超时（60s）"));
        }, 60_000);
        const clearConnect = () => {
          if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined; }
        };
        let resp: Response;
        try {
          resp = await fetch(targetUrl, { ...init, headers: h, body: body ?? init?.body, signal: ac.signal });
          if (resp.status === 400 && replayed > 0) {
            const errSnippet = await resp.clone().text().catch(() => "");
            console.warn("[reasoning-replay-400]", errSnippet.slice(0, 200));
            replayed = 0;
            const clean = stripTurnReasoning(body);
            resp = await fetch(targetUrl, { ...init, headers: h, body: clean ?? init?.body, signal: ac.signal });
          }
        } finally {
          clearConnect();
        }
        if (resp.status >= 400) {
          if (init?.signal) init.signal.removeEventListener("abort", onCallerAbort);
          const errSnippet = await resp.clone().text().catch(() => "");
          console.log("[model-res]", resp.status, targetUrl.replace(/^https:\/\/[^/]+/, ""),
            `effort=${reqEffort}`, errSnippet.slice(0, 240));
          return resp;
        }
        // 零延迟透传 SSE：同步记录本步 reasoning_content + toolCallIds 供下一步续传，并挂 90s 空闲 / 240s 总上限看门狗。
        const ct = resp.headers.get("content-type") || "";
        if (resp.ok && resp.body && /event-stream/i.test(ct)) {
          let totalTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
            totalTimer = undefined;
            ac.abort(new Error("网关流式总耗时超限（240s）"));
          }, 240_000);
          const cleanupStream = () => {
            if (totalTimer !== undefined) { clearTimeout(totalTimer); totalTimer = undefined; }
            if (init?.signal) init.signal.removeEventListener("abort", onCallerAbort);
          };
          ac.signal.addEventListener("abort", cleanupStream, { once: true });
          const tapped = tapSseStream(resp.body, startedAt, (cap) => {
            cleanupStream();
            if (cap.think && cap.toolCallIds.length) {
              for (const id of cap.toolCallIds) turnReasoning.set(id, cap.think);
            }
            const u = cap.usage as {
              prompt_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
              completion_tokens_details?: { reasoning_tokens?: number };
            } | null;
            console.log("[think-trace]", JSON.stringify({
              model: reqModel,
              effort: reqEffort || "-",
              replayed,
              ms: Date.now() - startedAt,
              firstContentMs: cap.firstContentMs,
              tools: cap.toolNames.join(",") || "-",
              inTok: u?.prompt_tokens ?? 0,
              cachedTok: u?.prompt_tokens_details?.cached_tokens ?? 0,
              rTok: u?.completion_tokens_details?.reasoning_tokens ?? 0,
              thinkChars: cap.think.length,
              contentChars: cap.content.length,
            }));
          }, {
            idleTimeoutMs: 90_000,
            onIdleTimeout: () => ac.abort(new Error("网关流式空闲超时（90s无分片）")),
          });
          return new Response(tapped, {
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers,
          });
        }
        if (init?.signal) init.signal.removeEventListener("abort", onCallerAbort);
        return resp;
      };

      // 请求节流：免费网关额度极小，一个 turn 里有多次工具步 = 多次模型请求，
      // 连续轰会直接 429/530。这里按 DO 记账，保证两次请求至少隔 2.5 秒。
      const CALL_GAP_MS = 2500;
      const gateModelCall = async (): Promise<void> => {
        try {
          this.sql`CREATE TABLE IF NOT EXISTS model_gate (slot TEXT PRIMARY KEY, at INTEGER)`;
          const rows = this.sql`SELECT at FROM model_gate WHERE slot = 'last'` as { at: number }[];
          const last = rows[0]?.at || 0;
          const wait = last + CALL_GAP_MS - Date.now();
          if (wait > 0) await sleep(Math.min(wait, 20_000));
          this.sql`INSERT OR REPLACE INTO model_gate(slot, at) VALUES ('last', ${Date.now()})`;
        } catch { /* 记账失败不挡请求 */ }
      };

      /** 非流式结果 → 合成 SSE。返回 null 表示响应体不可用（交给上层按失败处理）。 */
      const synthesize = async (r: Response): Promise<Response | null> => {
        const got = await sseFromResponse(r, wantUsage);
        if (got.res) return got.res;
        lastErr = new Error(`网关返回异常：${got.error}`);
        return null;
      };

      let lastErr: unknown = null;
      // 免费网关会限流（"Free usage limit reached"），而且额度窗口是按账号/节点算的，
      // 换个免费模型往往就能过。所以这里按「主模型 → 备用模型列表」轮着试。
      const fallbackModels = String(env.MODEL_FALLBACKS || "mimo-v2.6-flash-free")
        .split(",").map((x) => x.trim()).filter(Boolean)
        .filter((m) => m !== cfg.model);
      // 图片轮必须用视觉模型：在轮换层决定，send() 不再偷偷改模型，
      // 否则 429 换模型/400 重试/备用网关三条兜底都会被同一个模型覆盖掉。
      const hasImg = countImageParts(sendBody) > 0 || hasRecentImageMarker(sendBody);
      const primary = hasImg ? (env.IMAGE_MODEL || "mimo-v2.6-flash-free") : cfg.model;
      const models = [...new Set([primary, ...fallbackModels])];
      let freeLimit = false;
      let retryAfterSec = 0;
      const errText = () => String((lastErr as Error)?.message || "");
      const tunnelLike = () => /53[0-9]|1033|tunnel|522|524|timeout|aborted/i.test(errText());
      const backoff = (attempt: number) => sleep((tunnelLike() ? 3000 : 800) * (attempt + 1));
      const withModel = (body: string | null, model: string): string | null => {
        if (!body) return body;
        try {
          const b = JSON.parse(body) as Record<string, unknown>;
          b.model = model;
          if (!/deepseek/i.test(model) && b.reasoning_effort === "off") delete b.reasoning_effort;
          return JSON.stringify(b);
        } catch { return body; }
      };

      outer: for (let mi = 0; mi < models.length; mi++) {
        const model = models[mi];
        const bodyForModel = withModel(sendBody, model);
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await gateModelCall();
            const r = await send(url, bodyForModel);
            if (r.status === 429) {
              const txt = await r.text().catch(() => "");
              const ra = Number(r.headers.get("retry-after") || 0);
              if (ra > 0) retryAfterSec = Math.max(retryAfterSec, ra);
              if (/FreeUsageLimit|free usage limit/i.test(txt)) freeLimit = true;
              lastErr = new Error(freeLimit
                ? "网关 429（免费额度用尽）"
                : "网关 429（限流）");
              console.warn(`[model-429] ${model}（retry-after=${ra}s）`);
              // 先给主模型一次重试：429 常常是瞬时的，立刻掉到备用模型会明显变笨。
              if (attempt === 0) { await sleep(2500); continue; }
              if (mi < models.length - 1) { await sleep(1200); continue outer; }
              break outer;
            }
            if (r.status === 400 && hasImagePart(bodyForModel) && attempt === 0) {
              lastErr = new Error("网关 400（图片通道，重试）");
              console.warn(`[model-400-img] ${model} 重试一次`);
              await sleep(2000);
              continue;
            }
            if (r.status >= 500) {
              lastErr = new Error(`网关 ${r.status}`);
              if (attempt === 0) { await backoff(attempt); continue; }
              if (mi < models.length - 1) { await sleep(1200); continue outer; }
              break outer;
            }
            if (synthSse) {
              const made = await synthesize(r);
              if (made) return made;
              if (attempt === 0) { await backoff(attempt); continue; }
              if (mi < models.length - 1) { await sleep(1200); continue outer; }
              break outer;
            }
            return r;
          } catch (e) {
            const name = (e as Error)?.name || "";
            const msg = (e as Error)?.message || "";
            lastErr = (name === "TimeoutError" || name === "AbortError") && !/超时/.test(msg)
              ? new Error("网关超时（建连或流式中断）")
              : e;
            if (attempt === 0) { await backoff(attempt); continue; }
            if (mi < models.length - 1) { await sleep(1200); continue outer; }
            break outer;
          }
        }
      }

      // 主网关彻底不可用：有备用就换过去（改写 model 字段）。
      // 注意：必须用 sendBody（已把 stream 关掉的那个），并且同样走合成 SSE，
      // 否则备用网关也会踩同一个"流式断流"的坑。
      if (fallbackArmed() && sendBody) {
        if (hasImg) {
          // 备用网关（zen）没有保证可用的视觉模型，别把 mimo 的名字硬塞过去。
          lastErr = new Error("图片轮备用网关不可用（未配置视觉模型）");
        } else {
          try {
            const altUrl = `${String(env.VISION_ENDPOINT_ALT).replace(/\/chat\/completions\/?$/, "")}/chat/completions`;
            const parsed = JSON.parse(sendBody) as Record<string, unknown>;
            parsed.model = env.VISION_MODEL_ALT;
            const h: Record<string, string> = {};
            if (env.ALT_API_KEY) h.authorization = `Bearer ${env.ALT_API_KEY}`;
            console.error("[model-fallback]", String(lastErr).slice(0, 120));
            const r = await send(altUrl, JSON.stringify(parsed), h);
            if (!r.ok) {
              lastErr = new Error(`备用网关 ${r.status}`);
            } else if (!synthSse) {
              return r;
            } else {
              const made = await synthesize(r);
              if (made) return made;
            }
          } catch (e) {
            lastErr = e;
          }
        }
      }
      if (freeLimit) {
        const when = retryAfterSec > 0
          ? new Date(Date.now() + retryAfterSec * 1000).toLocaleString("zh-CN",
              { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit" })
          : "";
        throw new Error(`模型服务不可用（免费额度用尽${when ? `，约 ${when} 恢复` : ""}）`);
      }
      throw new Error(`模型服务不可用（${String((lastErr as Error)?.message || lastErr).slice(0, 120)}）`);
    }) as typeof fetch;

    const provider = createOpenAI({
      baseURL: `${cfg.endpoint.replace(/\/chat\/completions\/?$/, "")}`,
      apiKey: "sportdb-no-key",
      fetch: raw,
    });
    // 必须用 .chat()：provider(model) 默认走 Responses API（/v1/responses），
    // 而本网关的 Responses 事件流缺字段（没有 sequence_number），SDK 校验会直接失败
    // （报 invalid_union / response.created）。我们的网关是 chat.completions 形状的。
    return provider.chat(cfg.model);
  }

  getModel() {
    // Think 每轮取一次；用配置缓存（30 秒 TTL），/model 改完下一轮即生效。
    return this.buildModel(this.cfgCache?.cfg || defaultCfg(this.env));
  }

  getSystemPrompt(): string {
    return COACH_SYS;
  }

  async beforeTurn(ctx?: { system?: string; messages?: ModelMessage[]; tools?: Record<string, unknown> }) {
    this.turnPendingButtons = [];
    const fresh = await this.ensurePromptFresh().catch(() => ({ refreshed: false as const }));
    // 异步刷新模型配置：别的通道用 /model 改过，这里最多 30 秒后跟上。
    const cfg = await this.currentCfg();
    // 按最新一条用户消息动态决定思考档位（off/low/high/max）。
    let reasoningEffort: ReasoningEffort = "low";
    try {
      const msgs = (await this.getMessages()) as {
        role?: string; parts?: { type?: string; text?: string }[];
      }[];
      const lastUser = [...msgs].reverse().find((m) => m.role === "user");
      const parts = lastUser?.parts || [];
      const text = parts.filter((p) => p?.type === "text").map((p) => String(p.text || "")).join(" ").trim();
      const hasImage = parts.some((p) => p?.type === "file");
      reasoningEffort = pickReasoningEffort(text, hasImage);
    } catch { /* 读历史失败默认 low */ }
    // 仅记录精简统计（去掉临时大段 think 输出），保持线上日志干净。
    const activeTools = ctx?.tools
      ? Object.keys(ctx.tools).filter((k) => !WORKSPACE_TOOL_NAMES.has(k))
      : undefined;
    let nextSystem: string | undefined;
    if (fresh.refreshed && fresh.freshBase) {
      const capMarker = "\n\nYou are running inside a Think agent.";
      const idx = typeof ctx?.system === "string" ? ctx.system.indexOf(capMarker) : -1;
      nextSystem = idx >= 0 ? `${fresh.freshBase.trimEnd()}${ctx!.system!.slice(idx)}` : fresh.freshBase;
    }
    const nextMessages = Array.isArray(ctx?.messages)
      ? (appendTurnTimeHint(ctx.messages, Date.now(), { stripReminder: Boolean(fresh.refreshed && fresh.freshBase) }) as ModelMessage[])
      : undefined;
    this.startTgProgress(reasoningEffort);
    return {
      model: this.buildModel(cfg, reasoningEffort),
      ...(activeTools ? { activeTools } : {}),
      ...(nextSystem ? { system: nextSystem } : {}),
      ...(nextMessages ? { messages: nextMessages } : {}),
    };
  }

  /**
   * /model 命令的后端：查看 / 切换模型与网关，全部在 TG 里完成。
   * 切换前**必须体检通过**——今天就是因为没验，切到坏模型把 bot 切死过一次。
   */
  @callable()
  async modelCommand(raw: string): Promise<string> {
    const cmd = parseModelCommand(raw);
    const sql = this.sqlFn();
    const probeImg = `https://raw.githubusercontent.com/${this.env.REPO}/main/images/2026/10/15-tg68.jpg`;

    if (cmd.action === "help") {
      return "用法：\n"
        + "/model — 看当前模型与网关\n"
        + "/model list — 列网关上的免费模型\n"
        + "/model test — 三项体检（对话/工具/读图）\n"
        + "/model <模型名> — 切模型（会先体检）\n"
        + "/model url <地址> — 切网关（可只写域名）\n"
        + "/model streaming on|off — 原生流式开关\n"
        + "/model reset — 恢复 wrangler.toml 默认值";
    }

    if (cmd.action === "list") {
      const cur = await this.currentCfg();
      const r = await listGatewayModels(cur, this.env.VISION_API_KEY);
      if (!r.ok) return `列模型失败：${r.error}`;
      return `网关上的免费模型（共 ${r.models.length} 个）：\n` + r.models.map((m) => `· ${m}`).join("\n")
        + `\n\n换成某个：/model <模型名>`;
    }

    if (cmd.action === "test") {
      const cur = await this.currentCfg(true);
      const r = await probeCfg(cur, probeImg, this.env.VISION_API_KEY, this.env.IMAGE_MODEL);
      return `体检（${cur.model}）：\n` + r.lines.join("\n") + (r.ok ? "\n\n结论：可用。" : "\n\n结论：有问题，别切过去。");
    }

    if (cmd.action === "reset") {
      const cfg = await resetCfg(this.env, sql);
      this.cfgCache = { cfg, at: Date.now() };
      return `已恢复默认：${cfg.model}\n网关：${cfg.endpoint}`;
    }

    if (cmd.action === "show") {
      const loaded = await loadCfg(this.env, sql, true);
      this.cfgCache = { cfg: loaded.cfg, at: Date.now() };
      return formatCfg(loaded);
    }

    if (cmd.action === "streaming") {
      if (!cmd.on) {
        // 真的关掉就会变成非流式，这个网关对非流式几乎必回 429/530，
        // 表现就是「健康检查正常、聊天一直说模型不可用」。所以直接拒绝。
        return "不关：这个网关对非流式请求几乎必回 429/530（会表现成「模型一直不可用」）。\n"
          + "流式现在是强制开启的，配置里即使写了 off 也会被忽略。";
      }
      const loaded = await saveCfg(this.env, sql, { streaming: true }, "tg:/model");
      this.cfgCache = { cfg: loaded.cfg, at: Date.now() };
      return "流式已开启（原生流式）。这个网关必须走流式，配置会一直保持 on。";
    }

    // 切换：先构成目标配置，体检过了再落盘
    if (cmd.action === "set-url") {
      const ep = normalizeEndpoint(cmd.endpoint);
      if (!ep) return "失败：网关地址不合法。例：/model url https://panel.popq.cc.cd/v1";
      const cur = await this.currentCfg(true);
      const probe = await probeCfg({ ...cur, endpoint: ep }, probeImg, this.env.VISION_API_KEY, this.env.IMAGE_MODEL);
      if (!probe.ok) {
        return `没换：新网关没通过体检，换了会不可用。\n${probe.lines.join("\n")}`;
      }
      const loaded = await saveCfg(this.env, sql, { endpoint: ep }, "tg:/model url");
      this.cfgCache = { cfg: loaded.cfg, at: Date.now() };
      return `网关已切换 ✅\n${formatCfg(loaded)}\n\n${probe.lines.join("\n")}`;
    }

    const model = cmd.model.trim();
    if (!validModelId(model)) return `失败：模型名不合法（${model}）。`;
    const cur = await this.currentCfg(true);
    const probe = await probeCfg({ ...cur, model }, probeImg, this.env.VISION_API_KEY, this.env.IMAGE_MODEL);
    if (!probe.ok) {
      return `没换：模型「${model}」没通过体检，换了它会答不上来。\n${probe.lines.join("\n")}\n\n`
        + `可用清单：/model list`;
    }
    const loaded = await saveCfg(this.env, sql, { model }, "tg:/model");
    this.cfgCache = { cfg: loaded.cfg, at: Date.now() };
    return `模型已切换到 ${model} ✅\n${formatCfg(loaded)}\n\n${probe.lines.join("\n")}`;
  }

  @callable()
  async resetConversation(): Promise<string> {
    // 只清聊天记录：user_profile / coaching_notes 长期记忆保留，
    // 下一轮自动用最新 prompt 重建，不用换窗口。
    // 排队中的提交一并取消，避免旧问题在新会话里继续跑。
    await this.clearMessages();
    try {
      const subs = await this.listSubmissions();
      for (const s of subs) {
        if (s.status === "pending" || s.status === "running") {
          await this.cancelSubmission(s.submissionId, "reset").catch(() => null);
        }
      }
    } catch { /* 老版本无提交表也无妨 */ }
    return "ok";
  }

  configureSession(session: ThinkSession) {
    // 上下文满了走压缩，不直接报错；阈值跟配置窗口走（80%），不再写死 320k。
    const window = this.cfgCache?.cfg.contextWindow || 400_000;
    session.onCompaction(createCompactFunction({
      summarize: (prompt) => summarizeText(this.env, prompt, this.cfgCache?.cfg),
    }));
    session.onCompactionError((e) => {
      console.error("[compaction-fail]", e instanceof Error ? e.message : String(e));
      // 压缩失败兜底：保留最近 40 条，别让会话永久卡在「上下文太长」。
      void (async () => {
        try {
          const msgs = (await this.getMessages()) as { role?: string }[];
          if (msgs.length <= 40) return;
          const keep = msgs.slice(-40);
          await this.clearMessages();
          await this.addMessages(keep as never[]);
          console.warn("[compaction-fallback] 保留最近 40 条消息");
        } catch (e2) {
          console.error("[compaction-fallback-fail]", e2 instanceof Error ? e2.message : String(e2));
        }
      })();
    });
    session.compactAfter(Math.floor(window * 0.8));
    return session;
  }

  /** 最近几轮对话的纯文本（给主动提醒当上下文用）。 */
  private async recentDialogue(limit = 10): Promise<string> {
    try {
      const msgs = (await this.getMessages()) as { role?: string; parts?: { type?: string; text?: string }[] }[];
      const lines: string[] = [];
      for (const m of msgs.slice(-limit)) {
        const text = (m.parts || [])
          .filter((p) => p?.type === "text")
          .map((p) => String(p.text || ""))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        if (!text) continue;
        const who = m.role === "assistant" ? "你（教练）" : m.role === "user" ? "他" : "系统";
        lines.push(`${who}：${text.slice(0, 300)}`);
      }
      const joined = lines.join("\n");
      return joined.length > 1600 ? joined.slice(-1600) : joined;
    } catch {
      return "";
    }
  }

  /** 主动说出的话要留在会话里，否则下一轮模型不知道自己刚才说过什么。 */
  private async rememberSpoken(text: string): Promise<void> {
    const body = String(text || "").trim();
    if (!body) return;
    try {
      await this.addMessages([{
        id: crypto.randomUUID(),
        role: "assistant",
        parts: [{ type: "text", text: body }],
      } as never]);
    } catch (e) {
      console.error("[remember-spoken-fail]", e instanceof Error ? e.message : String(e));
    }
  }

  /** 提醒到点：由调度器调用，把话推到当前通道。 */
  async fireReminder(payload: { id?: string; text?: string; once?: boolean }): Promise<void> {
    const text = String(payload?.text || "").trim() || "该训练了。";
    const rid = String(payload?.id || "").trim();
    // 先判时段/暂停，再决定要不要花一次模型调用：以前是先调模型再丢掉 nudge，白烧额度。
    const hour = bjHour();
    const quiet = hour >= 22 || hour < 7;
    let nudge = "";
    if (!quiet && !isPaused(this.env)) {
      try {
        const self = this;
        const sql: SqlTag = (q, ...a) =>
          (self.sql(q as TemplateStringsArray, ...(a as (string | number | boolean | null)[])) as unknown as Array<Record<string, unknown>>);
        const all = await loadWorkouts(this.env, sql);
        const cfg = await this.currentCfg().catch(() => undefined);
        const history = await this.recentDialogue();
        const soul = await this.loadSoul().catch(() => "");
        nudge = await composeCoachNote(this.env, cfg, `到点提醒：${text}`, buildSnapshot(all), "", history, soul)
          .catch(() => "");
      } catch { /* 没数据就只发提醒 */ }
    }
    const body = nudge ? `⏰ 提醒：${text}\n\n${nudge}` : `⏰ 提醒：${text}`;
    try {
      const tv = this.sql`SELECT channel, chat_id FROM reply_target WHERE slot = 'current'` as
        { channel?: string; chat_id?: string }[];
      const channel = tv[0]?.channel || "";
      const chatId = tv[0]?.chat_id || "";
      if (channel === "tg" && chatId) await tgSend(this.env, chatId, body);
      else if (channel === "feishu" && chatId) await feishuSend(this.env, chatId, body);
      // 网页版没有主动推送：写进 latest，用户下次打开/轮询时能看到
      this.sql`CREATE TABLE IF NOT EXISTS pwa_reply (slot TEXT PRIMARY KEY, text TEXT, at INTEGER)`;
      this.sql`INSERT OR REPLACE INTO pwa_reply(slot, text, at) VALUES ('latest', ${body}, ${Date.now()})`;
      this.sql`CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, when_spec TEXT, text TEXT, kind TEXT, at INTEGER)`;
      if (payload?.once) {
        if (rid) {
          this.sql`DELETE FROM reminders WHERE id = ${rid} AND kind = 'once'`;
        } else {
          this.sql`DELETE FROM reminders WHERE text = ${text} AND kind = 'once'`;
        }
        await this.persistReminders();
      }
      this.sql`CREATE TABLE IF NOT EXISTS reminder_log(id TEXT PRIMARY KEY, text TEXT, at INTEGER)`;
      this.sql`INSERT OR REPLACE INTO reminder_log(id, text, at) VALUES (${`${text}-${Date.now()}`}, ${body}, ${Date.now()})`;
      await this.rememberSpoken(body);
      console.log(`[reminder-fired channel=${channel}] ${text}`);
    } catch (e) {
      console.error("[fireReminder-fail]", e instanceof Error ? e.message : String(e));
    }
  }

  /** 设置提醒（工具用）：支持 ISO 时间、+30m/+2h/+1d 相对量、5 段 cron。 */
  @callable()
  async addReminder(when: string, text: string): Promise<string> {
    const spec = String(when || "").trim();
    const body = String(text || "").trim();
    if (!body) return "失败：提醒内容不能为空。";
    this.sql`CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, when_spec TEXT, text TEXT, kind TEXT, at INTEGER)`;
    let target: Date | string;
    let kind = "once";
    const rel = spec.match(/^\+(\d+)([mhd])$/i);
    if (rel) {
      const mul = rel[2].toLowerCase() === "m" ? 60_000 : rel[2].toLowerCase() === "h" ? 3_600_000 : 86_400_000;
      target = new Date(Date.now() + Number(rel[1]) * mul);
    } else if (/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(spec)) {
      // 5 段 cron：**按北京时间理解**，转成调度器用的 UTC。
      // 之前直接把 "0 7 * * *" 当 UTC 传下去，实际会在北京 15:00 才响。
      const parts = spec.split(/\s+/);
      const isDaily = /^\d+$/.test(parts[1]) && parts[2] === "*"
        && (parts[3] === "*" || parts[3] === "?") && (parts[4] === "*" || parts[4] === "?");
      if (!isDaily) {
        // 带星期/日期的 cron 直接平移小时会改到错误的那天（0 7 * * 1 会变成周二），
        // 宁可不支持，也不要在错误的时间打扰人。
        return `失败：只支持「每天固定时间」的 cron（分 时 * * *，如 0 7 * * *）。`
          + `带星期/日期的表达式我换算不了时区（会错到别的日子），改用具体日期的一次性提醒吧。`;
      }
      const h = Number(parts[1]);
      if (!(h >= 0 && h <= 23) || !/^\d+$/.test(parts[0])) {
        return `失败：cron 的小时/分钟不合法（${spec}），用「0 7 * * *」这种。`;
      }
      parts[1] = String((h - 8 + 24) % 24);
      target = parts.join(" ");
      kind = "cron";
    } else {
      let iso = spec.replace(" ", "T");
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(iso)) iso += "+08:00"; // 无时区按北京时间
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) {
        return `失败：时间格式认不出（${spec}）。用「2026-10-17 07:00」或「+2h」或 cron「0 7 * * *」。`;
      }
      if (d.getTime() < Date.now() - 60_000) {
        return `失败：${spec} 是过去的时间，重新确认一下（今天日期先用 current_time 查）。`;
      }
      target = d;
    }
    const rid = `rem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const s = await this.schedule(target, "fireReminder", { id: rid, text: body, once: kind === "once" },
      { idempotent: kind !== "once" });
    const id = rid || String(s?.id || "");
    const whenText = typeof target === "string" ? target : bjIso(target);
    this.sql`INSERT OR REPLACE INTO reminders(id, when_spec, text, kind, at) VALUES (${id}, ${whenText}, ${body}, ${kind}, ${Date.now()})`;
    // 落仓备份：换账号/DO 重建后能自动恢复（内容无隐私代价）
    await this.persistReminders();
    const whenShow = kind === "cron" ? `按周期 ${spec}（北京时间）` : whenText;
    return `已设定提醒（id=${id}）：${whenShow} 推送「${body}」。`;
  }

  /** 把提醒列表合并写进 state/reminders.json（只动自己这个会话的条目，别人的保留）。 */
  private async persistReminders(): Promise<void> {
    try {
      this.sql`CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, when_spec TEXT, text TEXT, kind TEXT, at INTEGER)`;
      const rows = this.sql`SELECT id, when_spec, text, kind FROM reminders ORDER BY at DESC LIMIT 100` as
        { id: string; when_spec: string; text: string; kind: string }[];
      const mine: ReminderState[] = rows.map((r) => ({
        id: r.id,
        when: r.when_spec,
        kind: r.kind === "cron" ? "cron" : "once",
        text: r.text,
      }));
      const file = await readStateJson<{ reminders?: ReminderState[] }>(this.env, REMINDERS_PATH);
      const all = Array.isArray(file?.reminders) ? file!.reminders! : [];
      const merged = mergeReminders(all, mine, this.name);
      await writeStateJson(this.env, REMINDERS_PATH, { updated_at: Date.now(), reminders: merged },
        `bot: 提醒备份（${merged.length} 条）`);
    } catch (e) {
      console.error("[persist-reminders-fail]", e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * 启动时从仓里恢复提醒（换 Cloudflare 账号 / DO 重建后，定时任务不该凭空消失）。
   * 由 onStart() 调用。
   */
  private async restoreReminders(): Promise<void> {
    if (this.getBotMeta("reminders_restored_v1") === "1") return;
    try {
      const file = await readStateJson<{ reminders?: ReminderState[] }>(this.env, REMINDERS_PATH);
      if (!file) {
        // 没配状态备份或文件尚不存在，标记已检查避免每次冷唤醒重复打 GitHub
        this.setBotMeta("reminders_restored_v1", "1");
        return;
      }
      const items = Array.isArray(file?.reminders) ? file!.reminders! : [];
      if (!items.length) {
        this.setBotMeta("reminders_restored_v1", "1");
        return;
      }
      // 只恢复属于本会话的（this.name）：别的通道的提醒由它们自己恢复
      const { arm, drop, keep } = rearmPlan(items, Date.now(), this.name);
      this.sql`CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, when_spec TEXT, text TEXT, kind TEXT, at INTEGER)`;
      const existing = this.sql`SELECT id FROM reminders` as { id: string }[];
      const known = new Set(existing.map((r) => r.id));
      const pending = new Set<string>();
      try {
        for (const s of await this.listSchedules()) {
          const p = (s as { payload?: { id?: string } }).payload;
          const sid = String((s as { id?: string }).id || "");
          if (sid) pending.add(sid);
          if (p?.id) pending.add(String(p.id));
        }
      } catch { /* 拿不到就算了，下面幂等 */ }

      let changed = false;
      for (const it of arm) {
        if (pending.has(it.id)) continue;
        const when = it.kind === "cron" ? it.when : new Date(it.when);
        if (it.kind === "once" && Number.isNaN((when as Date).getTime())) continue;
        const s = await this.schedule(when, "fireReminder", { id: it.id, text: it.text, once: it.kind === "once" },
          { idempotent: it.kind !== "once" });
        const sid = String((s as { id?: string })?.id || it.id);
        this.sql`INSERT OR REPLACE INTO reminders(id, when_spec, text, kind, at) VALUES (${it.id}, ${it.when}, ${it.text}, ${it.kind}, ${Date.now()})`;
        void sid;
        known.add(it.id);
        changed = true;
      }
      for (const it of drop) {
        this.sql`DELETE FROM reminders WHERE id = ${it.id}`;
        changed = true;
      }
      void keep;
      if (changed) await this.persistReminders();
      this.setBotMeta("reminders_restored_v1", "1");
      console.log(`[reminder-restore] 恢复 ${arm.length} 条，清理 ${drop.length} 条`);
    } catch (e) {
      console.error("[reminder-restore-fail]", e instanceof Error ? e.message : String(e));
    }
  }

  /** 列出/取消提醒。 */
  @callable()
  async listReminders(): Promise<string> {
    this.sql`CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, when_spec TEXT, text TEXT, kind TEXT, at INTEGER)`;
    const rows = this.sql`SELECT id, when_spec, text, kind FROM reminders ORDER BY at DESC LIMIT 20` as
      { id: string; when_spec: string; text: string; kind: string }[];
    if (!rows.length) return "当前没有提醒。";
    const bjOf = (spec: string): string => {
      // 存的是 UTC cron；展示时换回北京时间，免得模型/用户以为设错了
      const p = spec.trim().split(/\s+/);
      if (p.length === 5 && /^\d+$/.test(p[1]) && (p[2] === "*" || p[2] === "?")) {
        const h = (Number(p[1]) + 8) % 24;
        return `${spec}（= 每天 ${String(h).padStart(2, "0")}:${String(Number(p[0]) || 0).padStart(2, "0")} 北京时间）`;
      }
      return spec;
    };
    return rows.map((r) => `${r.id}｜${r.kind === "cron" ? `周期 ${bjOf(r.when_spec)}` : `一次性 ${r.when_spec}`}｜${r.text}`).join("\n");
  }

  @callable()
  async cancelReminder(id: string): Promise<string> {
    const rid = String(id || "").trim();
    if (!rid) return "失败：要给 id（先 list_reminders 查）。";
    this.sql`CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, when_spec TEXT, text TEXT, kind TEXT, at INTEGER)`;
    this.sql`DELETE FROM reminders WHERE id = ${rid}`;
    // 调度器里的 id 可能和本地 id 不同（恢复时重挂过），从 payload 里找一遍
    try {
      for (const s of await this.listSchedules()) {
        const p = (s as { payload?: { id?: string } }).payload;
        const sid = String((s as { id?: string }).id || "");
        if (sid === rid || (p?.id && String(p.id) === rid)) {
          await this.cancelSchedule(sid).catch(() => null);
        }
      }
    } catch {
      await this.cancelSchedule(rid).catch(() => null);
    }
    await this.persistReminders();
    return `已取消提醒 ${rid}。`;
  }

  /** 记住这条会话的回复去处：异步 turn 完成后由 onChatResponse 推回去。 */
  @callable()
  async setReplyTarget(channel: string, chatId: string): Promise<void> {
    this.sql`CREATE TABLE IF NOT EXISTS reply_target (slot TEXT PRIMARY KEY, channel TEXT, chat_id TEXT, at INTEGER)`;
    this.sql`INSERT OR REPLACE INTO reply_target(slot, channel, chat_id, at) VALUES ('current', ${channel}, ${chatId}, ${Date.now()})`;
    this.armProactive();
  }

  /** 挂上主动自查（幂等：只在长期推送通道 tg-/fs- 挂载，禁止在 pwa-* 临时会话上挂定时器）。 */
  private armProactive(): void {
    if (!(this.name.startsWith("tg-") || this.name.startsWith("fs-"))) return;
    try {
      void this.scheduleEvery(6 * 3600, "proactiveCheck", { v: 1 })
        .catch((e) => console.error("[proactive-arm-fail]", String(e).slice(0, 120)));
    } catch (e) {
      console.error("[proactive-arm-fail]", String(e).slice(0, 120));
    }
  }

  /** 把主动/后台消息推到当前记录的回复通道，并写入 pwa_reply 供网页端查看。返回是否真实送达主通道。 */
  private async pushChannelMessage(body: string, opts?: TgSendOptions): Promise<boolean> {
    const { channel, chatId } = this.currentReplyTarget();
    let ok = true;
    if (channel === "tg" && chatId) ok = await tgSend(this.env, chatId, body, opts).catch(() => false);
    else if (channel === "feishu" && chatId) await feishuSend(this.env, chatId, body);
    this.sql`CREATE TABLE IF NOT EXISTS pwa_reply (slot TEXT PRIMARY KEY, text TEXT, at INTEGER)`;
    this.sql`INSERT OR REPLACE INTO pwa_reply(slot, text, at) VALUES ('latest', ${body}, ${Date.now()})`;
    return ok;
  }

  /** 通用 bot_meta 读写，用于去重标记（最近复盘运动、周复盘、赛前提醒）。 */
  private setBotMeta(key: string, val: string): void {
    if (!key || !val) return;
    try {
      this.sql`CREATE TABLE IF NOT EXISTS bot_meta (k TEXT PRIMARY KEY, v TEXT)`;
      this.sql`INSERT OR REPLACE INTO bot_meta(k, v) VALUES (${key}, ${val})`;
    } catch { /* 忽略 */ }
  }

  private getBotMeta(key: string): string {
    try {
      this.sql`CREATE TABLE IF NOT EXISTS bot_meta (k TEXT PRIMARY KEY, v TEXT)`;
      const rows = this.sql`SELECT v FROM bot_meta WHERE k = ${key}` as { v?: string }[];
      return rows[0]?.v || "";
    } catch {
      return "";
    }
  }

  /** 记录最近已自动复盘过的运动 id，避免定时同步与手动刷新重复推送。 */
  private setLastReviewedWorkoutId(id: string): void {
    this.setBotMeta("last_reviewed_workout_id", id);
  }

  private getLastReviewedWorkoutId(): string {
    return this.getBotMeta("last_reviewed_workout_id");
  }

  /** 读取当前教练人格（profile/soul.md，复用 5min 缓存 + 24h SQLite 写入节流）。 */
  private async loadSoul(): Promise<string> {
    if (!profileShared(this.env)) return SOUL_SEED;
    const text = await repoProfileProvider(this.env, SOUL_PATH, this.sqlFn(), SOUL_SEED).get().catch(() => SOUL_SEED);
    return String(text || SOUL_SEED).trim() || SOUL_SEED;
  }

  /**
   * 跨天、soul.md 或 RULES_BLOCK 变更后刷新 Think 冻结的系统提示词，确保新部署、改人格和跨午夜会话无需 /reset 即可生效。
   */
  private async ensurePromptFresh(): Promise<{ refreshed: boolean; freshBase?: string }> {
    try {
      const today = bjToday();
      const soulText = await this.loadSoul().catch(() => SOUL_SEED);
      const rulesSig = rulesFingerprint(`${soulText}\n---\n${RULES_BLOCK}`);
      if (
        this.getBotMeta("prompt_frozen_date") === today
        && this.getBotMeta("prompt_rules_hash") === rulesSig
      ) {
        return { refreshed: false };
      }
      const freshBase = await this.context.refreshSystemPrompt();
      if (freshBase.includes(`今天：${today}`)) {
        this.setBotMeta("prompt_frozen_date", today);
        this.setBotMeta("prompt_rules_hash", rulesSig);
      }
      return { refreshed: true, freshBase };
    } catch (e) {
      console.error("[prompt-refresh-fail]", e instanceof Error ? e.message : String(e));
      return { refreshed: false };
    }
  }

  /**
   * 主动教练：每 6 小时自查一次数据，只在真正高价值风险/计划漏练时才开口，
   * 12 小时内最多打扰一次，22:00-08:00 绝不打扰。
   */
  async proactiveCheck(): Promise<string> {
    try {
      if (!(this.name.startsWith("tg-") || this.name.startsWith("fs-"))) {
        for (const s of await this.listSchedules().catch(() => [])) {
          if (s.callback === "proactiveCheck" || s.callback === "visionRetry") {
            await this.cancelSchedule(s.id).catch(() => null);
          }
        }
        return "non-push";
      }
      if (isPaused(this.env)) return "paused";
      await this.visionRetry().catch(() => null);
      const tv = this.sql`SELECT channel, chat_id FROM reply_target WHERE slot = 'current'` as
        { channel?: string; chat_id?: string }[];
      const channel = tv[0]?.channel || "";
      const chatId = tv[0]?.chat_id || "";
      // 网页版没有主动推送通道：只在 TG/飞书开口
      if (!chatId || (channel !== "tg" && channel !== "feishu")) return "no-channel";

      // 静默时段：北京时间 22:00-08:00 绝不主动打扰（这就是之前"凌晨 2 点提醒"的来源）
      const hour = bjHour();
      if (hour < 8 || hour >= 22) {
        console.log(`[proactive-skip quiet-hour=${hour}]`);
        return `quiet-hour(${hour})`;
      }
      // 注意：sql 必须是箭头闭包、以方法形式调 this.sql（bind/摘出来都会丢 ctx）
      const sql = this.sqlFn();
      const today = bjToday();
      const all = await loadWorkouts(this.env, sql);
      await syncActivePlanWithWorkouts(this.env, all, today, sql).catch(() => null);

      let prof = "";
      try {
        prof = String(await repoProfileProvider(this.env, PROFILE_PATH, sql, PROFILE_SEED).get() || "");
      } catch { /* 没画像就算了 */ }
      let coaching = "";
      try {
        coaching = String(await repoProfileProvider(this.env, NOTES_PATH, sql, NOTES_SEED).get() || "");
      } catch { /* 没备注就算了 */ }

      // 赛前 1 天自动提醒（独立去重，不被早间跑后短评的 12h 冷却误伤）
      const goals = extractRaceGoals(prof, today);
      const eveGoal = pickRaceEveGoal(goals, Date.now(), this.getBotMeta("last_race_eve"));
      if (eveGoal) {
        try {
          const [cfg, daily, wellnessRows, activePlan] = await Promise.all([
            this.currentCfg().catch(() => undefined),
            loadDailySummary(this.env, sql).catch(() => null),
            loadWellness(this.env, sql, 3).catch(() => []),
            activePlanSnapshot(this.env, sql, today, all).catch(() => ""),
          ]);
          const history = await this.recentDialogue(6);
          const extraBits = [
            prof ? `跑者画像：\n${prof}` : "",
            coaching ? `短期教练备忘：\n${coaching}` : "",
          ].filter(Boolean).join("\n\n");
          const soul = await this.loadSoul().catch(() => "");
          const eveMsg = await composeCoachNote(
            this.env,
            cfg,
            `明天（${eveGoal.date}）就是目标赛事：${eveGoal.label}。请用 3-4 句微信口吻发一条赛前晚间提醒：交代热身、起跑压速/分段策略和伤病保护底线。`,
            buildSnapshot(all, Date.now(), daily || undefined, {
              activePlan,
              wellness: formatWellnessLines(wellnessRows),
            }),
            extraBits,
            history,
            soul,
          ).catch(() => "");
          if (eveMsg && !shouldStaySilent(eveMsg)) {
            const body = `🏁 ${eveMsg}`;
            if (await this.pushChannelMessage(body)) {
              await this.rememberSpoken(body);
              this.setBotMeta("last_race_eve", `race-eve-${eveGoal.date}`);
              this.sql`INSERT OR REPLACE INTO proactive_log(id, text, at) VALUES (${`race-eve-${eveGoal.date}-${Date.now()}`}, ${body}, ${Date.now()})`;
              console.log(`[proactive-race-eve-sent] ${eveGoal.date}`);
              return `sent-race-eve: ${eveGoal.date}`;
            }
          }
        } catch (e) {
          console.error("[proactive-race-eve-fail]", e instanceof Error ? e.message : String(e));
        }
      }

      // 周日傍晚真人周复盘（15:00~22:00，每周一次，独立去重不被 12h 冷却拦截）
      const thisMon = bjMonday();
      if (shouldSendWeeklyRecap(Date.now(), this.getBotMeta("last_weekly_recap"))) {
        try {
          const [cfg, daily, wellnessRows, activePlan] = await Promise.all([
            this.currentCfg().catch(() => undefined),
            loadDailySummary(this.env, sql).catch(() => null),
            loadWellness(this.env, sql, 3).catch(() => []),
            activePlanSnapshot(this.env, sql, today, all).catch(() => ""),
          ]);
          const history = await this.recentDialogue(6);
          const extraBits = [
            prof ? `跑者画像：\n${prof}` : "",
            coaching ? `短期教练备忘：\n${coaching}` : "",
          ].filter(Boolean).join("\n\n");
          const soul = await this.loadSoul().catch(() => "");
          const recap = await composeCoachNote(
            this.env,
            cfg,
            "现在是周日晚间，请给跑者发一条 3-4 句微信口吻的本周训练周复盘：对比本周与上周跑量/强度占比，点出做得好的一点与下周最该调整的一点。",
            buildSnapshot(all, Date.now(), daily || undefined, {
              activePlan,
              wellness: formatWellnessLines(wellnessRows),
            }),
            extraBits,
            history,
            soul,
          ).catch(() => "");
          if (recap && !shouldStaySilent(recap)) {
            const body = `📊 ${recap}`;
            if (await this.pushChannelMessage(body)) {
              await this.rememberSpoken(body);
              this.setBotMeta("last_weekly_recap", thisMon);
              this.sql`INSERT OR REPLACE INTO proactive_log(id, text, at) VALUES (${`weekly-recap-${thisMon}-${Date.now()}`}, ${body}, ${Date.now()})`;
              console.log(`[proactive-weekly-recap-sent] ${thisMon}`);
              return `sent-weekly-recap: ${thisMon}`;
            }
          }
        } catch (e) {
          console.error("[proactive-weekly-recap-fail]", e instanceof Error ? e.message : String(e));
        }
      }

      this.sql`CREATE TABLE IF NOT EXISTS proactive_log(id TEXT PRIMARY KEY, text TEXT, at INTEGER)`;
      const last = this.sql`SELECT at FROM proactive_log ORDER BY at DESC LIMIT 1` as { at: number }[];
      // 12 小时内最多打扰一次，减少低价值噪音
      if (last.length && Date.now() - last[0].at < 12 * 3600_000) return "recent";

      // 检查 GitHub Actions 定时同步进来的全新跑步记录（昨天或今天、且未推送过）：
      // 首次运行只静默记下当前最新 id，绝不对旧训练补推骚扰。
      const runs = all.filter((r) => RUN_TYPES.includes(r.type || "") && r.id && r.date)
        .sort((a, b) => String(a.date).localeCompare(String(b.date)) || Number(a.start_utc || 0) - Number(b.start_utc || 0));
      const latestRun = runs[runs.length - 1];
      const prevSeenId = this.getLastReviewedWorkoutId();
      if (latestRun?.id && !prevSeenId) {
        this.setLastReviewedWorkoutId(latestRun.id);
      } else if (latestRun?.id && latestRun.id !== prevSeenId) {
        const yesterday = new Date(Date.now() - 864e5 + 8 * 36e5).toISOString().slice(0, 10);
        this.setLastReviewedWorkoutId(latestRun.id);
        if ((latestRun.date || "") >= yesterday) {
          try {
            const [cfg, daily, wellnessRows, activePlan, sRows] = await Promise.all([
              this.currentCfg().catch(() => undefined),
              loadDailySummary(this.env, sql).catch(() => null),
              loadWellness(this.env, sql, 3).catch(() => []),
              activePlanSnapshot(this.env, sql, today, all).catch(() => ""),
              loadWorkoutSeriesRows(this.env, sql, latestRun).catch(() => []),
            ]);
            const diag = analyzeRunDecoupling(latestRun, sRows);
            const splits = formatKmSplitsBlock(latestRun, sRows);
            const extraBits = [
              prof ? `跑者画像：\n${String(prof)}` : "",
              diag ? `本场诊断：${diag}` : "",
              splits ? `每公里分段：\n${splits}` : "",
            ].filter(Boolean).join("\n\n");
            const history = await this.recentDialogue(6);
            const soul = await this.loadSoul().catch(() => "");
            const review = await composeCoachNote(
              this.env,
              cfg,
              `刚自动同步到一场新跑步：${formatSyncDiff([latestRun])}\n用 2~3 句自然教练口吻给出跑后短复盘（结合真实配速分段/Pa:HR 解耦或心率，绝不复述整张表）。`,
              buildSnapshot(all, Date.now(), daily || undefined, {
                activePlan,
                wellness: formatWellnessLines(wellnessRows),
              }),
              extraBits,
              history,
              soul,
            ).catch(() => "");
            if (review && !shouldStaySilent(review)) {
              const body = `🏃 ${review}\n\n顺手点一下这场体感，我记到档案里：`;
              await this.pushChannelMessage(body, { replyMarkup: buildWellnessMarkup(latestRun.date) });
              await this.rememberSpoken(body);
              this.sql`INSERT OR REPLACE INTO proactive_log(id, text, at) VALUES (${`postrun-${latestRun.id}`}, ${body}, ${Date.now()})`;
              console.log(`[proactive-postrun-sent] ${latestRun.id}`);
              return `sent-postrun: ${latestRun.id}`;
            }
          } catch (e) {
            console.error("[proactive-postrun-fail]", e instanceof Error ? e.message : String(e));
          }
        }
      }

      const recoveryMode = isRecoveryProfile(prof);
      let signals = analyzeSignals(all, Date.now(), { recoveryMode });

      // 计划漏练也算信号：与 syncActivePlanWithWorkouts 同口径取当前活跃计划，先核销再判漏练
      try {
        const picked = await pickActivePlan(this.env, today);
        if (picked) signals = signals.concat(planSignals(picked.plan, today, all));
      } catch { /* 没计划就算了 */ }

      // 只针对高价值信号开口（高负荷/跑量暴涨/计划漏练），普通低权重波动不再骚扰
      signals = signals.filter((s) => s.weight >= 75).sort((a, b) => b.weight - a.weight);
      if (!signals.length) return "no-signal";

      // 传完整画像与短期备注，不再 400 字截断
      const top = signals[0];
      const snapshot = buildSnapshot(all);
      const extraBits: string[] = [];
      if (prof) extraBits.push(`跑者画像：\n${prof}`);
      if (coaching) extraBits.push(`短期教练备忘：\n${coaching}`);
      try {
        const listing = await listPlans(this.env);
        if (listing && !/没有任何|没有计划/.test(listing)) {
          extraBits.push(`他的计划：${listing.replace(/\s+/g, " ").slice(0, 400)}`);
        }
      } catch { /* 没计划就算了 */ }
      if (signals.length > 1) {
        extraBits.push(`其他候选信号（不一定都要说）：\n${signals.slice(1, 3).map((x) => `- ${x.text}`).join("\n")}`);
      }
      const cfg = await this.currentCfg().catch(() => undefined);
      const history = await this.recentDialogue();
      const soul = await this.loadSoul().catch(() => "");
      const composed = await composeCoachNote(this.env, cfg, top.text, snapshot, extraBits.join("\n\n"), history, soul)
        .catch(() => "");
      // 模型判断"现在不值得说"就真的不说
      if (shouldStaySilent(composed)) {
        console.log(`[proactive-quiet model] ${top.key}`);
        return "model-silent";
      }
      const body = composed
        ? `📣 ${composed}`
        : `📣 教练提醒\n${top.text}`;
      await this.pushChannelMessage(body);
      await this.rememberSpoken(body);
      this.sql`INSERT OR REPLACE INTO proactive_log(id, text, at) VALUES (${`${top.key}-${Date.now()}`}, ${body}, ${Date.now()})`;
      console.log(`[proactive-sent weight=${top.weight}] ${top.key}`);
      return `sent: ${body}`;
    } catch (e) {
      console.error("[proactive-fail]", e instanceof Error ? e.message : String(e));
      return `error: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  /**
   * 后台追踪 GitHub Actions mi-sync 同步结果（由 refresh_data 工具调度）：
   * 每 45 秒查一次，最多追 8 次（约 6 分钟），成功后清缓存、算新增并主动推送。
   */
  async pollMiSync(payload: { triggeredAt?: number; beforeIds?: string[]; sinceDate?: string; attempt?: number }): Promise<void> {
    const triggeredAt = Number(payload?.triggeredAt || Date.now());
    const beforeIds = Array.isArray(payload?.beforeIds) ? payload.beforeIds : [];
    const sinceDate = payload?.sinceDate
      || new Date(Date.now() - 7 * 864e5 + 8 * 36e5).toISOString().slice(0, 10);
    const attempt = Math.max(1, Number(payload?.attempt || 1));
    try {
      const status = await fetchLatestMiSyncRun(this.env, triggeredAt);
      if (status.state === "pending" || status.state === "running" || status.state === "unknown") {
        if (attempt < 8) {
          await this.schedule(45, "pollMiSync", { triggeredAt, beforeIds, sinceDate, attempt: attempt + 1 });
          return;
        }
        const timeoutMsg = "⏱️ 小米云端同步超过 6 分钟还没看到完成状态，请稍后看下 GitHub Actions 或再问我。";
        await this.pushChannelMessage(timeoutMsg);
        await this.rememberSpoken(timeoutMsg);
        return;
      }
      if (status.state === "failure") {
        const failMsg = `⚠️ 小米云端同步失败了（${status.conclusion || "error"}）`
          + (status.htmlUrl ? `：${status.htmlUrl}` : "，请检查 mi-sync workflow 日志。");
        await this.pushChannelMessage(failMsg);
        await this.rememberSpoken(failMsg);
        return;
      }

      const sql = this.sqlFn();
      invalidateAllDataCache(sql);
      const after = await loadWorkouts(this.env, sql);
      await syncActivePlanWithWorkouts(this.env, after, bjToday(), sql).catch(() => null);
      const added = diffNewWorkouts(beforeIds, after, sinceDate);
      let body = formatSyncSummary(added);

      if (added.length > 0 && !isPaused(this.env)) {
        const hour = bjHour();
        if (hour >= 7 && hour < 22) {
          try {
            const cfg = await this.currentCfg().catch(() => undefined);
            const [prof, daily, wellnessRows, activePlan] = await Promise.all([
              repoProfileProvider(this.env, PROFILE_PATH, sql, PROFILE_SEED).get().catch(() => ""),
              loadDailySummary(this.env, sql).catch(() => null),
              loadWellness(this.env, sql, 3).catch(() => []),
              activePlanSnapshot(this.env, sql, bjToday()).catch(() => ""),
            ]);
            const diagLines: string[] = [];
            for (const w of added.slice(-2)) {
              const sRows = await loadWorkoutSeriesRows(this.env, sql, w).catch(() => []);
              const diag = analyzeRunDecoupling(w, sRows);
              const splits = formatKmSplitsBlock(w, sRows);
              if (diag) diagLines.push(`${w.date} ${w.type}：${diag}${splits ? `\n每公里分段：\n${splits}` : ""}`);
            }
            const history = await this.recentDialogue(6);
            const extraBits = [
              prof ? `跑者画像：\n${String(prof)}` : "",
              diagLines.length ? `单场解耦与区间诊断：\n${diagLines.join("\n")}` : "",
            ].filter(Boolean).join("\n\n");
            const soul = await this.loadSoul().catch(() => "");
            const review = await composeCoachNote(
              this.env,
              cfg,
              `刚同步到 ${added.length} 条新训练明细：\n${formatSyncDiff(added)}\n请结合每段数据用 2~3 句自然教练口吻复盘，不要逐条复述上面的原始明细。`,
              buildSnapshot(after, Date.now(), daily || undefined, {
                activePlan,
                wellness: formatWellnessLines(wellnessRows),
              }),
              extraBits,
              history,
              soul,
            ).catch(() => "");
            if (review && !shouldStaySilent(review)) {
              body += `\n\n${review}`;
            }
          } catch { /* 短评失败不影响同步回执 */ }
        }
      }

      const latestAddedRun = [...added].reverse().find((w) => RUN_TYPES.includes(w.type || ""));
      if (latestAddedRun?.id) this.setLastReviewedWorkoutId(latestAddedRun.id);
      const wellMarkup = latestAddedRun?.date ? buildWellnessMarkup(latestAddedRun.date) : undefined;
      if (wellMarkup) body += "\n\n顺手点一下这场体感，我记到档案里：";
      await this.pushChannelMessage(body, wellMarkup ? { replyMarkup: wellMarkup } : undefined);
      await this.rememberSpoken(body);
    } catch (e) {
      console.error("[pollMiSync-fail]", e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * 把历史里的图片（base64 data URL）换成文字占位。
   *
   * 收图时图片作为消息部件发给模型，这条消息会一直留在会话历史里，
   * 之后每轮都把整张图重新发一遍——又慢又容易被网关拒。
   * 尤其是失败的那一轮：onChatResponse 不会触发，图片就永久卡在历史里，
   * 导致后面「一直说模型不可用」。所以成功和失败两条路径都要清。
   */
  private async stripImageParts(ok = false): Promise<void> {
    try {
      const msgs = (await this.getMessages()) as { id?: string; parts?: { type?: string }[] }[];
      let changed = 0;
      for (const m of msgs) {
        const parts = m.parts;
        if (!Array.isArray(parts)) continue;
        const hasMarker = JSON.stringify(parts).includes("@@IMG@@");
        if (!parts.some((p) => p?.type === "file") && !hasMarker) continue;
        const note = ok
          ? "[用户发来一张运动截图：原图已存档，识别与入库已完成]"
          : "[用户发来一张运动截图：原图已存档，但这轮未确认入库；需要时让用户重发或查 review]";
        const next = scrubMarker(parts.map((p) => (p?.type === "file"
          ? { type: "text", text: note }
          : p)));
        await this.addMessages([{ ...m, parts: next } as never], { mode: "upsert" } as never);
        changed++;
      }
      if (changed) console.log(`[strip-images] 清理 ${changed} 条历史图片`);
    } catch (e) {
      console.error("[strip-images-fail]", e instanceof Error ? e.message : String(e));
    }
  }

  /** 诊断：某个会话的消息量、图片数、最近错误；tail>0 时附最近 N 条正文（排障用）。 */
  @callable()
  async diagnose(tail = 0): Promise<Record<string, unknown>> {
    const msgs = (await this.getMessages().catch(() => [])) as {
      role?: string; parts?: { type?: string; text?: string }[];
    }[];
    let chars = 0;
    let files = 0;
    for (const m of msgs) {
      for (const p of m.parts || []) {
        if (p?.type === "text") chars += String(p.text || "").length;
        if (p?.type === "file") files++;
      }
    }
    let errors: { msg: string; at: number }[] = [];
    try {
      this.sql`CREATE TABLE IF NOT EXISTS error_log(id TEXT PRIMARY KEY, msg TEXT, at INTEGER)`;
      errors = this.sql`SELECT msg, at FROM error_log ORDER BY at DESC LIMIT 5` as { msg: string; at: number }[];
    } catch { /* 没有就算了 */ }
    let channel = "";
    try {
      const tv = this.sql`SELECT channel FROM reply_target WHERE slot = 'current'` as
        { channel?: string }[];
      channel = tv[0]?.channel || "";
    } catch { /* 新会话还没这张表 */ }
    const n = Math.max(0, Math.min(40, Number(tail) || 0));
    const tailMsgs = n
      ? msgs.slice(-n).map((m) => ({
        role: String(m.role || ""),
        text: (m.parts || [])
          .filter((p) => p?.type === "text")
          .map((p) => String(p.text || ""))
          .join("")
          .slice(0, 1200),
        parts: (m.parts || []).map((p) => String(p?.type || "")),
        partTexts: (m.parts || [])
          .filter((p) => p?.type === "text")
          .map((p) => String(p.text || "").slice(0, 400)),
      }))
      : undefined;
    return {
      messages: msgs.length,
      textChars: chars,
      imageParts: files,
      estTokens: Math.round(chars / 3),
      markers: (JSON.stringify(msgs).match(/@@IMG@@/g) || []).length,
      channel,
      paused: isPaused(this.env),
      errors: errors.map((e) => ({ at: e.at, msg: String(e.msg).slice(0, 200) })),
      ...(tailMsgs ? { tail: tailMsgs } : {}),
    };
  }

  /** 运维：立刻清掉历史里的图片（会话被大图卡住时用）。 */
  @callable()
  async stripImagesAdmin(): Promise<{ before: number; after: number }> {
    const count = async (): Promise<number> => {
      const msgs = (await this.getMessages()) as { parts?: { type?: string }[] }[];
      return msgs.reduce((n, m) => n + (m.parts || []).filter((p) => p?.type === "file").length, 0);
    };
    const before = await count();
    await this.stripImageParts();
    return { before, after: await count() };
  }

  /** 网页版轮询用：取 since 之后的最新回复。 */
  @callable()
  async latestReply(since: number): Promise<string> {
    this.sql`CREATE TABLE IF NOT EXISTS pwa_reply (slot TEXT PRIMARY KEY, text TEXT, at INTEGER)`;
    const rows = this.sql`SELECT text, at FROM pwa_reply WHERE slot = 'latest'` as { text: string; at: number }[];
    if (!rows.length || rows[0].at <= (Number(since) || 0)) return "";
    return rows[0].text || "";
  }

  /**
   * turn 失败时的兜底：onChatResponse 只在成功路径触发，报错走这里。
   * 不实现它 = 网关抽风时用户永远等不到任何消息（只有日志），这是最伤体验的失败模式。
   */
  async onChatError(error: unknown, ctx?: { classification?: string }): Promise<unknown> {
    const prog = this.stopTgProgress();
    const raw = error instanceof Error ? error.message : String(error);
    console.error("[chat-error]", ctx?.classification || "", raw.slice(0, 300));
    // 关键：失败的 turn 不会走 onChatResponse，图片就会永久留在历史里，
    // 之后每一轮都把几百 KB 的 base64 重新发一遍 → 一直失败。
    await this.stripImageParts().catch(() => null);
    this.bumpMetrics({ errors: 1 });
    try {
      const { channel, chatId } = this.currentReplyTarget();
      const cls = String(ctx?.classification || "");
      const hint = /the request is invalid/.test(raw)
        ? "网关的图片通道这会儿不通（免费额度或上游限制），图已存档不会丢——"
          + "过几分钟再看，或者直接把图发到对话里。"
        : /免费额度用尽/.test(raw)
        ? "免费模型额度用完了（网关的 FreeUsageLimit），" +
          (/恢复/.test(raw) ? raw.replace(/^.*?（/, "").replace(/）$/, "") + "。" : "") +
          "这期间问数据可以，但生成不了回答；数据没受影响。"
        : cls === "rate_limit"
        ? "模型服务在限流，等一两分钟再问一次就好。"
        : /超时|Timeout|Stall|stall/i.test(raw)
        ? "模型这次思考超时了（高峰期免费网关偏慢），直接再发一次就好；你的数据没受影响。"
        : /模型服务不可用|网关/.test(raw)
          ? "模型服务这会儿不可用（重试过也没成），过几分钟再试；你的数据没受影响。"
          : "这次没答上来。可以再发一次，或把问题拆小一点。";
      const body = `⚠️ ${hint}\n（技术原因：${raw.slice(0, 160)}）`;
      if (channel === "tg" && chatId) {
        const edited = prog && prog.chatId === chatId
          ? await tgEditMessage(this.env, chatId, prog.messageId, body).catch(() => false)
          : false;
        if (!edited) {
          if (prog) await tgDeleteMessage(this.env, prog.chatId, prog.messageId);
          await tgSend(this.env, chatId, body);
        }
      } else if (channel === "feishu" && chatId) await feishuSend(this.env, chatId, body);
      this.sql`CREATE TABLE IF NOT EXISTS pwa_reply (slot TEXT PRIMARY KEY, text TEXT, at INTEGER)`;
      this.sql`INSERT OR REPLACE INTO pwa_reply(slot, text, at) VALUES ('latest', ${body}, ${Date.now()})`;
      this.sql`CREATE TABLE IF NOT EXISTS error_log(id TEXT PRIMARY KEY, msg TEXT, at INTEGER)`;
      this.sql`INSERT OR REPLACE INTO error_log(id, msg, at) VALUES (${`${Date.now()}-${Math.random().toString(36).slice(2, 8)}`}, ${body}, ${Date.now()})`;
    } catch (e) {
      console.error("[onChatError-fail]", e instanceof Error ? e.message : String(e));
    }
    return error;
  }

  /** 每一步结束时刷新 TG「正在输入」，记 token/工具用量，并在拿到工具数据后温和更新一次进度文案。 */
  async onStepFinish(step?: unknown): Promise<void> {
    let hadTools = false;
    try {
      const u = extractUsage(step);
      hadTools = u.toolCalls > 0;
      this.bumpMetrics({ inTok: u.inTok, outTok: u.outTok, toolCalls: u.toolCalls });
    } catch { /* 记账失败不影响对话 */ }
    try {
      const { channel, chatId } = this.currentReplyTarget();
      if (channel === "tg" && chatId) {
        await tgTyping(this.env, chatId);
        if (hadTools && this.tgProgressMsg && !this.tgProgressMsg.updated && this.tgProgressMsg.chatId === chatId) {
          this.tgProgressMsg.updated = true;
          await tgEditMessage(this.env, chatId, this.tgProgressMsg.messageId, "⏳ 数据已拿全，正在整理建议…").catch(() => false);
        }
      }
    } catch { /* 指示丢了无所谓 */ }
  }

  /** 用量落库（按天聚合，一次 upsert）。 */
  private bumpMetrics(d: { inTok?: number; outTok?: number; toolCalls?: number; turns?: number; errors?: number }): void {
    try {
      this.sql`CREATE TABLE IF NOT EXISTS metrics_day (day TEXT PRIMARY KEY, turns INTEGER, errors INTEGER, in_tok INTEGER, out_tok INTEGER, tool_calls INTEGER, updated_at INTEGER)`;
      const day = bjToday();
      const turns = d.turns ?? 0, errors = d.errors ?? 0;
      const inTok = d.inTok ?? 0, outTok = d.outTok ?? 0, toolCalls = d.toolCalls ?? 0;
      this.sql`INSERT INTO metrics_day(day, turns, errors, in_tok, out_tok, tool_calls, updated_at)
        VALUES (${day}, ${turns}, ${errors}, ${inTok}, ${outTok}, ${toolCalls}, ${Date.now()})
        ON CONFLICT(day) DO UPDATE SET
          turns = turns + ${turns},
          errors = errors + ${errors},
          in_tok = in_tok + ${inTok},
          out_tok = out_tok + ${outTok},
          tool_calls = tool_calls + ${toolCalls},
          updated_at = ${Date.now()}`;
    } catch (e) {
      console.error("[metrics-fail]", e instanceof Error ? e.message : String(e));
    }
  }

  /** 用量报表（/status 与 usage_stats 工具共用）。 */
  @callable()
  async usageReport(days = 7): Promise<string> {
    let rows: DayMetric[] = [];
    try {
      this.sql`CREATE TABLE IF NOT EXISTS metrics_day (day TEXT PRIMARY KEY, turns INTEGER, errors INTEGER, in_tok INTEGER, out_tok INTEGER, tool_calls INTEGER, updated_at INTEGER)`;
      const n = Math.min(30, Math.max(1, Math.trunc(Number(days) || 7)));
      rows = (this.sql`SELECT day, turns, errors, in_tok, out_tok, tool_calls FROM metrics_day ORDER BY day DESC LIMIT ${n}` as unknown) as DayMetric[];
    } catch { /* 表还没建 */ }
    return formatUsage(rows, bjToday());
  }

  /**
   * 对话备份：把当天的对话导出到**私有仓**（公开仓永远不写聊天）。
   * 节流 5 分钟，避免每句话都提交一次 git；没有配私有仓就静默跳过。
   */
  @callable()
  async maybeExportChat(force = false): Promise<string> {
    if (!chatBackupEnabled(this.env)) {
      return "未启用：需要在私有仓上配 STATE_REPO + STATE_PAT（公开数据仓不会写聊天记录）。";
    }
    this.sql`CREATE TABLE IF NOT EXISTS chat_export(slot TEXT PRIMARY KEY, at INTEGER, chars INTEGER)`;
    const last = this.sql`SELECT at FROM chat_export WHERE slot = 'last'` as { at: number }[];
    const lastAt = last[0]?.at || 0;
    if (!shouldExportChat(lastAt, Date.now(), force)) {
      const mins = Math.ceil((CHAT_EXPORT_MIN_GAP_MS - (Date.now() - lastAt)) / 60000);
      return `刚备份过（${Math.max(0, mins)} 分钟后再自动备份）。`;
    }
    try {
      const msgs = await this.getMessages();
      const items = msgs.map((m) => {
        const parts = (m as { parts?: { type?: string; text?: string }[] }).parts;
        const text = Array.isArray(parts)
          ? parts.filter((p) => String(p?.type || "").startsWith("text")).map((p) => p.text ?? "").join("")
          : "";
        if (text.trim()) return { role: String((m as { role?: string }).role || ""), text };
        return { role: "", text: "" };
      }).filter((x) => x.text);
      if (!items.length) return "这次没有可备份的内容。";
      const day = bjToday();
      // 按通道分文件：tg-/pwa-/fs- 各是独立 DO，同一天共用一个文件名会互相覆盖。
      let tag = "misc";
      try {
        const tv = this.sql`SELECT channel FROM reply_target WHERE slot = 'current'` as
          { channel?: string }[];
        tag = tv[0]?.channel || "misc";
      } catch { /* 新会话还没这张表 */ }
      const path = chatPath(day, tag);
      const md = formatTranscript(items, day);
      const ok = await writeStateText(this.env, path,
        md, `bot: 对话备份 ${day}（${items.length} 条）`);
      if (!ok) return "备份失败（私有仓写入没成功，看 Worker 日志）。";
      this.sql`INSERT OR REPLACE INTO chat_export(slot, at, chars) VALUES ('last', ${Date.now()}, ${md.length})`;
      return `已备份到私有仓 ${path}（${items.length} 条消息，${md.length} 字符）。`;
    } catch (e) {
      return `备份异常：${(e as Error).message}`;
    }
  }

  /**
   * turn 跑完（消息已落库、turn 锁已释放）后把答复推回原通道。
   * 这是异步链路的关键：webhook/HTTP 请求早就返回了，长 turn 由 DO 队列跑完，
   * 结果在这里送达 —— 解决了「重计划跑到 80 秒被掐断、用户什么都收不到」。
   * 重启后 hook 可能被重放（recovered），用 requestId 去重避免重复推送。
   */
  async onChatResponse(result: { message?: unknown; requestId?: string; status?: string; error?: string }): Promise<void> {
    const prog = this.stopTgProgress();
    const completed = result?.status === "completed";
    await this.stripImageParts(completed).catch(() => null);
    try {
      const reqId = String(result?.requestId || "") || `t${Date.now()}`;
      this.sql`CREATE TABLE IF NOT EXISTS notified (id TEXT PRIMARY KEY, at INTEGER)`;
      const seen = this.sql`SELECT id FROM notified WHERE id = ${reqId}` as { id: string }[];
      if (seen.length) {
        if (prog) await tgDeleteMessage(this.env, prog.chatId, prog.messageId);
        return;
      }
      this.sql`DELETE FROM notified WHERE at < ${Date.now() - 3 * 864e5}`;

      const { channel, chatId } = this.currentReplyTarget();

      // 空回复兜底：放在 requestId 去重之后，hook 重放时不会重复提示。
      const parts = (result?.message as { parts?: { type?: string; text?: string }[] })?.parts;
      const hasText = Array.isArray(parts)
        && parts.some((p) => p?.type === "text" && String(p.text || "").trim().length > 0);
      if (completed && !hasText) {
        console.warn("[empty-reply] completed without text");
        const body = "这次没生成出内容（模型返回了空回复）。再发一次就好，你的数据没受影响。";
        if (channel === "tg" && chatId) {
          const edited = prog && prog.chatId === chatId
            ? await tgEditMessage(this.env, chatId, prog.messageId, body).catch(() => false)
            : false;
          if (!edited) {
            if (prog) await tgDeleteMessage(this.env, prog.chatId, prog.messageId);
            await tgSend(this.env, chatId, body).catch(() => null);
          }
        } else if (channel === "feishu" && chatId) await feishuSend(this.env, chatId, body).catch(() => null);
        this.sql`CREATE TABLE IF NOT EXISTS pwa_reply (slot TEXT PRIMARY KEY, text TEXT, at INTEGER)`;
        this.sql`INSERT OR REPLACE INTO pwa_reply(slot, text, at) VALUES ('latest', ${body}, ${Date.now()})`;
        this.sql`INSERT OR REPLACE INTO notified(id, at) VALUES (${reqId}, ${Date.now()})`;
        return;
      }

      let text = finalReplyText(result).trim();
      const ok = completed && !!text;
      this.bumpMetrics(ok ? { turns: 1 } : { turns: 1, errors: 1 });
      if (!ok) {
        text = result?.status === "aborted"
          ? "这次被中断了（可能你发了 /new），有需要再问一次。"
          : `这次没处理成功（${String(result?.error || result?.status || "未知原因").slice(0, 160)}），换个问法或稍后再试。`;
      }
      const pendingBtns = this.turnPendingButtons.splice(0);
      const replyMarkup = ok && pendingBtns.length ? buildConfirmMarkup(pendingBtns) : undefined;
      if (!text) {
        if (prog) await tgDeleteMessage(this.env, prog.chatId, prog.messageId);
        return;
      }
      let sent = false;
      if (channel === "tg" && chatId) {
        // 单条能装下且有进度占位：原地编辑替换（零多余提示音，不留孤儿“正在分析”）
        if (prog && prog.chatId === chatId && splitForTg(text).length === 1) {
          sent = await tgEditMessage(this.env, chatId, prog.messageId, text, { replyMarkup }).catch(() => false);
        }
        if (!sent) {
          if (prog) await tgDeleteMessage(this.env, prog.chatId, prog.messageId);
          sent = await tgSend(this.env, chatId, text, { replyMarkup }).catch(() => false);
        }
      } else if (channel === "feishu" && chatId) {
        await feishuSend(this.env, chatId, text);
        sent = true;
      } else {
        this.sql`CREATE TABLE IF NOT EXISTS pwa_reply (slot TEXT PRIMARY KEY, text TEXT, at INTEGER)`;
        this.sql`INSERT OR REPLACE INTO pwa_reply(slot, text, at) VALUES ('latest', ${text}, ${Date.now()})`;
        sent = true;
      }
      // 发送成功才记账；失败不写，留给下一次重放。
      if (sent) this.sql`INSERT OR REPLACE INTO notified(id, at) VALUES (${reqId}, ${Date.now()})`;

      // 补录的 review 文件：只有确认成功才删，失败留着下次再试。
      if (completed && this.pendingReviewDeletes.length) {
        const paths = this.pendingReviewDeletes.splice(0);
        for (const p of paths) {
          const sha = (await ghGetFile(this.env, p).catch(() => null))?.sha || "";
          if (sha) await ghDeleteFile(this.env, p, sha, `bot: 补录已入库 ${p}`).catch(() => null);
        }
      }

      // 对话备份（私有仓才写；节流 5 分钟，失败不影响回复）
      try {
        await this.maybeExportChat();
      } catch (e) {
        console.error("[chat-export-fail]", e instanceof Error ? e.message : String(e));
      }
    } catch (e) {
      // hook 里抛错会波及框架的收尾记账，这里必须吞掉并留日志。
      console.error("[onChatResponse-fail]", e instanceof Error ? e.message : String(e));
    }
  }

  configureContext() {
    // rules：只读 block（inline provider），装 persona + 数据/改库铁律 + 工具边界——
    // 注意：配了 block 后 getSystemPrompt 会被框架忽略，所以铁律必须放在这里。
    //
    // user_profile / coaching_notes：长期记忆。默认存在**数据仓**里
    // （profile/*.md），这样 TG、飞书、网页版读的是同一份画像；设
    // PROFILE_SHARED=false 则回退成各通道独立的本机 SQLite（老行为）。
    const self = this;
    const sql: SqlTag = (s, ...a) =>
      (self.sql(s as TemplateStringsArray, ...(a as (string | number | boolean | null)[])) as unknown as Array<Record<string, unknown>>);
    const shared = profileShared(this.env);
    const repoBlock = (label: string, path: string, seed: string) => ({
      label,
      description: undefined as string | undefined,
      maxTokens: 1500,
      provider: repoProfileProvider(this.env, path, sql, seed),
    });
    // 顺序针对 KV Prompt Cache 与身份优先级优化：soul → 静态 rules → 稳定长期画像/备忘 → 每轮变化的 data_snapshot 放最后，
    // 避免快照每天/每步变化把整个系统提示词前缀缓存全部打穿。
    return [
      {
        label: "soul",
        description: "教练的核心人格、说话质感、主见与相处方式（来自 profile/soul.md，只读；如需调整必须走 update_soul 预览确认）。",
        maxTokens: 1600,
        whenChanged: "remind" as const,
        provider: { get: async () => self.loadSoul() },
      },
      {
        label: "rules",
        description: "工程铁律、工具与数据安全边界，每轮必读并遵守。",
        maxTokens: 3200,
        provider: { get: async () => RULES_BLOCK },
      },
      shared
        ? {
          ...repoBlock("user_profile", PROFILE_PATH, PROFILE_SEED),
          description: "跑者结构化长期画像（存在 profile/user_profile.md）：基础信息、当前训练阶段与目标、伤病限制、训练条件。按分区维护，只记用户亲口确认的事实，标「待确认」的项不可脑补。",
          whenChanged: "remind" as const,
        }
        : {
          label: "user_profile",
          description: "跑者长期画像：基础信息、目标、伤病史、训练条件。用户提到相关事实时用 set_context 更新。",
          maxTokens: 1500,
          whenChanged: "remind" as const,
        },
      shared
        ? {
          ...repoBlock("coaching_notes", NOTES_PATH, NOTES_SEED),
          description: "短期教练备忘（存在 profile/coaching_notes.md）：最多 5 条带 [YYYY-MM-DD] 的近期跟进项；过期的直接删掉替换，禁止写规则和长流水账。",
          whenChanged: "remind" as const,
        }
        : {
          label: "coaching_notes",
          description: "短期教练备忘：最多 5 条带日期的近期跟进项，过期的直接删掉。",
          maxTokens: 1500,
          whenChanged: "remind" as const,
        },
      {
        label: "data_snapshot",
        description: "实时数据快照（每轮自动刷新）：今天日期星期、本周/上周/近7天/近30天/近4周跑量、负荷与心率区间占比、能力基线、当前活跃计划、近期主观体感/伤痛流水、合并后的最近5次训练（含强度标签）、体重与设备日报、数据质量。",
        maxTokens: 1800,
        whenChanged: "remind" as const,
        provider: {
          get: async () => {
            try {
              const all = await loadWorkouts(this.env, sql);
              const [daily, wellnessRows, activePlan] = await Promise.all([
                loadDailySummary(this.env, sql).catch(() => null),
                loadWellness(this.env, sql, 3).catch(() => []),
                activePlanSnapshot(this.env, sql, bjToday(), all).catch(() => ""),
              ]);
              return buildSnapshot(all, Date.now(), daily || undefined, {
                activePlan,
                wellness: formatWellnessLines(wellnessRows),
              });
            } catch (e) {
              console.error("[snapshot-fail]", e instanceof Error ? e.message : String(e));
              return "";
            }
          },
        },
      },
    ];
  }

  @callable()
  async claimUpdate(updateId: string): Promise<boolean> {    // TG/飞书重推去重：同实例单线程，先查后写足够；顺带清 7 天前的旧键。
    // 注意：this.sql 必须以方法形式调用（this.sql`...`），摘出来存变量再调会丢 receiver。
    this.sql`CREATE TABLE IF NOT EXISTS processed_updates (id TEXT PRIMARY KEY, at INTEGER)`;
    const seen = this.sql`SELECT id FROM processed_updates WHERE id = ${updateId}` as { id: string }[];
    if (seen.length) return false;
    this.sql`DELETE FROM processed_updates WHERE at < ${Date.now() - 7 * 864e5}`;
    this.sql`INSERT INTO processed_updates(id, at) VALUES (${updateId}, ${Date.now()})`;
    return true;
  }

  @callable()
  async profileSummary(): Promise<string> {
    // 本地零 token 查看当前长期档案与短期教练备忘，方便用户随时纠偏。
    const sql = this.sqlFn();
    const shared = profileShared(this.env);
    let prof = "";
    let notes = "";
    if (shared) {
      prof = String(await repoProfileProvider(this.env, PROFILE_PATH, sql, PROFILE_SEED).get().catch(() => "") || "").trim();
      notes = String(await repoProfileProvider(this.env, NOTES_PATH, sql, NOTES_SEED).get().catch(() => "") || "").trim();
    } else {
      try {
        const ctx = this.context as { getBlocks?: () => { label?: string; content?: string }[] };
        const bs = ctx.getBlocks?.() ?? [];
        prof = String(bs.find((b) => b.label === "user_profile")?.content || "").trim();
        notes = String(bs.find((b) => b.label === "coaching_notes")?.content || "").trim();
      } catch { /* 忽略 */ }
    }
    return `**📋 当前跑者档案**\n${prof || "（空）"}\n\n**📝 短期教练备忘**\n${notes || "（空）"}\n\n有不对或要补充的直接告诉我，我会更新档案。`;
  }

  @callable()
  async soulSummary(): Promise<string> {
    const soul = await this.loadSoul().catch(() => SOUL_SEED);
    return `**🧬 当前教练人格（profile/soul.md）**\n\n${soul}\n\n想调整我的性格或说话方式，直接跟我说（我会先发预览给你确认），或直接编辑 \`profile/soul.md\`。`;
  }

  /** /today 零 token 速览卡片：赛事倒计时、当前计划、本周跑量与负荷、最近一次跑步与体感。 */
  @callable()
  async todaySummary(): Promise<string> {
    const sql = this.sqlFn();
    const today = bjToday();
    let all: Awaited<ReturnType<typeof loadWorkouts>> = [];
    let loadErr = "";
    try {
      all = await loadWorkouts(this.env, sql);
    } catch (e) {
      loadErr = e instanceof Error ? e.message : String(e);
    }
    const shared = profileShared(this.env);
    let localProf = "";
    let localNotes = "";
    if (!shared) {
      try {
        const ctx = this.context as { getBlocks?: () => { label?: string; content?: string }[] };
        const bs = ctx.getBlocks?.() ?? [];
        localProf = String(bs.find((b) => b.label === "user_profile")?.content || "").trim();
        localNotes = String(bs.find((b) => b.label === "coaching_notes")?.content || "").trim();
      } catch { /* 忽略 */ }
    }
    const [wellnessRows, activePlan, prof, notes] = await Promise.all([
      loadWellness(this.env, sql, 3).catch(() => []),
      activePlanSnapshot(this.env, sql, today, all).catch(() => ""),
      shared ? repoProfileProvider(this.env, PROFILE_PATH, sql, PROFILE_SEED).get().catch(() => "") : Promise.resolve(localProf),
      shared ? repoProfileProvider(this.env, NOTES_PATH, sql, NOTES_SEED).get().catch(() => "") : Promise.resolve(localNotes),
    ]);
    const goals = extractRaceGoals(String(prof || ""), today);
    const card = formatTodayCard({
      all,
      goals,
      activePlan,
      wellness: formatWellnessLines(wellnessRows),
      notes: String(notes || ""),
    });
    return loadErr ? `${card}\n⚠️ 运动记录拉取失败（${loadErr.slice(0, 80)}），以上数字可能不完整。` : card;
  }

  @callable()
  async status(): Promise<string> {
    // 上下文水位：消息条数 + 文本估算 token + 记忆块大小。不调模型，零 token 开销。
    const textOf = (m: unknown): string => {
      const parts = (m as { parts?: { type?: string; text?: string }[] }).parts;
      if (!Array.isArray(parts)) return "";
      return parts.filter((p) => p?.type === "text").map((p) => p.text ?? "").join("");
    };
    const est = (s: string) => Math.round(s.length / 3);
    const messages = await this.getMessages().catch(() => []);
    const msgChars = messages.reduce((a, m) => a + textOf(m).length, 0);
    // 直接读 context 的 blocks（失败则显示读取失败，不编数字）
    let blockLines = "读取失败";
    try {
      const ctx = this.context as {
        getBlocks?: () => { label?: string; content?: string }[];
      };
      const bs = ctx.getBlocks?.() ?? [];
      blockLines = bs.length
        ? bs.map((b) => `${b.label ?? "?"}: 约${est(String(b.content ?? ""))}tk`).join("；")
        : "空";
    } catch {
      blockLines = "读取失败";
    }
    let usage = "";
    try {
      usage = "用量：" + (await this.usageReport(7)).split("\n").slice(0, 2).join("；");
    } catch { /* 没记账就算了 */ }
    let recentErrLine = "最近 48h 异常：无 ✅";
    try {
      this.sql`CREATE TABLE IF NOT EXISTS error_log(id TEXT PRIMARY KEY, msg TEXT, at INTEGER)`;
      const since48 = Date.now() - 48 * 3600_000;
      const cntRows = this.sql`SELECT COUNT(*) AS n FROM error_log WHERE at >= ${since48}` as { n?: number }[];
      const totalErrs = Number(cntRows[0]?.n || 0);
      const errs = this.sql`SELECT msg, at FROM error_log WHERE at >= ${since48} ORDER BY at DESC LIMIT 2` as
        { msg?: string; at?: number }[];
      if (errs.length) {
        const fmt = errs.map((e) => {
          const ts = bjIso(new Date(Number(e.at || Date.now()))).slice(5, 16).replace("T", " ");
          const snippet = String(e.msg || "").replace(/\s+/g, " ").trim().slice(0, 90);
          return `${ts} ${snippet}`;
        }).join(" | ");
        recentErrLine = `最近 48h 异常（共 ${totalErrs} 条）：${fmt}`;
      }
    } catch { /* 还没建表就算了 */ }
    return `上下文水位（估算，中文按3字≈1tk）：\n`
      + `消息 ${messages.length} 条，约${est(messages.reduce((a, m) => a + textOf(m), ""))}tk\n`
      + `记忆块：${blockLines}\n`
      + `窗口上限 400k，输出上限 50k；满了发 /new 另起（画像保留）。\n`
      + (usage ? usage + "\n" : "")
      + `${recentErrLine}\n`
      + `（msgChars=${msgChars} 供调试）`;
  }

  @callable()
  async checkQuota(session: string): Promise<boolean> {
    // /api/chat 限流：每会话每小时 60 轮，超了返回 false（公开端点防刷）。
    this.sql`CREATE TABLE IF NOT EXISTS chat_quota (session TEXT PRIMARY KEY, window_start INTEGER, count INTEGER)`;
    const now = Date.now();
    const rows = this.sql`SELECT window_start, count FROM chat_quota WHERE session = ${session}` as
      { window_start: number; count: number }[];
    if (!rows.length || now - rows[0].window_start > 3600000) {
      this.sql`INSERT OR REPLACE INTO chat_quota(session, window_start, count) VALUES (${session}, ${now}, 1)`;
      return true;
    }
    if (rows[0].count >= 60) return false;
    this.sql`UPDATE chat_quota SET count = ${rows[0].count + 1} WHERE session = ${session}`;
    return true;
  }

  getTools() {
    const env = this.env;
    // 传给工具的 sql 必须是箭头闭包，每次以方法形式调 this.sql，
    // 摘出来存变量（哪怕 bind 过）也可能丢内部上下文，线上实测过坑。
    const self = this;
    const sql: SqlTag = (s, ...a) =>
      (self.sql(s as TemplateStringsArray, ...(a as (string | number | boolean | null)[])) as unknown as Array<Record<string, unknown>>);
    return {
      analyze_training: tool({
        description: "统一训练统计分析：mode=diagnosis(一站式月度训练结构诊断：近几周跑量/硬课走势+心率区间+合并后的逐次训练性质，深度分析/出方案优先用它一次拿全) / summary(近N天分项汇总) / stats(按月或年聚合) / trends(周或月配速/心率/跑量趋势) / compare(两段时间对比) / records(PB与累计总量)。",
        inputSchema: z.object({
          mode: z.enum(["diagnosis", "summary", "stats", "trends", "compare", "records"]),
          days: z.number().int().min(1).max(90).optional(),
          group_by: z.enum(["month", "year"]).optional(),
          metric: z.enum(["pace", "hr", "distance"]).optional(),
          per: z.enum(["week", "month"]).optional(),
          type: z.enum(WORKOUT_TYPES as [string, ...string[]]).optional(),
          date_from: z.string().optional(),
          date_to: z.string().optional(),
          a_from: z.string().optional(),
          a_to: z.string().optional(),
          b_from: z.string().optional(),
          b_to: z.string().optional(),
          limit: z.number().int().min(4).max(52).optional(),
        }),
        execute: async (args: {
          mode: "diagnosis" | "summary" | "stats" | "trends" | "compare" | "records";
          days?: number; group_by?: string; metric?: string; per?: string;
          type?: string; date_from?: string; date_to?: string;
          a_from?: string; a_to?: string; b_from?: string; b_to?: string; limit?: number;
        }) => {
          const all = await loadWorkouts(env, sql);
          if (args.mode === "diagnosis") return buildTrainingDiagnosis(all, args.days ?? 30);
          if (args.mode === "summary") return toolGetSummary(all, args.days ?? 30);
          if (args.mode === "stats") return toolStatsWorkouts(all, args);
          if (args.mode === "trends") return toolTrends(all, args);
          if (args.mode === "compare") return toolCompare(all, args);
          return toolRecords(all);
        },
      }),
      query_workouts: tool({
        description: "按条件查原始记录明细（含id）。支持按类型、日期、距离（min_km/max_km）过滤，支持 latest/oldest/fastest/longest 排序。改数据前必须先查到id。",
        inputSchema: z.object({
          type: z.enum(WORKOUT_TYPES as [string, ...string[]]).optional(),
          date_from: z.string().optional(),
          date_to: z.string().optional(),
          min_km: z.number().optional(),
          max_km: z.number().optional(),
          sort: z.enum(["latest", "oldest", "fastest", "longest"]).default("latest"),
          limit: z.number().int().min(1).max(30).default(10),
        }),
        execute: async (args: {
          type?: string; date_from?: string; date_to?: string;
          min_km?: number; max_km?: number; sort?: string; limit?: number;
        }) => {
          const all = await loadWorkouts(env, sql);
          return toolQueryWorkouts(all, args);
        },
      }),
      workout_series: tool({
        description: "单场运动的深度分段与心率/步频明细：自动附带每公里配速分段、前半/后半负配速与真 Pa:HR 有氧解耦率、区间占比及跑姿（均步频/步幅/配速极值）。默认 min 即可拿到全套分段；不传参数查最近一场。",
        inputSchema: z.object({
          date: z.string().optional().describe("北京时间日期 YYYY-MM-DD"),
          workout_id: z.string().optional().describe("场次 id，可先 query_workouts 拿到"),
          resolution: z.enum(["min", "sec"]).default("min").describe("min=每分钟，sec=每秒"),
          limit: z.number().int().min(10).max(300).default(60),
        }),
        execute: async (args: { date?: string; workout_id?: string; limit?: number; resolution?: string }) =>
          toolWorkoutSeries(env, sql, args),
      }),
      update_workout: tool({
        description: "按id改一条记录，先不带confirmed调一次拿预览（会自动生成确认按钮和 action_id），用户确认后再由按钮或 confirm_action / confirmed=true 写入。",
        inputSchema: z.object({
          id: z.string(),
          fields: z.record(z.string(), z.union([z.string(), z.number()])),
          confirmed: z.boolean().default(false),
        }),
        execute: async (args: { id: string; fields: Record<string, string | number>; confirmed?: boolean }) => {
          const all = await loadWorkouts(env, sql);
          const out = await toolUpdateWorkout(env, all, "think-agent", args, sql);
          if (!args.confirmed && out.startsWith("预览")) {
            const aid = self.queuePendingAction("update_workout", "修改记录", { id: args.id, fields: args.fields });
            return `${out}\n[action_id=${aid}]（Telegram 会自动附确认按钮；若用户文字回复确认，调 confirm_action(action_id="${aid}") 即可）`;
          }
          return out;
        },
      }),
      delete_workout: tool({
        description: "按id删一条记录，先不带confirmed拿预览（自动附确认按钮与 action_id），用户确认后再写入。删后git可revert。",
        inputSchema: z.object({
          id: z.string(),
          confirmed: z.boolean().default(false),
        }),
        execute: async (args: { id: string; confirmed?: boolean }) => {
          const all = await loadWorkouts(env, sql);
          const out = await toolDeleteWorkout(env, all, "think-agent", args, sql);
          if (!args.confirmed && out.startsWith("预览")) {
            const aid = self.queuePendingAction("delete_workout", "删除记录", { id: args.id });
            return `${out}\n[action_id=${aid}]（Telegram 会自动附确认按钮；若用户文字回复确认，调 confirm_action(action_id="${aid}") 即可）`;
          }
          return out;
        },
      }),
      append_workout: tool({
        description: "纯文字或识图补录一条运动，先不带confirmed拿预览（自动附确认按钮与 action_id），用户确认后再写入。date用YYYY-MM-DD，distance_m单位米，duration_s单位秒。",
        inputSchema: z.object({
          type: z.enum(WORKOUT_TYPES as [string, ...string[]]).default("outdoor_running"),
          date: z.string().optional(),
          distance_m: z.number().optional(),
          duration_s: z.number().optional(),
          avg_hr: z.number().optional(),
          calories: z.number().optional(),
          steps: z.number().optional(),
          cadence: z.number().optional(),
          source: z.enum(["manual", "image"]).optional(),
          confirmed: z.boolean().default(false),
        }),
        execute: async (args: { type?: string; date?: string; distance_m?: number; duration_s?: number; avg_hr?: number; calories?: number; steps?: number; cadence?: number; source?: string; confirmed?: boolean }) => {
          const all = await loadWorkouts(env, sql);
          const out = await toolAppendWorkout(env, all, args, sql);
          if (!args.confirmed && out.startsWith("预览")) {
            const { confirmed: _c, ...rest } = args;
            void _c;
            const aid = self.queuePendingAction("append_workout", "补录运动", rest as Record<string, unknown>);
            return `${out}\n[action_id=${aid}]（Telegram 会自动附确认按钮；若用户文字回复确认，调 confirm_action(action_id="${aid}") 即可）`;
          }
          return out;
        },
      }),
      confirm_action: tool({
        description: "执行或取消一条预览阶段生成的待确认写操作（传预览返回的 action_id，无需重复传完整参数）。",
        inputSchema: z.object({
          action_id: z.string(),
          approve: z.boolean().default(true),
        }),
        execute: async ({ action_id, approve }: { action_id: string; approve?: boolean }) =>
          self.handlePendingAction(action_id, approve !== false),
      }),
      update_soul: tool({
        description: "更新教练人格设定（profile/soul.md）。当用户明确要求调整你的性格、语气、主见或相处方式时调用；传入完整的更新后 Markdown 正文，先不带 confirmed 生成预览与确认按钮，用户确认后再写回。",
        inputSchema: z.object({
          content: z.string().describe("完整的更新后 soul.md 正文（40~3000 字）"),
          summary: z.string().optional().describe("本次调整一句话摘要"),
          confirmed: z.boolean().default(false),
        }),
        execute: async (args: { content: string; summary?: string; confirmed?: boolean }) => {
          const v = validateSoulContent(args.content);
          if (!v.ok) return v.error;
          if (!args.confirmed) {
            const aid = self.queuePendingAction("update_soul", "更新教练人格", {
              content: v.text,
              summary: String(args.summary || "").slice(0, 120),
            });
            const head = args.summary ? `调整摘要：${args.summary}\n\n` : "";
            return `预览（尚未写入 profile/soul.md）：\n${head}${v.text}\n\n[action_id=${aid}]（Telegram 会自动附确认按钮；若用户文字回复确认，调 confirm_action(action_id="${aid}") 即可）`;
          }
          if (!profileShared(env)) {
            return "失败：未配置仓库写权限（GH_PAT 或 PROFILE_SHARED=false），无法写回 profile/soul.md。";
          }
          await repoProfileProvider(env, SOUL_PATH, sql, SOUL_SEED).set(v.text);
          self.setBotMeta("prompt_rules_hash", "");
          return "已更新教练人格（profile/soul.md），下一轮对话立即生效。";
        },
      }),
      log_wellness: tool({
        description: "记录用户当天的身体体感、疲劳度(RPE 1-10)、伤痛部位与疼痛分值(0-10)或睡眠感受，落入 data/wellness.csv（直接写入无需确认）。规则：只有用户明确报出数字时才填 rpe/pain，没报数字必须留空只填 note，绝不替用户猜分值；快照里今天已记过相同内容不要重复调。",
        inputSchema: z.object({
          date: z.string().optional().describe("YYYY-MM-DD，默认今天"),
          rpe: z.number().int().min(1).max(10).optional().describe("主观吃力/疲劳感 1-10"),
          pain: z.number().int().min(0).max(10).optional().describe("伤痛分值 0-10（0=无痛）"),
          pain_area: z.string().optional().describe("部位，如右膝/右腰"),
          sleep_feel: z.string().optional().describe("精神/睡眠感受，如睡得好/熬夜发沉"),
          note: z.string().optional().describe("简短备注"),
        }),
        execute: async (args: { date?: string; rpe?: number; pain?: number; pain_area?: string; sleep_feel?: string; note?: string }) =>
          toolLogWellness(env, args, sql),
      }),
      manage_plan: tool({
        description: "管理结构化训练计划：action=list(列计划) / progress(看完成率与未打卡) / save(存计划，先预览后确认) / mark(打卡done或skipped，无需确认)。",
        inputSchema: z.object({
          action: z.enum(["list", "progress", "save", "mark"]),
          slug: z.string().optional().describe("计划标识，字母数字短横线"),
          name: z.string().optional(),
          goal: z.string().optional(),
          sessions: z.array(z.object({
            date: z.string().describe("YYYY-MM-DD"),
            type: z.enum(["easy", "long", "tempo", "interval", "rest", "race", "other"]),
            target: z.string().describe("如 6km @5'15\"/km"),
          })).optional(),
          date: z.string().optional().describe("打卡日期 YYYY-MM-DD"),
          status: z.enum(["done", "skipped"]).optional(),
          actual: z.string().optional(),
          confirmed: z.boolean().default(false),
        }),
        execute: async (args: {
          action: "list" | "progress" | "save" | "mark";
          slug?: string; name?: string; goal?: string;
          sessions?: { date: string; type: string; target: string }[];
          date?: string; status?: string; actual?: string; confirmed?: boolean;
        }) => {
          if (args.action === "list") return listPlans(env);
          if (args.action === "progress") {
            const p = await readPlan(env, args.slug || "");
            if (!p) return `失败：找不到计划 ${args.slug}（先 manage_plan(action="list")）。`;
            const all = await loadWorkouts(env, sql).catch(() => []);
            const today = bjToday();
            const rec = reconcilePlanWithWorkouts(p, all, today);
            let saved = false;
            if (rec.changed && env.GH_PAT && args.slug) {
              saved = await writePlan(env, args.slug, rec.plan, "auto-sync", sql).then(() => true).catch(() => false);
            }
            const autoNote = rec.matchedDates.length
              ? `\n（已按真实记录自动核销${saved ? "并保存" : "（仅本次预览，未写回仓库）"}：${rec.matchedDates.join("、")}）`
              : "";
            return `${planProgress(rec.plan, today)}${autoNote}`;
          }
          if (args.action === "mark") {
            const p = await readPlan(env, args.slug || "");
            if (!p) return `失败：找不到计划 ${args.slug}（先 list）。`;
            const d = String(args.date || "");
            if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return "失败：日期要 YYYY-MM-DD。";
            const hit = p.sessions.filter((s) => s.date === d);
            if (!hit.length) {
              return `失败：这个计划里 ${d} 没有安排（可用日期：${p.sessions.slice(0, 5).map((s) => s.date).join("、")}…）。`;
            }
            for (const s of hit) {
              s.status = args.status === "done" ? "done" : "skipped";
              if (args.actual) s.actual = String(args.actual).slice(0, 120);
            }
            await writePlan(env, args.slug || "", p, "think-agent", sql);
            return `已把 ${d} 标记为${args.status === "done" ? "完成" : "跳过"}`
              + `${args.actual ? `（${args.actual}）` : ""}。\n${planProgress(p, bjToday())}`;
          }
          const norm = normalizePlan(
            { name: args.name, goal: args.goal, created: bjToday(), sessions: args.sessions }, bjToday());
          if (typeof norm === "string") return norm;
          const path = planPath(args.slug || "");
          if (!path) return "失败：slug 只能用字母数字和短横线（如 aerobic-base-2026-12）。";
          const prev = await readPlan(env, args.slug || "");
          if (!args.confirmed) {
            const aid = self.queuePendingAction("plan_save", `保存计划`, {
              slug: args.slug, name: args.name, goal: args.goal, sessions: args.sessions,
            });
            return `预览（尚未写入）：${path}${prev ? "（会覆盖已有计划）" : ""}\n`
              + `${planProgress(norm, bjToday())}\n`
              + `[action_id=${aid}]（Telegram 会自动附确认按钮；若用户文字回复确认，调 confirm_action(action_id="${aid}") 即可）`;
          }
          return writePlan(env, args.slug || "", norm, "think-agent", sql);
        },
      }),
      manage_reminder: tool({
        description: "管理定时提醒：action=set(设提醒，when支持 YYYY-MM-DD HH:MM / +2h / +1d / 每天cron) / list(列提醒) / cancel(按id取消)。",
        inputSchema: z.object({
          action: z.enum(["set", "list", "cancel"]),
          when: z.string().optional(),
          text: z.string().optional(),
          id: z.string().optional(),
        }),
        execute: async (args: { action: "set" | "list" | "cancel"; when?: string; text?: string; id?: string }) => {
          if (args.action === "list") return self.listReminders();
          if (args.action === "cancel") return self.cancelReminder(args.id || "");
          return self.addReminder(args.when || "", args.text || "");
        },
      }),
      manage_review: tool({
        description: "管理待确认的截图识别项：action=list(列待审项) / retry(重新识图，先预览后确认) / confirm(确认入库，先预览后确认)。",
        inputSchema: z.object({
          action: z.enum(["list", "retry", "confirm"]),
          path: z.string().optional().describe("review/ 下的路径或文件名"),
          confirmed: z.boolean().default(false),
        }),
        execute: async (args: { action: "list" | "retry" | "confirm"; path?: string; confirmed?: boolean }) => {
          if (args.action === "list") return toolListReview(env);
          const raw = String(args.path || "").trim();
          const path = raw.startsWith("review/") ? raw : `review/${raw}`;
          if (args.action === "retry") {
            const out = await retryReview(env, path, !!args.confirmed, `agent:${this.name}`);
            if (!args.confirmed && out.includes("预览")) {
              const aid = self.queuePendingAction("retry_review", "重识入库", { path });
              return `${out}\n[action_id=${aid}]`;
            }
            return out;
          }
          const out = await toolConfirmReview(env, path, !!args.confirmed, "think-agent", sql);
          if (!args.confirmed && out.startsWith("预览")) {
            const aid = self.queuePendingAction("confirm_review", "确认截图入库", { path });
            return `${out}\n[action_id=${aid}]`;
          }
          return out;
        },
      }),
      refresh_data: tool({
        description: "刷新运动数据：触发小米云端同步（GitHub Actions，拉最近 3 天），并在后台自动追踪同步结果、清缓存、把新增训练及解耦复盘推给用户。",
        inputSchema: z.object({}),
        execute: async () => {
          const cutoff = new Date(Date.now() - 14 * 864e5 + 8 * 36e5).toISOString().slice(0, 10);
          const before = await loadWorkouts(env, sql).catch(() => []);
          const beforeIds = before
            .filter((r) => (r.date || "") >= cutoff && r.id)
            .map((r) => r.id);
          const res = await triggerMiSyncDispatch(env);
          if (res.ok) {
            await self.schedule(45, "pollMiSync", {
              triggeredAt: Date.now(),
              beforeIds,
              sinceDate: cutoff,
              attempt: 1,
            }).catch((e) => console.error("[pollMiSync-schedule-fail]", String(e).slice(0, 120)));
          }
          return res.message;
        },
      }),
      weather: tool({
        description: (env.HOME_CITY || (env.HOME_LAT && env.HOME_LON))
          ? `查天气（免 Key，1~7 天预报；已配置默认地点${env.HOME_CITY ? ` ${env.HOME_CITY}` : ""}）。仅在用户问天气或户外安排确实需要天气判断时调用。`
          : "查天气（免 Key，1~7 天预报，需传具体 city 参数）。仅在用户主动问天气或明确告知城市时调用；未知城市时绝不空调，也不要为了查天气专门追问城市。",
        inputSchema: z.object({
          city: z.string().optional(),
          days: z.number().int().min(1).max(7).default(3),
        }),
        execute: async (args: { city?: string; days?: number }) => toolWeather(env, args),
      }),
      web_search: tool({
        description: "联网全网搜索（AnySearch）。比赛信息、路线、装备参数、训练方法等外部资料用它；没搜到就如实说，绝不编造。",
        inputSchema: z.object({
          query: z.string(),
          limit: z.number().int().min(1).max(8).default(5),
        }),
        execute: async (args: { query?: string; limit?: number }) => toolWebSearch(env, args),
      }),
      fetch_url: tool({
        description: "读指定网页正文（支持 JS 页面，禁内网）。已知具体网址时用它看内容。",
        inputSchema: z.object({
          url: z.string(),
          max_chars: z.number().int().min(500).max(8000).default(4000),
        }),
        execute: async (args: { url?: string; max_chars?: number }) => toolFetchUrl(env, args),
      }),
      read_repo: tool({
        description: "只读访问数据仓：action=list(列目录如 plans/ reports/daily/ images/) / read(读文本文件) / image(看 images/ 下的截图，会直接放入对话画面)。",
        inputSchema: z.object({
          action: z.enum(["list", "read", "image"]),
          path: z.string(),
          max_chars: z.number().int().min(500).max(20000).default(6000),
        }),
        execute: async ({ action, path, max_chars }: { action: "list" | "read" | "image"; path?: string; max_chars?: number }) => {
          if (action === "list") return toolListDir(env, path || "");
          if (action === "read") return toolReadRepoFile(env, path || "", max_chars ?? 6000);
          const p = String(path || "").trim().replace(/^\/+/, "");
          const m = /^images\/[\w./-]+\.(jpe?g|png|webp)$/i.exec(p);
          if (!m) {
            return "失败：只能看 images/ 下的 jpg/png/webp，路径写全（如 images/2026/11/05-tg249.jpg）。先用 read_repo(action=\"list\") 看文件名。";
          }
          const url = `https://raw.githubusercontent.com/${env.REPO}/main/${p.split("/").map(encodeURIComponent).join("/")}`;
          const head = await fetch(url, { method: "HEAD", headers: { "User-Agent": UA_BROWSER } }).catch(() => null);
          if (!head || !head.ok) {
            return `失败：仓里读不到 ${p}（${head ? `HTTP ${head.status}` : "网络错误"}）。`;
          }
          return `图已放入：${p}\n@@IMG@@${url}`;
        },
      }),
    };
  }
}
