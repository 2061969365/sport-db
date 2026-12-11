// 动态思考档位：简单问数/确认用 low，图片用 medium，排计划/深度复盘/伤病用 high。
// 避免每句闲聊都跑 high 推理拖慢体感，同时保留复杂教练判断的深度。

export type ReasoningEffort = "low" | "medium" | "high";

const DEEP_RE = /计划|方案|提升|怎么练|怎么跑|复盘|分析|为什么|伤|痛|疼|腰|膝|配速|心率|漂移|负荷|备赛|课表|处方|对比|趋势|评估|建议|间歇|阈值|马拉松|耐力/;

/** 按最新一条用户消息决定推理档位（纯函数，便于测试）。 */
export function pickReasoningEffort(lastUserText: string, hasImage = false): ReasoningEffort {
  const t = String(lastUserText || "").trim();
  if (hasImage) return "medium";
  if (!t) return "low";
  if (t.length >= 60 || DEEP_RE.test(t)) return "high";
  if (t.length <= 18) return "low";
  return "medium";
}
