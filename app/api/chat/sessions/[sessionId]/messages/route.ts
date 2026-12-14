import { AiGenerationStatus, AiSourceType, MessageRole, MessageStatus } from "@prisma/client";
import { after, NextRequest } from "next/server";

import { failFromError, ok } from "@/lib/api-response";
import { requireUser } from "@/lib/auth";
import { extractCommittedAssistantMoveEnvelope } from "@/conversation-os";
import { AppError } from "@/lib/errors";
import { terminalChatSupportVisibility } from "@/lib/chat-terminal-support";
import { prisma } from "@/lib/prisma";
import { parsePagination, requireNonEmptyString } from "@/lib/validation";
import { createReviewedChatReply, presentRecoveryApology, presentTerminalChatSupport, recoveryApologyMessageSelect } from "@/services/ai/chatReplyService";
import { isCommittedPublicationOnly } from "@/services/ai/chatExecutionLifecycle";
import { chatSupervisionWaitMs, stagingChatReplyPriorityEnabled, startChatSupervision } from "@/services/ai/chatSupervisionPreview";
import { enrichCommittedChatTurn } from "@/services/chat/chatPostReplyMemory";
import { ensureProactiveChatGreeting } from "@/services/chat/proactiveGreetingService";
import { extractExperienceFromChatMessage } from "@/services/experience/experienceExtractorService";
import { createRawMemoryFromChatMessage } from "@/services/memory/rawMemoryService";
import { maybeMergeMemoryV2ResponseContext } from "@/services/memory/responseContextService";
import {
  refreshEpisodeSummaryForSession,
  retrieveRelevantEpisodeMemories,
} from "@/services/memory/episodeSummaryService";
import { parseCommittedAssistantMoveMetadata } from "@/services/helping";
import {
  extractUnderstandingFromMessage,
  writeUnderstandingExtraction,
} from "@/services/understanding/extractService";
import { updateUnderstandingHypotheses } from "@/services/understanding/hypothesisService";
import { buildStructuredRagContext } from "@/services/understanding/retrievalService";

const COMMITTED_MESSAGE_STATUSES = [
  MessageStatus.SAVED,
  MessageStatus.REWRITTEN,
  MessageStatus.FALLBACK,
];

const readJson = async (request: Request) => {
  try {
    return await request.json();
  } catch {
    throw new AppError("VALIDATION_ERROR", "请求体必须是 JSON", 400);
  }
};

const assertSessionOwner = async (sessionId: string, userId: string) => {
  const session = await prisma.chatSession.findFirst({
    where: {
      id: sessionId,
      userId,
    },
    select: { id: true },
  });

  if (!session) throw new AppError("NOT_FOUND", "聊天会话不存在", 404);
};

const canReturnDebugTrace = () =>
  process.env.NODE_ENV !== "production" || process.env.AI_DEBUG_TRACE === "true";

const shouldIncludeDebugTrace = (request: NextRequest, body: Record<string, unknown>) =>
  canReturnDebugTrace() &&
  (body.debugTrace === true ||
    request.headers.get("x-ai-debug-trace") === "1" ||
    request.nextUrl.searchParams.get("debugAi") === "1");

