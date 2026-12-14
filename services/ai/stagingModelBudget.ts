import { AppError } from "@/lib/errors";
import { STAGING_MEDIA_ISOLATION_ID } from "@/lib/staging-media-isolation";
import { assertStagingOwnerConfiguration, stagingOwnerAccessEnabled } from "@/lib/staging-owner-access";
import { StagingBudgetError, settleBudget, withBudgetReservation, withWelcomeBudgetReservation } from "./stagingBudgetLedger";

export const STAGING_BUDGET_DIRECTORY = "/var/www/manliaoxiaoji-staging/shared/first-wechat-trial-budget";
export const STAGING_BUDGET_LEDGER = `${STAGING_BUDGET_DIRECTORY}/ledger.json`;
// Legacy deployment identity, not the current request limit. Keep media/owner guards aligned.
export const STAGING_BUDGET_MODE = "first-trial-20cny-29-v1";
export const STAGING_OUTPUT_TOKEN_LIMIT = 4096;

// Official Beijing pricing and API limits checked 2026-12-07 13:46:45 UTC. No discount,
// cache credit, free allowance, character estimate or different tokenizer is used.
// validUntil is our re-verification cutoff, not a supplier price guarantee.
// https://help.aliyun.com/zh/model-studio/model-pricing
// https://help.aliyun.com/zh/model-studio/qwen3-7-max
// https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions
export const STAGING_VERIFIED_PRICE = Object.freeze({
  models: ["qwen3.7-max", "qwen3.7-max-2026-05-20"] as readonly string[],
  endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  inputMicroCnyPerToken: 12,
  outputMicroCnyPerToken: 36,
  inputTokenUpperBound: 991808,
  outputTokenTolerance: 10,
  validUntil: "2026-12-14T13:46:45.000Z",
});

// Beijing pay-as-you-go Flash snapshot and equivalent alias, verified on
// 2026-12-08. Keep this model restricted to the dedicated welcome transport.
// https://help.aliyun.com/zh/model-studio/qwen3-7-flash
export const STAGING_WELCOME_MODEL = "qwen3.7-flash-2026-07-15";
export const STAGING_WELCOME_OUTPUT_LIMIT = 64;
const welcomeModelIds = [STAGING_WELCOME_MODEL, "qwen3.7-flash"] as readonly string[];
const welcomeInputLimit = 991_808;
const welcomeValidUntil = "2026-12-14T13:46:45.000Z";

// Unit rates here are in tenths of a micro-CNY. Use conservative decimal
// tier boundaries and no free quota, cache discount, or price rounding down.
const welcomeCharge = (input: number, output: number) => {
  const [inputRate, outputRate] = input <= 32_000 ? [2, 8] : input <= 256_000 ? [6, 24] : [12, 48];
  return Math.ceil((input * inputRate + output * outputRate) / 10);
};

export const isStagingWelcomeResponseModel = (model: unknown) =>
  typeof model === "string" && welcomeModelIds.includes(model);

const denied = (reason: string) => new AppError(
  "AI_GENERATION_FAILED",
  "测试模型费用保护已阻止发送，请由管理员核对预算和计费上界。",
  403,
  { budgetGuard: reason },
);

export const stagingModelBudgetEnabled = stagingOwnerAccessEnabled;

export const stagingBudgetUpperCost = ({
  provider,
  model,
  baseUrl,
  now = Date.now(),
}: { provider: string; model: string; baseUrl: string; now?: number }) => {
  const price = STAGING_VERIFIED_PRICE;
  if (!Number.isFinite(now) || now >= Date.parse(price.validUntil)) throw denied("PRICE_NOT_CURRENT");
  if (provider !== "qwen" || !price.models.includes(model) || baseUrl !== price.endpoint) {
    throw denied("UNVERIFIED_PROVIDER_MODEL_OR_ENDPOINT");
  }
  // Reserve the verified whole-model bound; actual trusted usage releases
  // the unused amount. No unverified smaller input estimate is substituted.
  return price.inputTokenUpperBound * price.inputMicroCnyPerToken +
    (STAGING_OUTPUT_TOKEN_LIMIT + price.outputTokenTolerance) * price.outputMicroCnyPerToken;
};

