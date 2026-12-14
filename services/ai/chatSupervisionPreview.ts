import { STAGING_MEDIA_ISOLATION_ID } from "@/lib/staging-media-isolation";
import { assertStagingOwnerConfiguration, stagingOwnerAccessEnabled } from "@/lib/staging-owner-access";
import { createChatSupervisor } from "./chatSupervision";
import type { ChatSupervisionLimits } from "./chatSupervisedPublication";
import { STAGING_BUDGET_MODE } from "./stagingModelBudget";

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

// Only the existing owner-only trial uses this shared model queue for live replies.
export const stagingChatReplyPriorityEnabled = () => {
  if (
    process.env.APP_ENV !== "production" ||
    process.env.NODE_ENV !== "production" ||
    process.env.STAGING_MEDIA_ISOLATION_ID !== STAGING_MEDIA_ISOLATION_ID ||
    process.env.STAGING_MODEL_BUDGET_MODE !== STAGING_BUDGET_MODE ||
    process.env.STAGING_MODEL_BUDGET_TRIAL_ENABLED !== "1" ||
    !stagingOwnerAccessEnabled() ||
    !chatSupervisionWaitMs()
  ) return false;
  try {
    assertStagingOwnerConfiguration();
    return true;
  } catch {
    return false;
  }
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
