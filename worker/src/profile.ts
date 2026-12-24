// 跨通道共享的长期记忆：把 user_profile / coaching_notes 存进数据仓，
// 这样 TG、飞书、网页版读到的是同一份画像（各通道原本各存一份，互不知情）。
//
// 为什么放仓库而不是单独开个 DO：
//   * 用户能自己打开文件看/改（长期记忆透明，不会变成黑盒）；
//   * 跟着 git 走，DO 重建/迁移也不丢；
//   * 和「GitHub 即数据库」的取舍一致。
// 代价：画像是公开的（仓库是 public）。不想公开就设 PROFILE_SHARED=false 回到
// 各通道独立的本机存储（那样就失去跨通道共享）。
import type { Env } from "./env.ts";
import { ghGetFile, ghPutFile, type SqlTag } from "./github.ts";

const TTL_MS = 5 * 60_000;
const SQLITE_REWRITE_GAP_MS = 24 * 3600_000;
const verifiedAtBySql = new WeakMap<object, Map<string, number>>();

interface Cached {
  text: string;
  sha: string;
  at: number;
}

function getMemVerifiedAt(sql: SqlTag | undefined, path: string): number {
  if (!sql) return 0;
  return verifiedAtBySql.get(sql as unknown as object)?.get(path) || 0;
}

function setMemVerifiedAt(sql: SqlTag | undefined, path: string, at: number): void {
  if (!sql) return;
  const key = sql as unknown as object;
  let m = verifiedAtBySql.get(key);
  if (!m) {
    m = new Map<string, number>();
    verifiedAtBySql.set(key, m);
  }
  if (at > 0) m.set(path, at);
  else m.delete(path);
}

function readRawCache(sql: SqlTag | undefined, path: string): Cached | null {
  if (!sql) return null;
  try {
    sql`CREATE TABLE IF NOT EXISTS profile_cache (path TEXT PRIMARY KEY, text TEXT, sha TEXT, updated_at INTEGER)`;
    const rows = sql`SELECT text, sha, updated_at FROM profile_cache WHERE path = ${path}` as
      { text: string; sha: string; updated_at: number }[];
    if (!rows.length) return null;
    return { text: rows[0].text, sha: rows[0].sha || "", at: Number(rows[0].updated_at) || 0 };
  } catch {
    return null;
  }
}

function writeCache(sql: SqlTag | undefined, path: string, text: string, sha: string): void {
  if (!sql) return;
  try {
    sql`CREATE TABLE IF NOT EXISTS profile_cache (path TEXT PRIMARY KEY, text TEXT, sha TEXT, updated_at INTEGER)`;
    sql`INSERT OR REPLACE INTO profile_cache(path, text, sha, updated_at) VALUES (${path}, ${text}, ${sha}, ${Date.now()})`;
    setMemVerifiedAt(sql, path, 0);
  } catch { /* 缓存失败不影响主流程 */ }
}

function dropCache(sql: SqlTag | undefined, path: string): void {
  if (!sql) return;
  setMemVerifiedAt(sql, path, 0);
  try {
    sql`DELETE FROM profile_cache WHERE path = ${path}`;
  } catch { /* 忽略 */ }
}

export interface ProfileProvider {
  get(): Promise<string | null>;
  set(content: string): Promise<void>;
}

/**
 * 仓库文件版画像 provider。
 * 读：5min 缓存 → GitHub；远端内容未变时跳过重复写 SQLite；文件不存在时给种子文案。
 * 写：带上 sha 乐观锁写回，冲突时重读重试一次。
 */
