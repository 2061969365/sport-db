// 动态思考档位：
// - 只对纯机械短口令（确认/取消/刷新/打招呼）用 low，快速响应；
// - 涉及分析、计划、伤病、状态判断或任何需要教练动脑的问题都用 high；
// - 其余常规问答与读图用 medium，避免把短提问变笨。

export type ReasoningEffort = "low" | "medium" | "high";

const TRIVIAL_RE = /^(好|好的|行|嗯|收到|谢谢|感谢|明白|了解|确认|确认写入|确认删除|取消|算了|不用了|ok|okay|yes|no|hi|hello|你好|在吗|在不在|刷新|刷新一下|刷新数据|刷新一下数据|同步|同步一下|同步数据)[！!。.~～\s]*$/i;
const DEEP_RE = /计划|方案|提升|怎么练|怎么跑|怎么接|复盘|分析|为什么|正常吗|合理吗|行不行|能不能|伤|痛|疼|腰|膝|酸|累|疲|状态|配速|心率|漂移|负荷|备赛|课表|处方|对比|趋势|评估|建议|间歇|阈值|马拉松|耐力|目标|应该/;

/** 按最新一条用户消息决定推理档位（纯函数，便于测试）。 */
export function pickReasoningEffort(lastUserText: string, hasImage = false): ReasoningEffort {
  const t = String(lastUserText || "").trim();
  if (hasImage) return "medium";
  if (!t || TRIVIAL_RE.test(t)) return "low";
  if (t.length >= 45 || DEEP_RE.test(t)) return "high";
  return "medium";
}