const readStoredTurnResult = async (sessionId: string, userId: string, turnId: string) => {
  // Read the whole turn from one snapshot. A committed reply supersedes its older failure marker.
  const messages = await prisma.chatMessage.findMany({
    where: {
      sessionId,
      userId,
      contentDeletedAt: null,
      status: { in: COMMITTED_MESSAGE_STATUSES },
      OR: [
        { id: turnId, role: MessageRole.USER },
        { replyToMessageId: turnId, role: MessageRole.ASSISTANT },
        { replyToMessageId: turnId, role: MessageRole.SYSTEM },
        { id: `system-status:${turnId}`, role: MessageRole.SYSTEM, status: MessageStatus.FALLBACK },
      ],
    },
    select: recoveryApologyMessageSelect,
  });
  const userMessage = messages.find((message) => message.role === MessageRole.USER && message.content.trim());
  const assistantMessage = userMessage
    ? messages.find((message) => message.role === MessageRole.ASSISTANT && message.content.trim())
    : undefined;
  const systemMessage = userMessage && !assistantMessage
    ? messages.find((message) => presentTerminalChatSupport(message).supportFromAssistant) ?? messages.find((message) => {
        const metadata = message.interactionMetadata;
        return message.role === MessageRole.SYSTEM && message.content.trim() &&
          metadata && typeof metadata === "object" && !Array.isArray(metadata) &&
          metadata.schemaVersion === 1 && metadata.kind === "execution_system_status" && metadata.turnId === turnId;
      })
    : undefined;
  const failedGeneration = userMessage && !assistantMessage && !systemMessage && chatSupervisionWaitMs()
    ? await prisma.aiGeneration.findFirst({
        where: {
          userId, sessionId, turnId, sourceType: AiSourceType.CHAT, sourceId: turnId,
          status: AiGenerationStatus.FAILED,
          executionTrace: { path: ["publication", "outcome"], equals: "withheld" },
        },
        select: { createdAt: true },
        orderBy: { createdAt: "desc" },
      })
    : null;
  const terminalStatus = failedGeneration ? {
    type: "system_status" as const, code: "PROVIDER_ERROR" as const, retryable: false, turnId,
    message: "这次回复没有完成。",
  } : null;
  const serialize = (message: typeof messages[number] | undefined) => message ? {
    id: message.id,
    role: message.role.toLowerCase(),
    content: message.content,
    status: message.status.toLowerCase(),
    createdAt: message.createdAt.toISOString(),
    ...presentRecoveryApology(message),
    ...presentTerminalChatSupport(message),
  } : null;
  return {
    status: userMessage
      ? assistantMessage ? "committed" : systemMessage || terminalStatus ? "failed" : "unresolved"
      : "not_found",
    turnId,
    userMessage: serialize(userMessage),
    assistantMessage: serialize(assistantMessage),
    systemMessage: serialize(systemMessage) ?? (terminalStatus && failedGeneration ? {
      id: `system-status:${turnId}`, role: "system", status: "fallback",
      content: terminalStatus.message, createdAt: failedGeneration.createdAt.toISOString(),
      supportFromAssistant: false,
    } : null),
    ...(terminalStatus ? { systemStatus: terminalStatus } : {}),
  };
};

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ sessionId: string }> }
) {
  try {
    const user = await requireUser(request);
    const { sessionId } = await context.params;
    await assertSessionOwner(sessionId, user.id);
    const { searchParams } = request.nextUrl;
    const historyOnly = searchParams.get("historyOnly") === "1";
    const turnId = searchParams.get("turnId")?.trim() || "";
    if (turnId && !/^[a-zA-Z0-9:_-]{8,160}$/.test(turnId)) {
      throw new AppError("VALIDATION_ERROR", "turnId 格式无效", 400, { field: "turnId" });
    }
    const greetingResult = historyOnly || turnId
      ? null
      : await ensureProactiveChatGreeting({
          sessionId,
          userId: user.id,
          force: searchParams.get("retryGreeting") === "1",
        });

    const pagination = parsePagination(searchParams);
    const before = searchParams.get("before")?.trim() || null;
    const visibleMessages = {
      sessionId,
      userId: user.id,
      contentDeletedAt: null,
      status: { in: COMMITTED_MESSAGE_STATUSES },
      ...terminalChatSupportVisibility(user.id, sessionId),
    };
    const beforeMessage = before
      ? await prisma.chatMessage.findFirst({
          where: { id: before, sessionId, userId: user.id },
          select: { id: true, createdAt: true },
        })
      : null;
    if (before && !beforeMessage) {
      throw new AppError("VALIDATION_ERROR", "before 游标无效", 400, { field: "before" });
    }

    const [newestItems, total] = await prisma.$transaction([
      prisma.chatMessage.findMany({
        where: {
          ...visibleMessages,
          ...(beforeMessage
            ? {
                OR: [
                  { createdAt: { lt: beforeMessage.createdAt } },
                  {
                    createdAt: beforeMessage.createdAt,
                    id: { lt: beforeMessage.id },
                  },
                ],
              }
            : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: beforeMessage ? 0 : pagination.skip,
        take: pagination.take + 1,
        select: recoveryApologyMessageSelect,
      }),
      prisma.chatMessage.count({ where: visibleMessages }),
    ]);
    const hasMore = newestItems.length > pagination.pageSize;
    const items = newestItems.slice(0, pagination.pageSize).reverse();
    const turnResult = turnId ? await readStoredTurnResult(sessionId, user.id, turnId) : null;

    return ok({
      items: items.map((item) => ({
        id: item.id,
        role: item.role.toLowerCase(),
        content: item.content,
        status: item.status.toLowerCase(),
        createdAt: item.createdAt.toISOString(),
        promptVersion: item.aiGeneration?.promptVersion ?? null,
        interactionMoveEnvelope: extractCommittedAssistantMoveEnvelope(
          item.aiGeneration?.executionTrace
        ),
        ...presentRecoveryApology(item),
        ...presentTerminalChatSupport(item),
      })),
      page: pagination.page,
      pageSize: pagination.pageSize,
      total,
      hasMore,
      nextCursor: hasMore ? items[0]?.id ?? null : null,
      greetingStatus: greetingResult?.status === "retryable_failure"
        ? greetingResult.systemStatus
        : null,
      turnResult,
    });
  } catch (error) {
    return failFromError(error);
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ sessionId: string }> }
) {
  try {
    const user = await requireUser(request);
    const { sessionId } = await context.params;
    await assertSessionOwner(sessionId, user.id);

    const body = await readJson(request);
    const retryTurnId = typeof body.retryTurnId === "string" ? body.retryTurnId.trim() : "";
    const suppliedTurnId = typeof body.turnId === "string" ? body.turnId.trim() : "";
    if (suppliedTurnId && !/^[a-zA-Z0-9:_-]{8,160}$/.test(suppliedTurnId)) {
      throw new AppError("VALIDATION_ERROR", "turnId 格式无效", 400, { field: "turnId" });
    }
    const resolvedNewTurnId = suppliedTurnId || `turn-${crypto.randomUUID()}`;
    const requestedContent = retryTurnId
      ? null
      : requireNonEmptyString(body.content, "content", 2000);
    const includeDebugTrace = shouldIncludeDebugTrace(request, body);
    const now = new Date();
    const retryMessage = retryTurnId
      ? await prisma.chatMessage.findFirst({
          where: {
            id: retryTurnId,
            sessionId,
            userId: user.id,
            role: MessageRole.USER,
            contentDeletedAt: null,
            status: { in: COMMITTED_MESSAGE_STATUSES },
          },
          select: {
            id: true,
            role: true,
            content: true,
            status: true,
            createdAt: true,
          },
        })
      : null;
    if (retryTurnId && !retryMessage) {
      throw new AppError("NOT_FOUND", "可重试的用户消息不存在", 404);
    }
    const existingCurrentMessage = !retryMessage && suppliedTurnId
      ? await prisma.chatMessage.findFirst({
          where: {
            id: suppliedTurnId,
            sessionId,
            userId: user.id,
            role: MessageRole.USER,
            contentDeletedAt: null,
            status: { in: COMMITTED_MESSAGE_STATUSES },
          },
          select: {
            id: true,
            role: true,
            content: true,
            status: true,
            createdAt: true,
          },
        })
      : null;
    if (existingCurrentMessage && existingCurrentMessage.content !== requestedContent) {
      throw new AppError("VALIDATION_ERROR", "turnId 已用于另一条消息", 409, { field: "turnId" });
    }
    const content = retryMessage?.content ?? existingCurrentMessage?.content ?? requestedContent!;
    const sourceMessageForHistory = retryMessage ?? existingCurrentMessage;
    const existingCommittedReply = sourceMessageForHistory
      ? await prisma.chatMessage.findUnique({
          where: { replyToMessageId: sourceMessageForHistory.id },
          select: recoveryApologyMessageSelect,
        })
      : null;
    if (existingCommittedReply) {
      if (existingCommittedReply.role === MessageRole.SYSTEM) {
        const stored = await readStoredTurnResult(sessionId, user.id, sourceMessageForHistory!.id);
        if (!stored.systemMessage?.supportFromAssistant || !stored.userMessage) {
          throw new AppError("NOT_FOUND", "可用的回复不存在", 404);
        }
        return ok({
          status: "failed",
          userMessage: stored.userMessage,
          systemMessage: stored.systemMessage,
          systemStatus: {
            type: "system_status", code: "PROVIDER_ERROR", retryable: false, turnId: stored.turnId,
            message: stored.systemMessage.content, supportFromAssistant: true,
          },
        });
      }
      const publicationOnly = isCommittedPublicationOnly(existingCommittedReply.aiGeneration?.executionTrace);
      if (publicationOnly && (existingCommittedReply.userId !== user.id || existingCommittedReply.sessionId !== sessionId ||
          existingCommittedReply.role !== MessageRole.ASSISTANT || existingCommittedReply.contentDeletedAt !== null ||
          !existingCommittedReply.content.trim() ||
          !COMMITTED_MESSAGE_STATUSES.some((status) => status === existingCommittedReply.status))) {
        throw new AppError("NOT_FOUND", "可用的回复不存在", 404);
      }
      return ok({
        status: "committed",
        userMessage: {
          id: sourceMessageForHistory!.id,
          role: "user",
          content: sourceMessageForHistory!.content,
          status: sourceMessageForHistory!.status.toLowerCase(),
          createdAt: sourceMessageForHistory!.createdAt.toISOString(),
        },
        assistantMessage: {
          id: existingCommittedReply.id,
          role: "assistant",
          content: existingCommittedReply.content,
          status: existingCommittedReply.status.toLowerCase(),
          createdAt: existingCommittedReply.createdAt.toISOString(),
          promptVersion: existingCommittedReply.aiGeneration?.promptVersion ?? null,
          interactionMoveEnvelope: publicationOnly ? null : extractCommittedAssistantMoveEnvelope(
            existingCommittedReply.aiGeneration?.executionTrace
          ),
          ...presentRecoveryApology(existingCommittedReply),
        },
      });
    }

    const recentMessages = await prisma.chatMessage.findMany({
      where: {
        sessionId,
        userId: user.id,
        role: { in: [MessageRole.USER, MessageRole.ASSISTANT] },
        status: { in: COMMITTED_MESSAGE_STATUSES },
        ...(sourceMessageForHistory
          ? {
              OR: [
                { createdAt: { lt: sourceMessageForHistory.createdAt } },
                {
                  createdAt: sourceMessageForHistory.createdAt,
                  id: { lt: sourceMessageForHistory.id },
                },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 24,
      select: {
        id: true,
        role: true,
        content: true,
        createdAt: true,
        aiGenerationId: true,
        status: true,
        replyToMessageId: true,
        interactionMetadata: true,
        aiGeneration: {
          select: {
            promptVersion: true,
            executionTrace: true,
          },
        },
      },
    });
    const serializedRecentMessages = recentMessages
      .slice()
      .reverse()
      .map((item) => {
        const parsedMetadata = parseCommittedAssistantMoveMetadata(item.interactionMetadata);
        const publicationOnly = isCommittedPublicationOnly(item.aiGeneration?.executionTrace);
        return {
          id: item.id,
          role: item.role.toLowerCase() as "user" | "assistant" | "system",
          content: item.content,
          createdAt: item.createdAt.toISOString(),
          promptVersion: item.aiGeneration?.promptVersion ?? null,
          aiGenerationId: item.aiGenerationId,
          status: item.status.toLowerCase() as "saved" | "rewritten" | "fallback",
          replyToMessageId: item.replyToMessageId,
          committedAssistantMove: publicationOnly ? null :
            parsedMetadata.status === "valid" ? parsedMetadata.assistantMove : undefined,
          interactionMoveEnvelope: publicationOnly ? null : extractCommittedAssistantMoveEnvelope(
            item.aiGeneration?.executionTrace
          ),
        };
      });

    let userMessageCreated = false;
    const message = sourceMessageForHistory ?? await prisma.$transaction(async (tx) => {
      const inserted = await tx.chatMessage.createMany({
        data: [{
          id: resolvedNewTurnId,
          sessionId,
          userId: user.id,
          role: MessageRole.USER,
          content,
          status: MessageStatus.SAVED,
        }],
        skipDuplicates: true,
      });
      userMessageCreated = inserted.count === 1;
      const created = await tx.chatMessage.findUniqueOrThrow({
        where: { id: resolvedNewTurnId },
        select: {
          id: true,
          sessionId: true,
          userId: true,
          role: true,
          content: true,
          status: true,
          createdAt: true,
        },
      });
      if (
        created.sessionId !== sessionId ||
        created.userId !== user.id ||
        created.role !== MessageRole.USER ||
        created.content !== content
      ) {
        throw new AppError("VALIDATION_ERROR", "turnId 已用于另一条消息", 409, { field: "turnId" });
      }

      if (userMessageCreated) await tx.chatSession.update({
        where: { id: sessionId },
        data: {
          lastMessage: content,
          lastMessageAt: now,
        },
      });

      return created;
    });

    // Only the request that inserted the owned turn may spend its model budget.
    // A competing process, reconnect or restart can only read that turn's result.
    if (chatSupervisionWaitMs() && !userMessageCreated) {
      const stored = await readStoredTurnResult(sessionId, user.id, message.id);
      if (!stored.userMessage) throw new AppError("NOT_FOUND", "聊天消息不存在", 404);
      if (stored.status === "committed") return ok({
        status: stored.status, userMessage: stored.userMessage, assistantMessage: stored.assistantMessage,
      });
      if (stored.status === "failed") return ok({
        status: stored.status, userMessage: stored.userMessage,
        systemMessage: stored.systemStatus ? null : stored.systemMessage,
        systemStatus: stored.systemStatus ?? {
          type: "system_status", code: "PROVIDER_ERROR", retryable: false, turnId: message.id,
          message: stored.systemMessage?.content ?? "这次回复没有完成。",
        },
      });
      return ok({ status: "unresolved", userMessage: stored.userMessage }, 202);
    }

    const supervision = startChatSupervision();
    if (userMessageCreated) await createRawMemoryFromChatMessage({
      chatMessageId: message.id,
      metadata: { source: "chat_api_user_message" },
    }).catch((error) => {
      console.error("raw memory chat message write failed", error);
    });

    const understandingExtraction = supervision ? null : await extractUnderstandingFromMessage({
      userId: user.id,
      sourceType: "chat",
      sourceId: message.id,
      content,
      createdAt: message.createdAt,
      recentMessages: serializedRecentMessages,
    });
    const baseUnderstandingContext = understandingExtraction ? await buildStructuredRagContext({
      userId: user.id,
      extraction: understandingExtraction,
      currentMessage: content,
      now: message.createdAt,
    }) : null;
    const understandingContext = baseUnderstandingContext ? await maybeMergeMemoryV2ResponseContext({
      userId: user.id,
      v1Context: baseUnderstandingContext,
    }) : null;
    const episodeMemoryCandidates = understandingExtraction ? await retrieveRelevantEpisodeMemories({
      userId: user.id,
      currentSessionId: sessionId,
      currentMessage: content,
      extraction: understandingExtraction,
    }).catch((error) => {
      console.error("episode memory retrieval failed", error);
      return [];
    }) : [];

    const reviewedReply = await createReviewedChatReply({
      userId: user.id,
      sessionId,
      currentTurnId: message.id,
      currentTurnCreatedAt: message.createdAt,
      retrying: Boolean(retryTurnId || existingCurrentMessage),
      userMessage: content,
      recentMessages: serializedRecentMessages,
      understandingContext,
      episodeMemoryCandidates,
      includeDebugTrace,
      supervision: supervision?.options,
    });

    const writtenUnderstanding = userMessageCreated && understandingExtraction ? await writeUnderstandingExtraction({
      userId: user.id,
      sourceType: "chat",
      sourceId: message.id,
      createdAt: message.createdAt,
      extraction: understandingExtraction,
    }).catch((error) => {
      console.error("understanding write failed", error);
      return null;
    }) : null;

    if (writtenUnderstanding && understandingExtraction) {
      await updateUnderstandingHypotheses({
        userId: user.id,
        extraction: understandingExtraction,
        writtenFacts: writtenUnderstanding.facts,
      }).catch((error) => {
        console.error("understanding hypothesis update failed", error);
      });
    }

    if (userMessageCreated && !supervision) await extractExperienceFromChatMessage({
      userId: user.id,
      sessionId,
      messageId: message.id,
      content,
      createdAt: message.createdAt,
    }).catch((error) => {
      console.error("experience extraction failed", error);
    });

    if (reviewedReply.outcome === "failed") {
      if (!reviewedReply.systemMessage) {
        const stored = await readStoredTurnResult(sessionId, user.id, message.id).catch(() => null);
        if (stored?.status === "not_found") throw new AppError("NOT_FOUND", "聊天消息不存在", 404);
        if (stored?.status === "committed") return ok({
          status: "committed", userMessage: stored.userMessage, assistantMessage: stored.assistantMessage,
        });
        if (stored?.systemMessage?.supportFromAssistant) return ok({
          status: "failed", userMessage: stored.userMessage, systemMessage: stored.systemMessage,
          systemStatus: {
            ...reviewedReply.systemStatus, retryable: false, message: stored.systemMessage.content, supportFromAssistant: true,
          },
        });
      }
      return ok(
        {
          status: "failed",
          userMessage: {
            id: message.id,
            role: message.role.toLowerCase(),
            content: message.content,
            status: message.status.toLowerCase(),
            createdAt: message.createdAt.toISOString(),
          },
          systemStatus: reviewedReply.systemStatus,
          systemMessage: reviewedReply.systemMessage ?? null,
          debugTrace: reviewedReply.debugTrace,
        },
        200
      );
    }

    if (supervision && stagingChatReplyPriorityEnabled()) {
      console.info("CHAT_BACKGROUND_MODE", '{"status":"skipped_for_reply_priority"}');
    } else {
      after(async () => {
        if (supervision && userMessageCreated) {
          await enrichCommittedChatTurn({ userId: user.id, sessionId, messageId: message.id }).catch((error) => {
            console.error("chat memory enrichment failed after reply", error);
          });
        }
        try {
          await refreshEpisodeSummaryForSession({ userId: user.id, sessionId });
        } catch (error) {
          console.error("episode summary refresh failed after Assistant commit", error);
        }
      });
    }

    return ok(
      {
        status: "committed",
        userMessage: {
          id: message.id,
          role: message.role.toLowerCase(),
          content: message.content,
          status: message.status.toLowerCase(),
          createdAt: message.createdAt.toISOString(),
        },
        assistantMessage: reviewedReply.assistantMessage,
        judge: {
          passed: reviewedReply.judge.passed,
          riskLevel: reviewedReply.judge.riskLevel,
          issues: reviewedReply.judge.issues,
          rewriteRequired: reviewedReply.judge.rewriteRequired,
          reason: reviewedReply.judge.reason,
        },
        rewriteAttempted: reviewedReply.rewriteAttempted,
        fallbackUsed: reviewedReply.fallbackUsed,
        debugTrace: reviewedReply.debugTrace,
      },
      201
    );
  } catch (error) {
    return failFromError(error);
  }
}