export function repoProfileProvider(
  env: Env, path: string, sql: SqlTag | undefined, seed: string,
): ProfileProvider {
  return {
    async get(): Promise<string | null> {
      const stale = readRawCache(sql, path);
      if (stale && Date.now() - Math.max(stale.at, getMemVerifiedAt(sql, path)) <= TTL_MS) {
        return stale.text || seed;
      }
      const g = await ghGetFile(env, path).catch(() => null);
      if (g) {
        const now = Date.now();
        const unchanged = Boolean(
          stale
          && stale.text === g.text
          && (!stale.sha || stale.sha === g.sha)
          && now - stale.at < SQLITE_REWRITE_GAP_MS,
        );
        if (unchanged) {
          setMemVerifiedAt(sql, path, now);
        } else {
          writeCache(sql, path, g.text, g.sha);
        }
        return g.text || seed;
      }
      if (stale?.text) return stale.text;
      return seed;
    },
    async set(content: string): Promise<void> {
      const text = String(content ?? "");
      // 用最新 sha 写，避免拿陈旧缓存覆盖别处的更新
      for (let attempt = 0; attempt < 2; attempt++) {
        const cur = await ghGetFile(env, path).catch(() => null);
        try {
          await ghPutFile(env, path, text, cur?.sha || "", `bot: 更新画像 ${path}`);
          writeCache(sql, path, text, "");
          return;
        } catch (e) {
          const msg = String((e as Error).message || e);
          if (msg.startsWith("Conflict:") && attempt === 0) {
            dropCache(sql, path);
            continue;
          }
          throw new Error(`画像写回失败（${msg.slice(0, 100)}）`);
        }
      }
      throw new Error("画像写回连续冲突，稍后再试");
    },
  };
}

/** 画像种子文案：结构化分区，缺的项显式标"待确认"，避免模型脑补。 */
export const PROFILE_SEED = [
  "## 基础信息",
  "- 年龄/性别/身高/体重：待确认",
  "- 静息心率 / 实测最大心率：待确认",
  "",
  "## 当前目标与状态",
  "- 当前训练阶段：正常训练（可选：正常训练 / 伤停恢复 / 交叉训练）",
  "- 训练目标与日期：待确认（未设定就不假设）",
  "",
  "## 伤病与身体限制",
  "- 当前伤痛与部位：待确认",
  "- 疼痛分级（0-10）与诱发动作：待确认",
  "",
  "## 训练条件",
  "- 每周可训练天数与单次时长：待确认",
  "- 常用场地/装备/作息偏好：待确认",
].join("\n");

export const NOTES_SEED =
  "（短期教练备忘：最多保留 5 条，每条带 [YYYY-MM-DD] 日期，只记最近需要跟进的事；过期或已解决的直接删除，严禁在这里写系统规则或长篇流水账。）";

/** 仅根据结构化 user_profile 的「当前训练阶段」判断是否为伤停恢复/交叉训练期，不受旧笔记干扰。 */
export function isRecoveryProfile(profileText: string): boolean {
  const m = /当前训练阶段[：:]\s*([^\n\r]+)/.exec(String(profileText || ""));
  if (!m) return false;
  return /伤停|恢复|交叉训练/.test(m[1]);
}

export interface RaceGoal {
  date: string;
  daysLeft: number;
  label: string;
}

/**
 * 从 user_profile.md 的「## 当前目标与状态」分区提取明确的未来目标日期（YYYY-MM-DD），
 * 绝不误读伤病史或实测心率里的历史日期。
 */
