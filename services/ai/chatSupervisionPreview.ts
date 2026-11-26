import { createChatSupervisor } from "./chatSupervision";
import type { ChatSupervisionLimits } from "./chatSupervisedPublication";

const limits = {
  totalMs: 18_000,
  classificationMs: 5_000,
  requestMs: 8_000,
  reviewMs: 5_000,
  transientRetries: 1,
} satisfies ChatSupervisionLimits;

export const chatPreviewWaitMs = () => process.env.CHAT_SUPERVISION_PREVIEW === "true" &&
  process.env.NODE_ENV !== "production" && process.env.APP_ENV !== "production" ? 22_000 : undefined;

export const startChatSupervisionPreview = () => {
  if (!chatPreviewWaitMs()) return undefined;
  const turnDeadlineAt = performance.now() + limits.totalMs;
  const signal = AbortSignal.timeout(limits.totalMs);
  return {
    options: { supervisor: createChatSupervisor(), limits, turnDeadlineAt },
    get signal() { return performance.now() >= turnDeadlineAt ? AbortSignal.abort() : signal; },
  };
};