export const withStagingModelCall = async <T>(input: {
  provider: string;
  model: string;
  baseUrl: string;
}, execute: (reservationId: string) => Promise<T>, signal?: AbortSignal): Promise<T> => {
  const verifyDispatchAllowance = () => {
    if (process.env.STAGING_MODEL_BUDGET_MODE !== STAGING_BUDGET_MODE) throw denied("CONFIGURATION_REQUIRED");
    if (process.env.STAGING_MODEL_BUDGET_TRIAL_ENABLED !== "1") throw denied("TRIAL_NOT_STARTED");
    return stagingBudgetUpperCost(input);
  };
  const upperMicroCny = verifyDispatchAllowance();
  try {
    // Recheck after waiting and durably reserving, before transport can run.
    return await withBudgetReservation(STAGING_BUDGET_LEDGER, upperMicroCny, execute, undefined, signal, verifyDispatchAllowance);
  } catch (error) {
    if (error instanceof StagingBudgetError) throw denied(error.code);
    throw error;
  }
};

export const settleStagingModelCall = async (
  reservationId: string,
  inputTokens: number | undefined,
  outputTokens: number | undefined,
  totalTokens: unknown,
) => {
  const price = STAGING_VERIFIED_PRICE;
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens) ||
      inputTokens! < 0 || outputTokens! < 0 ||
      inputTokens! > price.inputTokenUpperBound ||
      outputTokens! > STAGING_OUTPUT_TOKEN_LIMIT + price.outputTokenTolerance ||
      totalTokens !== inputTokens! + outputTokens!) {
    throw denied("UNKNOWN_USAGE_RESERVATION_RETAINED");
  }
  try {
    await settleBudget(STAGING_BUDGET_LEDGER, reservationId,
      inputTokens! * price.inputMicroCnyPerToken + outputTokens! * price.outputMicroCnyPerToken);
  } catch {
    throw denied("SETTLEMENT_FAILED_RESERVATION_RETAINED");
  }
};

export const withStagingWelcomeModelCall = async <T>(input: {
  provider: string;
  model: string;
  baseUrl: string;
}, execute: (reservationId: string) => Promise<T>): Promise<T> => {
  const verify = () => {
    if (!stagingOwnerAccessEnabled() || process.env.APP_ENV !== "production" || process.env.NODE_ENV !== "production" ||
        process.env.STAGING_MEDIA_ISOLATION_ID !== STAGING_MEDIA_ISOLATION_ID || process.env.CHAT_SUPERVISION_ENABLED !== "true" ||
        process.env.STAGING_MODEL_BUDGET_MODE !== STAGING_BUDGET_MODE) throw denied("CONFIGURATION_REQUIRED");
    assertStagingOwnerConfiguration();
    if (process.env.STAGING_MODEL_BUDGET_TRIAL_ENABLED !== "1") throw denied("TRIAL_NOT_STARTED");
    const now = Date.now();
    if (!Number.isFinite(now) || now >= Date.parse(welcomeValidUntil)) throw denied("PRICE_NOT_CURRENT");
    if (input.provider !== "qwen" || input.model !== STAGING_WELCOME_MODEL || input.baseUrl !== STAGING_VERIFIED_PRICE.endpoint) {
      throw denied("UNVERIFIED_PROVIDER_MODEL_OR_ENDPOINT");
    }
    return stagingBudgetUpperCost({ ...input, model: STAGING_VERIFIED_PRICE.models[0], now });
  };
  const chatHeadroom = verify();
  try {
    return await withWelcomeBudgetReservation(STAGING_BUDGET_LEDGER,
      welcomeCharge(welcomeInputLimit, STAGING_WELCOME_OUTPUT_LIMIT + STAGING_VERIFIED_PRICE.outputTokenTolerance),
      chatHeadroom, execute, verify);
  } catch (error) {
    if (error instanceof StagingBudgetError) throw denied(error.code);
    throw error;
  }
};

export const settleStagingWelcomeModelCall = async (
  reservationId: string, inputTokens: number | undefined, outputTokens: number | undefined, totalTokens: unknown,
) => {
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens) ||
      inputTokens! < 0 || inputTokens! > welcomeInputLimit || outputTokens! < 0 ||
      outputTokens! > STAGING_WELCOME_OUTPUT_LIMIT + STAGING_VERIFIED_PRICE.outputTokenTolerance ||
      totalTokens !== inputTokens! + outputTokens!) {
    throw denied("UNKNOWN_USAGE_RESERVATION_RETAINED");
  }
  try {
    await settleBudget(STAGING_BUDGET_LEDGER, reservationId, welcomeCharge(inputTokens!, outputTokens!));
  } catch {
    throw denied("SETTLEMENT_FAILED_RESERVATION_RETAINED");
  }
};
