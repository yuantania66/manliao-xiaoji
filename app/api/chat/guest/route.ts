import { NextRequest } from "next/server";

import { failFromError, ok } from "@/lib/api-response";
import { AppError } from "@/lib/errors";
import { getGuestSessionManager, guestNoStore, readGuestJson, usesGuestSession } from "@/lib/guest-session";
import { assertStagingPublicAccessAllowed } from "@/lib/staging-owner-access";
import { requireNonEmptyString } from "@/lib/validation";
import {
  activeHandoff,
  buildCommittedResponseMove,
  buildResponsePlanAssistantMoveEnvelope,
  buildSafetyAssistantMoveEnvelope,
  parseCommittedAssistantMoveEnvelope,
} from "@/conversation-os";
import { createChatReply } from "@/services/ai/chatOrchestrationService";
import { isCommittedRecoveredOrdinaryReply, isExecutionPublishable, toUserSafeExecutionStatus } from "@/services/ai/chatExecutionLifecycle";
import { selectChatFailureSupport } from "@/services/ai/chatFailureSupport";
import { startChatSupervision } from "@/services/ai/chatSupervisionPreview";
import { AiConversationMessage, AiJudgeResult } from "@/services/ai/types";

type GuestRateLimitRecord = {
  date: string;
  count: number;
};

type GuestRateLimitGlobal = typeof globalThis & {
  __manliaoGuestAiRateLimit?: Map<string, GuestRateLimitRecord>;
  __manliaoGuestTurnExecutions?: Map<string, Promise<Record<string, unknown>>>;
};

const getGuestIpDailyLimit = () => {
  const value = Number(process.env.GUEST_AI_IP_DAILY_LIMIT ?? "20");
  return Number.isFinite(value) && value > 0 ? value : 20;
};

const getDateKey = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

const getRateLimitStore = () => {
  const storeGlobal = globalThis as GuestRateLimitGlobal;
  if (!storeGlobal.__manliaoGuestAiRateLimit) {
    storeGlobal.__manliaoGuestAiRateLimit = new Map();
  }
  return storeGlobal.__manliaoGuestAiRateLimit;
};

const getGuestTurnExecutionStore = () => {
  const storeGlobal = globalThis as GuestRateLimitGlobal;
  if (!storeGlobal.__manliaoGuestTurnExecutions) {
    storeGlobal.__manliaoGuestTurnExecutions = new Map();
  }
  return storeGlobal.__manliaoGuestTurnExecutions;
};

const getClientIp = (request: NextRequest) => {
  const forwardedFor = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return (
    forwardedFor ||
    request.headers.get("x-real-ip")?.trim() ||
    request.headers.get("cf-connecting-ip")?.trim() ||
    "unknown"
  );
};

const assertGuestIpLimit = (request: NextRequest) => {
  const ip = getClientIp(request);
  const date = getDateKey();
  const store = getRateLimitStore();
  const current = store.get(ip);
  const record = current?.date === date ? current : { date, count: 0 };

  if (record.count >= getGuestIpDailyLimit()) {
    throw new AppError("RATE_LIMITED", "游客体验暂时繁忙，请登录后继续慢慢说", 429);
  }

  store.set(ip, record);
  return { ip, record };
};

const incrementGuestIpUsage = (ip: string) => {
  const date = getDateKey();
  const store = getRateLimitStore();
  const current = store.get(ip);
  const record = current?.date === date ? current : { date, count: 0 };
  record.count += 1;
  store.set(ip, record);
};