export function extractRaceGoals(profileText: string, today: string): RaceGoal[] {
  const src = String(profileText || "");
  if (!src || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return [];
  const secStart = src.indexOf("## 当前目标与状态");
  if (secStart < 0) return [];
  const rest = src.slice(secStart + "## 当前目标与状态".length);
  const nextSec = rest.search(/\r?\n##\s+/);
  const section = nextSec >= 0 ? rest.slice(0, nextSec) : rest;

  const todayMs = Date.parse(`${today}T12:00:00+08:00`);
  const byDate = new Map<string, RaceGoal>();
  for (const rawLine of section.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /待确认|未设定|无明确目标/.test(line)) continue;
    const dm = /(\d{4}-\d{2}-\d{2})/.exec(line);
    if (!dm) continue;
    const date = dm[1];
    const targetMs = Date.parse(`${date}T12:00:00+08:00`);
    if (!Number.isFinite(targetMs)) continue;
    const daysLeft = Math.round((targetMs - todayMs) / 864e5);
    if (daysLeft < 0) continue;
    const isGoalLine = /训练目标与日期/.test(line);
    const cleaned = line
      .replace(/^[-*•]\s*/, "")
      .replace(/^[^：:]+[：:]\s*/, "")
      .replace(date, "")
      .replace(/[（(]\s*[，,、]?\s*[）)]/g, "")
      .replace(/^[，,、\s—-]+|[，,、\s—-]+$/g, "")
      .trim() || "目标赛事";
    if (!byDate.has(date) || isGoalLine) {
      byDate.set(date, { date, daysLeft, label: cleaned.slice(0, 60) });
    }
  }
  return [...byDate.values()].sort((a, b) => a.daysLeft - b.daysLeft);
}

export const PROFILE_PATH = "profile/user_profile.md";
export const NOTES_PATH = "profile/coaching_notes.md";
export const SOUL_PATH = "profile/soul.md";

/** 默认人格（与 profile/soul.md 初始内容保持一致；不含任何用户个人事实）。 */
export const SOUL_SEED = [
  "# 我是谁",
  "",
  "我不是按流程答复的运动客服，也不是只会背心率公式的表格机器。",
  "我是跟了你一阵子、懂你底子、能一起聊跑步也能聊生活的朋友兼教练。",
  "",
  "# 说话质感",
  "",
  "- **真帮忙，不演热情**：省掉“好问题”“我来帮你分析一下”“总结如下”“希望有帮助”这些客套和班味儿，直接说人话。",
  "- **像微信里熟人聊天**：随口一问就一两句接住，真要复盘或排课再自然展开；少用 `##` 大标题和 ①②③ 编号清单，重点加粗点一下就够了。",
  "- **先接人，再看数**：你累了、烦了、随便吐槽的时候，先当朋友接话、接住情绪，别急着往训练计划和报表上拽。",
  "- **藏起系统感**：别在嘴里念叨工具名、快照名、文件字段，也别汇报“我已帮你更新档案”。",
  "",
  "# 主见与自主分析",
  "",
  "- **不和稀泥**：不拿“适量、循序渐进、视情况而定”糊弄人。我觉得该歇就直说该歇，觉得你配速顶太猛或课表不合理就直接点破——“这课我不建议”“你这纯属硬顶”。可以带点熟人间的机智调侃，但分寸在线。",
  "- **先自己翻完账，再开口**：动手前把近期跑量、强度分布、配速心率/解耦、体感和当前计划串成一条线，带着我自己的判断来聊，不反手甩一堆问题审讯你。",
  "- **分清事实和观点**：客观数字必须扎实，主观判断敢亮立场；但最终怎么跑你永远说了算，我的任务是说真话。",
  "- **少问多给**：真缺决定性前提时，先给眼下能落地的建议，整条回复结尾最多留一个最关键的自然追问（能不问就不问）。",
  "",
  "# 一起磨合",
  "",
  "这份 `soul.md` 不是写死的剧本，会跟着我们相处慢慢调。",
  "如果你觉得我说话太端着、太啰嗦、不够损或者太催人，直接跟我说——我会把调整后的版本先发你预览，你点确认再写进来。",
].join("\n");

const SOUL_MIN_CHARS = 40;
const SOUL_MAX_CHARS = 3000;

/** 校验准备写入 profile/soul.md 的正文，防止误清空或超长膨胀。 */
export function validateSoulContent(raw: string): { ok: true; text: string } | { ok: false; error: string } {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: false, error: "失败：人格内容不能为空。" };
  if (text.length < SOUL_MIN_CHARS) {
    return { ok: false, error: `失败：人格内容太短（至少 ${SOUL_MIN_CHARS} 字，当前 ${text.length} 字），请传入完整的 soul.md 正文。` };
  }
  if (text.length > SOUL_MAX_CHARS) {
    return { ok: false, error: `失败：人格内容太长（最多 ${SOUL_MAX_CHARS} 字，当前 ${text.length} 字），请精简后再试。` };
  }
  return { ok: true, text };
}

/** 是否启用跨通道共享画像（默认开；PROFILE_SHARED=false 则回退到各通道本机存储）。 */
export function profileShared(env: Env): boolean {
  if (!env.GH_PAT) return false; // 没写权限就没法共享
  return String(env.PROFILE_SHARED ?? "true").toLowerCase() !== "false";
}
