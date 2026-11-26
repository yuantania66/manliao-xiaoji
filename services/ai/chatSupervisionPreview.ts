import { createChatSupervisor } from "./chatSupervision";
import type { ChatSupervisionLimits } from "./chatSupervisedPublication";

const limits = {
  totalMs: 18_000,
  classificationMs: 5_000,
  requestMs: 8_000,
  reviewMs: 5_000,
  transientRetries: 1,
} satisfies ChatSupervisionLimits;

export const chatSupervisionWaitMs = () => {
  const appProduction = process.env.APP_ENV === "production";
  const nodeProduction = process.env.NODE_ENV === "production";
  const enabled = appProduction || nodeProduction
    ? appProduction && nodeProduction && process.env.CHAT_SUPERVISION_ENABLED === "true"
    : process.env.CHAT_SUPERVISION_PREVIEW === "true";
  return enabled ? 22_000 : undefined;
};

export const startChatSupervision = () => {
  if (!chatSupervisionWaitMs()) return undefined;
  const turnDeadlineAt = performance.now() + limits.totalMs;
  const signal = AbortSignal.timeout(limits.totalMs);
  return {
    options: { supervisor: createChatSupervisor(), limits, turnDeadlineAt },
    get signal() { return performance.now() >= turnDeadlineAt ? AbortSignal.abort() : signal; },
  };
};