const normalizeRecentMessages = (value: unknown): AiConversationMessage[] => {
  if (!Array.isArray(value)) return [];

  return value
    .slice(-24)
    .flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const record = item as Record<string, unknown>;
      const role = record.role;
      const id = record.id;
      const content = record.content;
      const promptVersion = record.promptVersion;
      const aiGenerationId = record.aiGenerationId;
      const createdAt = record.createdAt;
      const status = record.status;
      const unverifiedInteraction = role === "assistant" && record.unverifiedInteraction === true;
      const parsedEnvelope = parseCommittedAssistantMoveEnvelope(
        record.interactionMoveEnvelope
      );
      if (role !== "user" && role !== "assistant" && role !== "system") return [];
      if (typeof content !== "string" || !content.trim()) return [];
      if (role === "system" || status === "blocked") return [];
      return [
        {
          id: typeof id === "string" ? id : undefined,
          role,
          content: content.trim().slice(0, 2000),
          promptVersion: typeof promptVersion === "string" ? promptVersion : null,
          aiGenerationId: typeof aiGenerationId === "string" ? aiGenerationId : null,
          createdAt: typeof createdAt === "string" ? createdAt : undefined,
          status: status === "saved" || status === "rewritten" || status === "fallback"
            ? status
            : undefined,
          interactionMoveEnvelope:
            !unverifiedInteraction && parsedEnvelope.status === "valid" ? parsedEnvelope.envelope : undefined,
          ...(unverifiedInteraction ? { committedAssistantMove: null } : {}),
        },
      ];
    });
};

const serializeJudge = (judge: AiJudgeResult & { judgeModel: string }) => ({
  passed: judge.passed,
  riskLevel: judge.riskLevel,
  issues: judge.issues,
  rewriteRequired: judge.rewriteRequired,
  reason: judge.reason,
});

const canReturnDebugTrace = () =>
  process.env.NODE_ENV !== "production" || process.env.AI_DEBUG_TRACE === "true";

const shouldIncludeDebugTrace = (request: NextRequest, body: Record<string, unknown>) =>
  canReturnDebugTrace() &&
  (body.debugTrace === true ||
    request.headers.get("x-ai-debug-trace") === "1" ||
    request.nextUrl.searchParams.get("debugAi") === "1");

