import { prisma } from "@/lib/prisma";
import { timeChatStage } from "@/services/ai/chatStageTiming";
import { callStagingWelcomeModel } from "@/services/ai/modelProvider";

const dayparts = [
  ["凌晨", "夜深了。", "嗨，夜里好。"],
  ["上午", "早上好。", "嗨，早。"],
  ["下午", "下午好。", "嗨。"],
  ["晚上", "晚上好。", "晚上好呀。"],
] as const;

const continuations = [
  "想说点什么，都可以。",
  "从你想说的地方开始就好。",
  "有话想说的话，我在听。",
  "你可以照自己的节奏来。",
  "想聊几句，或先坐一会儿，都好。",
  "随便从一句开始就好。",
  "今天想先说些什么呢？",
  "想起什么，就从那里说吧。",
] as const;

const requests = new Map<string, { expiresAt: number; result: Promise<string | null> }>();
const recentByUser = new Map<string, string[]>();
const requestTtlMs = 15 * 60 * 1000;
const maxRequests = 128;
const maxRecentUsers = 16;

const localTime = (timestamp: number, utcOffsetMinutes: number) =>
  new Date(timestamp + utcOffsetMinutes * 60_000);

function decodeSelection(text: string): number | null {
  const id = text.trim();
  return /^\d{1,2}$/.test(id) ? Number(id) : null;
}

async function selectWelcome(userId: string, now: number, utcOffsetMinutes: number) {
  const latest = await prisma.chatMessage.findFirst({
    where: { userId, role: "USER", status: { not: "BLOCKED" }, contentDeletedAt: null },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const localNow = localTime(now, utcOffsetMinutes);
  const hour = localNow.getUTCHours();
  const [part, ...openers] = dayparts[hour < 5 ? 0 : hour < 12 ? 1 : hour < 18 ? 2 : 3];
  const previousVisit = !latest ? "首次使用聊天" :
    localTime(latest.createdAt.getTime(), utcOffsetMinutes).toISOString().slice(0, 10) ===
      localNow.toISOString().slice(0, 10) ? "今天已聊过" : "隔天回访";
  const greetings = [
    ...(!latest ? ["嗨，我是小慢。"] : ["又见面了。"]),
    ...openers,
  ].flatMap(opening => continuations.map(continuation => opening + continuation));
  const recent = recentByUser.get(userId) ?? [];
  const choices = greetings.map((text, id) => ({ id, text })).filter(choice => !recent.includes(choice.text));
  if (!choices.length) return null;

  // The welcome is display-only. The model chooses a reviewed line; free-form
  // output, account identifiers and saved conversation text stay off this path.
  const selection = await timeChatStage("startup_welcome", () => callStagingWelcomeModel([
    { role: "developer", content: "挑一句简短、自然的聊天开场。结合现在的时段与是否初次聊天，只输出选中的数字编号。" },
    { role: "user", content: JSON.stringify({ 时段: part, 情况: previousVisit, 候选: choices }) },
  ]));
  const id = decodeSelection(selection.text);
  const text = choices.find(choice => choice.id === id)?.text ?? null;
  if (text) {
    const updated = recentByUser.get(userId) ?? [];
    if (updated.includes(text)) return null;
    if (recentByUser.size >= maxRecentUsers && !recentByUser.has(userId)) {
      const oldest = recentByUser.keys().next().value;
      if (oldest !== undefined) recentByUser.delete(oldest);
    }
    recentByUser.set(userId, [text, ...updated].slice(0, 5));
  }
  return text;
}

export function prepareColdLaunchWelcome(userId: string, launchId: string, utcOffsetMinutes: number) {
  const now = Date.now();
  const key = JSON.stringify([userId, launchId]);
  for (const [existingKey, entry] of requests) {
    if (entry.expiresAt <= now) requests.delete(existingKey);
  }
  const cached = requests.get(key);
  if (cached) return cached.result;
  if (requests.size >= maxRequests) return Promise.resolve(null);

  const result = selectWelcome(userId, now, utcOffsetMinutes).catch(() => null);
  requests.set(key, { expiresAt: now + requestTtlMs, result });
  return result;
}
