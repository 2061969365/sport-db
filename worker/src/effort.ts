// 动态思考档位（匹配 deepseek-v4.1-flash-free 的 4 档思考模式：off / low / high / max）：
// 实测结论（2026-12-12 抓 reasoning_content 轨迹）：
// - off：机械口令与纯单数字速查（约 25~45 token 精简中文思考，5~8s 秒回）；
// - low：常规问答、查明细、读图记账、提醒与改库确认（约 200~350 token，快且稳）；
// - high：训练建议、单场深度复盘、结构分析、伤病/疲劳判断、排计划（主动并行查单场解耦、文风自然）；
// - max：在线交互不自动启用（实测在 Step1 消耗 1000+ token 反复绕圈，复杂复盘易超 75s 且质量不高于 high）。

export type ReasoningEffort = "off" | "low" | "high" | "max";

const TRIVIAL_RE = /^(好|好的|行|嗯|收到|谢谢|感谢|明白|了解|确认|确认写入|确认删除|取消|算了|不用了|ok|okay|yes|no|hi|hello|你好|在吗|在不在|刷新|刷新一下|刷新数据|刷新一下数据|同步|同步一下|同步数据)[！!。.~～\s]*$/i;
const QUICK_STAT_RE = /^(本周|这周|上周|近7天|近30天|本月|这个月|今年|昨天|今天).{0,18}(跑了多少|多少公里|几次|总里程|配速多少|几号|星期几)[？?！!。.\s]*$/;
const CASUAL_VENT_RE = /累|疲|困|不想动|烦|躺平|摆烂|emo|难受/;
const TRAINING_INTENT_RE = /训练|跑|配速|心率|计划|课表|怎么|正常吗|伤|痛|疼|腰|膝|踝|脚|小腿|大腿|拉伤|复盘|分析|建议|比赛|间歇|阈值|目标|恢复|热身/;
const DEEP_RE = /计划|方案|提升|怎么练|怎么跑|怎么接|怎么安排|复盘|分析|为什么|正常吗|合理吗|行不行|能不能|不行|伤|痛|疼|腰|膝|酸|累|疲|状态|配速|心率|漂移|负荷|备赛|比赛|名次|成绩|课表|处方|对比|趋势|评估|建议|间歇|阈值|马拉松|耐力|目标|应该/;

/** 按最新一条用户消息决定推理档位（纯函数，便于测试）。 */
export function pickReasoningEffort(lastUserText: string, hasImage = false): ReasoningEffort {
  const t = String(lastUserText || "").trim();
  if (hasImage) return "low";
  if (!t || TRIVIAL_RE.test(t)) return "off";
  if (QUICK_STAT_RE.test(t) && !DEEP_RE.test(t)) return "off";
  if (t.length < 30 && CASUAL_VENT_RE.test(t) && !TRAINING_INTENT_RE.test(t)) return "low";
  if (t.length >= 45 || DEEP_RE.test(t)) return "high";
  return "low";
}