export async function POST(request: NextRequest) {
  try {
    assertStagingPublicAccessAllowed();
    const body = await readGuestJson(request);
    const managed = usesGuestSession(request, body);
    const content = requireNonEmptyString(body.content, "content", 2000);
    const suppliedTurnId = typeof body.turnId === "string" ? body.turnId.trim() : "";
    const turnId = managed || /^[a-zA-Z0-9:_-]{8,160}$/.test(suppliedTurnId)
      ? suppliedTurnId
      : `guest-turn-${crypto.randomUUID()}`;
    const recentMessages = normalizeRecentMessages(body.recentMessages);
    const includeDebugTrace = shouldIncludeDebugTrace(request, body);

    const executeReply = async (conversationId: string, retrying: boolean, legacyIp?: string) => {
      const createdAt = new Date().toISOString();
      const supervision = managed ? startChatSupervision() : undefined;
      const reply = await createChatReply({
        conversationId,
        currentTurnId: turnId,
        retrying,
        userMessage: content,
        recentMessages,
        includeDebugTrace,
        supervision: supervision?.options,
      });
      if (legacyIp !== undefined) incrementGuestIpUsage(legacyIp);
      const publicationOnly = Boolean(reply.execution.publication);
      const debugTrace = publicationOnly ? undefined : reply.debugTrace;
      if (!isExecutionPublishable(reply.execution, reply.generation.text) ||
          (publicationOnly && (reply.execution.conversationId !== conversationId || reply.execution.turnId !== turnId))) {
        if (includeDebugTrace && !publicationOnly) {
          console.error("guest chat execution failed", {
            phase: reply.execution.phase,
            failure: reply.execution.failure,
            validationFailures: reply.controlTrace?.validation.flatMap(
              (validation) => validation.failureReasons
            ),
          });
        }
        const status = toUserSafeExecutionStatus(reply.execution);
        const support = managed && publicationOnly && reply.execution.conversationId === conversationId && reply.execution.turnId === turnId
          ? selectChatFailureSupport(reply.execution, { currentTurnId: turnId, currentUserMessage: content, recentMessages })
          : null;
        if (support) return {
          status: "failed",
          systemStatus: { ...status, message: support.message, retryable: false, supportFromAssistant: true },
          systemMessage: {
            id: `guest-chat-support:${turnId}`, role: "system", content: support.message,
            createdAt: new Date().toISOString(), supportFromAssistant: true,
          },
        };
        return {
          status: "failed",
          systemStatus: publicationOnly ? { ...status, message: "这次回复没有完成。", retryable: false } : status,
          debugTrace,
        };
      }
      const assistantMoveId = `guest-ai-${turnId}`;
      const committedMove = publicationOnly ? null : buildCommittedResponseMove({
        plan: reply.controlTrace?.responsePlan,
        replyText: reply.generation.text,
        sourceUserTurnId: turnId,
        planId: reply.execution.planId,
        requestId: reply.execution.requestId,
      });
      const adjacentAssistantId = recentMessages.at(-1)?.id;
      const interactionMoveEnvelope = !committedMove ? null : reply.finalSource === "safety"
        ? adjacentAssistantId && activeHandoff(
            adjacentAssistantId,
            turnId,
            [...recentMessages, { id: turnId, role: "user", content }]
          )
          ? buildSafetyAssistantMoveEnvelope({
              assistantMoveId,
              safetyTraceId: reply.execution.requestId,
              sourceUserTurnId: turnId,
              committedMove,
              sourceAssistantMoveId: adjacentAssistantId,
            })
          : null
        : buildResponsePlanAssistantMoveEnvelope({
            assistantMoveId,
            planId: reply.execution.planId,
            sourceUserTurnId: turnId,
            committedMove,
            handoffCommitEvidence: reply.controlTrace
              ? {
                  executionPhase: "VALIDATED",
                  finalAttemptPhase: reply.execution.attempts.at(-1)?.phase ?? null,
                  executionPlanId: reply.execution.planId,
                  executionTurnId: reply.execution.turnId,
                  responsePlan: reply.controlTrace.responsePlan,
                  finalValidation: reply.execution.attempts.at(-1)?.validation ?? null,
                }
              : null,
          });
      const committedExecution = {
        ...reply.execution,
        phase: "COMMITTED" as const,
        transitions: [
          ...reply.execution.transitions,
          {
            phase: "COMMITTED" as const,
            reason: publicationOnly ? "Authorized guest reply committed without interaction claims." :
              "Validated guest reply committed to the client-scoped conversation event stream.",
          },
        ],
        committedMessageId: assistantMoveId,
        ...(interactionMoveEnvelope ? { interactionMoveEnvelope } : {}),
      };
      const winningAttempt = committedExecution.attempts.at(-1);
      const recoveryApology = managed && winningAttempt && isCommittedRecoveredOrdinaryReply(committedExecution, {
        conversationId, turnId, messageId: assistantMoveId, requestId: committedExecution.requestId,
        attemptId: winningAttempt.attemptId, content: reply.generation.text,
      });
      if (debugTrace) debugTrace.execution = committedExecution;
      return {
        status: "committed",
        assistantMessage: {
          id: assistantMoveId,
          role: "assistant",
          content: reply.generation.text,
          createdAt: recoveryApology ? new Date().toISOString() : createdAt,
          ...(recoveryApology ? { recoveryApology: true } : {}),
          promptVersion: reply.generation.promptVersion,
          interactionMoveEnvelope,
          ...(publicationOnly ? { unverifiedInteraction: true } : {}),
        },
        judge: serializeJudge(reply.judge),
        fallbackUsed: reply.fallbackUsed,
        rewriteAttempted: reply.rewriteAttempted,
        debugTrace,
      };
    };

    if (managed) {
      const sessions = getGuestSessionManager();
      const authority = sessions.authorize(request, body.conversationId);
      if (body.retry === true) {
        throw new AppError("CONFLICT", "重试需要明确的尝试编号", 409, { reason: "GUEST_REQUEST_CONFLICT" });
      }
      const payload = await sessions.execute({
        request, authority, endpoint: "reply", turnId, retryOfAttempt: body.retryOfAttempt,
        inputs: { content, recentMessages, includeDebugTrace },
      }, (attempt) => executeReply(authority.conversationId, attempt > 1));
      return guestNoStore(ok(payload));
    }

    const rateLimit = includeDebugTrace ? null : assertGuestIpLimit(request);
    const store = getGuestTurnExecutionStore();
    if (store.size > 1000) store.delete(store.keys().next().value ?? "");
    const existing = store.get(turnId);
    const execution = existing ?? executeReply("guest-session", body.retry === true, rateLimit?.ip);
    if (!existing) store.set(turnId, execution);
    const payload = await execution;
    if (payload.status === "failed") store.delete(turnId);
    return guestNoStore(ok(payload));
  } catch (error) {
    return guestNoStore(failFromError(error));
  }
}
