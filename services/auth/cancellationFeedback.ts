import { randomUUID } from "node:crypto";

const features = [
  "小记", "慢慢说", "聊天", "壁纸", "小笺", "日历", "微信登录", "游客模式",
  "头像", "昵称", "相册", "上传图片", "成长动效", "意见反馈", "账号注销", "小记观察",
];
const feature = `(?:${features.join("|")})`;
const condition = "(?:(?:弱网|断网|离线|网络不好)时)?";
const action = "(?:保存|发送|打开|搜索|加载|上传|下载|分享|删除|返回|显示|重试|切换|同步|授权|登录)?";
const outcome = "(?:没有结果|没有提示|没有反应|失败|不成功|不显示|找不到|丢失|重复了|不见了|很慢|太慢|卡住了|无法使用|打不开|提示不清楚)";
const safeIssue = new RegExp(`^${condition}${feature}${action}(?:时|后)?${outcome}$`, "u");
const safeSuggestion = new RegExp(`^(?:建议|希望)${feature}(?:能|可以)?(?:支持导出|支持备份|增加提示|增加重试|显示进度|保留草稿)$`, "u");
const safeConsequence = /^(?:我)?(?:以为内容丢了|以为没有保存|以为没发出去|没有继续使用|所以不用了|所以没再用|只好重试|放弃了这次操作)$/u;
const allowedTypes = new Set(["使用问题", "功能建议", "其他"]);

export const anonymizeCancellationFeedback = ({ type, content }: { type: string; content: string }) => {
  const clauses = content.normalize("NFKC").split(/[，,。；;！!？?\r\n]+/u).map(part => part.trim());
  const isProductClause = (part: string) => safeIssue.test(part) || safeSuggestion.test(part);
  const area = features.find(name => clauses.some(part => part.includes(name)));
  const normalizedType = allowedTypes.has(type) ? type : "其他";
  const hasSafeDetail = clauses.some(isProductClause);
  // Keep open-ended text out of anonymous records. Retain only bounded product-only clauses or fixed labels.
  const preserved = hasSafeDetail ? clauses.filter(part => isProductClause(part) || safeConsequence.test(part)).slice(0, 4).join("，") : "";
  const summary = preserved ? `${preserved}。` : area ? `${area}相关${normalizedType === "功能建议" ? "建议" : "反馈"}` :
    allowedTypes.has(type) ? `${normalizedType}（正文已移除）` : null;
  if (!summary) return null;
  return { id: randomUUID(), type: normalizedType, content: summary, createdAt: new Date(0) };
};
