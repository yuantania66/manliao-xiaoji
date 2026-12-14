import { AsyncLocalStorage } from "node:async_hooks";
/** Content-free staging diagnostics. No conversation/account/request identifiers. */
const STAGES = new Set([
  "safety_triage", "turn_interpretation", "purpose_authority", "helping_boundary",
  "response_enforcement", "response_generation", "semantic_validation", "understanding_extract", "rag_context", "memory_merge",
  "episode_retrieval", "reviewed_reply", "understanding_write", "hypothesis_update",
  "experience_extract", "memory_load", "startup_welcome",
] as const);
export type ChatTimingStage = typeof STAGES extends Set<infer T> ? T : never;

export async function timeChatStage<T>(stage: ChatTimingStage, operation: () => Promise<T>): Promise<T> {
  const enabled = process.env.STAGING_MODEL_BUDGET_MODE === "first-trial-20cny-29-v1" && STAGES.has(stage);
  if (!enabled) return operation();
  const start = performance.now();
  try {
    return await stageContext.run(stage, operation);
  } finally {
    // Observability must never change the outcome, including when a log sink fails.
    try {
      console.info("CHAT_STAGE_TIMING", JSON.stringify({ stage, durationMs: Math.max(0, Math.round(performance.now() - start)) }));
    } catch { /* Preserve the original result/error. */ }
  }
}

// Context carries only a fixed stage and numeric observations, never request data.
const stageContext = new AsyncLocalStorage<ChatTimingStage>();
const repairContext = new AsyncLocalStorage<boolean>();
type ModelNumbers = { queueWaitMs: number; providerMs: number; providerCallCount: number; headersMs: number | null; bodyReadMs: number | null; jsonParseMs: number | null; cachedTokens: number | null };
const modelContext = new AsyncLocalStorage<ModelNumbers>();
const timingEnabled = () => process.env.STAGING_MODEL_BUDGET_MODE === "first-trial-20cny-29-v1";
const milliseconds = (value: number) => Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

export async function observeModelCall<T>(operation: () => Promise<T>): Promise<T> {
  if (!timingEnabled()) return operation();
  const stage = stageContext.getStore();
  const metrics: ModelNumbers = { queueWaitMs: 0, providerMs: 0, providerCallCount: 0, headersMs: null, bodyReadMs: null, jsonParseMs: null, cachedTokens: null };
  const start = performance.now();
  let succeeded = 0;
  try {
    const value = await modelContext.run(metrics, operation);
    succeeded = 1;
    return value;
  } finally {
    try {
      console.info("CHAT_MODEL_TIMING", JSON.stringify({
        stage: stage && STAGES.has(stage) ? stage : "unscoped",
        queueWaitMs: milliseconds(metrics.queueWaitMs), providerMs: milliseconds(metrics.providerMs),
        totalMs: milliseconds(performance.now() - start), callCount: 1,
        providerCallCount: metrics.providerCallCount, repairCallCount: repairContext.getStore() ? 1 : 0,
        headersMs: metrics.headersMs, bodyReadMs: metrics.bodyReadMs, jsonParseMs: metrics.jsonParseMs, cachedTokens: metrics.cachedTokens,
        succeeded,
      }));
    } catch { /* Diagnostics cannot change return, failure, settlement or lock release. */ }
  }
}

/** Only the flight acquisition loop, excluding reservation and provider work. */
export function observeQueueWait(durationMs: number) {
  const metrics = modelContext.getStore();
  if (metrics && Number.isFinite(durationMs) && durationMs >= 0) metrics.queueWaitMs += durationMs;
}

/** Transport helper: request + response read/parse, excluding settlement/projection. */
export async function observeProvider<T>(operation: () => Promise<T>): Promise<T> {
  const metrics = modelContext.getStore();
  if (!metrics) return operation();
  metrics.providerCallCount += 1;
  const start = performance.now();
  try { return await operation(); }
  finally { metrics.providerMs += Math.max(0, performance.now() - start); }
}

/** Marks only the existing schema/evidence repair, not a new retry policy. */
export function observeModelRepair<T>(operation: () => Promise<T>): Promise<T> {
  return repairContext.run(true, operation);
}

/** Fixed numeric observations only. Null means unavailable, never assumed zero. */
export function observeResponsePart(kind: "headersMs" | "bodyReadMs" | "jsonParseMs", duration: number) {
  try {
    const metrics = modelContext.getStore();
    if (metrics && Number.isFinite(duration) && duration >= 0) metrics[kind] = milliseconds(duration);
  } catch { /* Diagnostics must not change body/parse outcomes. */ }
}
export function observeCachedTokens(cached: unknown, input: unknown) {
  try {
    const metrics = modelContext.getStore();
    if (!metrics) return;
    metrics.cachedTokens = Number.isSafeInteger(cached) && Number.isSafeInteger(input) &&
      (cached as number) >= 0 && (input as number) >= (cached as number) ? cached as number : null;
  } catch { /* Diagnostics must not change validation or settlement. */ }
}
