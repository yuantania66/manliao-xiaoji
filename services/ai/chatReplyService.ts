import {
  AiGenerationStatus,
  AiRiskLevel as PrismaAiRiskLevel,
  AiSourceType,
  MessageRole,
  MessageStatus,
  Prisma,
} from "@prisma/client";

import { prisma } from "@/lib/prisma";
import { terminalChatSupportPrefix } from "@/lib/chat-terminal-support";
import {
  attachCommittedAssistantMoveEnvelope,
  activeHandoff,
  buildCommittedResponseMove,
  buildResponsePlanAssistantMoveEnvelope,
  buildSafetyAssistantMoveEnvelope,
  extractCommittedAssistantMoveEnvelope,
  type CommittedAssistantMoveEnvelopeV1,
} from "@/conversation-os";

import { createChatReply } from "./chatOrchestrationService";
import { selectChatFailureSupport } from "./chatFailureSupport";
import { readApprovedChatReplyAdviceForSource } from "./chatReplyReviewPacket";
import { buildConversationRetrievalContext, needsChatSourceLookup } from "@/services/understanding/retrievalContextService";
import { createChatMemoryContext, createNoteMemoryContext } from "./dataLayers";
import {
  AiConversationMessage,
  AiDebugTrace,
  AiGenerationResult,
  AiJudgeResult,
  AiMemoryContext,
  AiRiskLevel,
} from "./types";
import { createRawMemoryFromChatMessage } from "@/services/memory/rawMemoryService";
import { StructuredRagContext } from "@/services/understanding/understandingTypes";
import {
  isCommittedPublicationOnly,
  isCommittedRecoveredOrdinaryReply,
  isExecutionPublishable,
  toUserSafeExecutionStatus,
  type ChatExecutionTrace,
  type UserSafeExecutionStatus,
} from "./chatExecutionLifecycle";
import type { ChatSupervisionOptions } from "./chatSupervisedPublication";
import type { InteractionState, ResponsePlan } from "@/conversation-os/control";
import type { EpisodeMemoryCandidate } from "@/conversation-os/control";

const mapRiskLevel = (riskLevel: AiRiskLevel) => {
  const value = riskLevel.toUpperCase();
  if (value === "MEDIUM" || value === "HIGH" || value === "CRISIS") {
    return value as PrismaAiRiskLevel;
  }
  return PrismaAiRiskLevel.LOW;
};

const isStableMemoryText = (value: string) =>
  value.trim().length >= 6 && !/^([0-9０-９]+|[a-zA-Z]|[嗯啊哦好行对是])$/.test(value.trim());

const previewMemory = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, 48);

const loadMemoryContext = async ({
  userId,
  sessionId,
}: {
  userId: string;
  sessionId: string;
}): Promise<AiMemoryContext | null> => {
  const note = await prisma.note.findFirst({
    where: { userId },
    orderBy: [{ recordDate: "desc" }, { createdAt: "desc" }],
    select: {
      content: true,
      recordDate: true,
    },
  });

  if (note && isStableMemoryText(note.content)) {
    return createNoteMemoryContext({
      text: previewMemory(note.content),
      date: note.recordDate.toISOString().slice(0, 10),
    });
  }

  const chatMessage = await prisma.chatMessage.findFirst({
    where: {
      userId,
      sessionId: { not: sessionId },
      role: MessageRole.USER,
    },
    orderBy: { createdAt: "desc" },
    select: {
      content: true,
      createdAt: true,
    },
  });

  if (chatMessage && isStableMemoryText(chatMessage.content)) {
    return createChatMemoryContext({
      text: previewMemory(chatMessage.content),
      date: chatMessage.createdAt.toISOString().slice(0, 10),
    });
  }

  return null;
};

export const recoveryApologyMessageSelect = {
  id: true,
  userId: true,
  sessionId: true,
  replyToMessageId: true,
  role: true,
  content: true,
  contentDeletedAt: true,
  status: true,
  interactionMetadata: true,
  createdAt: true,
  replyToMessage: { select: {
    id: true, userId: true, sessionId: true, role: true, status: true, contentDeletedAt: true,
  } },
  aiGeneration: { select: {
    userId: true, sessionId: true, sourceType: true, sourceId: true, turnId: true, status: true,
    requestId: true, attemptId: true, outputText: true, executionTrace: true, promptVersion: true,
  } },
} satisfies Prisma.ChatMessageSelect;

type RecoveryApologyMessage = Prisma.ChatMessageGetPayload<{ select: typeof recoveryApologyMessageSelect }>;

export const presentTerminalChatSupport = (message: RecoveryApologyMessage): { supportFromAssistant?: true } => {
  const source = message.replyToMessage;
  const metadata = message.interactionMetadata;
  if (message.role !== MessageRole.SYSTEM || message.status !== MessageStatus.FALLBACK || message.contentDeletedAt !== null ||
      !message.content.trim() || !source || source.role !== MessageRole.USER || source.contentDeletedAt !== null ||
      source.id !== message.replyToMessageId || source.userId !== message.userId || source.sessionId !== message.sessionId ||
      source.status === MessageStatus.BLOCKED || message.id !== `${terminalChatSupportPrefix}${source.id}` ||
      !metadata || typeof metadata !== "object" || Array.isArray(metadata) || metadata.schemaVersion !== 1 ||
      metadata.kind !== "chat_terminal_support" || metadata.turnId !== source.id) return {};
  return { supportFromAssistant: true };
};

export const presentRecoveryApology = (message: RecoveryApologyMessage): { recoveryApology?: true } => {
  const { aiGeneration, replyToMessage } = message;
  if (message.role !== MessageRole.ASSISTANT || message.status !== MessageStatus.SAVED ||
      message.contentDeletedAt !== null || !message.content.trim() || !replyToMessage || !aiGeneration ||
      replyToMessage.role !== MessageRole.USER || replyToMessage.id !== message.replyToMessageId ||
      replyToMessage.sessionId !== message.sessionId || replyToMessage.userId !== message.userId ||
      replyToMessage.contentDeletedAt !== null || (replyToMessage.status !== MessageStatus.SAVED &&
      replyToMessage.status !== MessageStatus.REWRITTEN && replyToMessage.status !== MessageStatus.FALLBACK) ||
      aiGeneration.userId !== message.userId || aiGeneration.sessionId !== message.sessionId ||
      aiGeneration.sourceType !== AiSourceType.CHAT || aiGeneration.sourceId !== replyToMessage.id ||
      aiGeneration.turnId !== replyToMessage.id || aiGeneration.status !== AiGenerationStatus.GENERATED ||
      aiGeneration.outputText !== message.content || !aiGeneration.requestId || !aiGeneration.attemptId) return {};
  return isCommittedRecoveredOrdinaryReply(aiGeneration.executionTrace, {
    conversationId: message.sessionId, turnId: replyToMessage.id, messageId: message.id,
    requestId: aiGeneration.requestId, attemptId: aiGeneration.attemptId, content: message.content,
  }) ? { recoveryApology: true } : {};
};

const serializeMessage = (message: {
  id: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  aiGenerationId: string | null;
  aiGeneration?: { promptVersion: string } | null;
  createdAt: Date;
  interactionMoveEnvelope?: CommittedAssistantMoveEnvelopeV1 | null;
}) => ({
  id: message.id,
  role: message.role.toLowerCase(),
  content: message.content,
  status: message.status.toLowerCase(),
  aiGenerationId: message.aiGenerationId,
  promptVersion: message.aiGeneration?.promptVersion ?? null,
  createdAt: message.createdAt.toISOString(),
  interactionMoveEnvelope: message.interactionMoveEnvelope ?? null,
});

export const persistExecutionSystemMessage = async ({
  userId,
  sessionId,
  systemStatus,
}: {
  userId: string;
  sessionId: string;
  systemStatus: UserSafeExecutionStatus;
}) => {
  const id = `system-status:${systemStatus.turnId}`;
  await prisma.chatMessage.createMany({
    data: [{
      id,
      sessionId,
      userId,
      role: MessageRole.SYSTEM,
      content: systemStatus.message,
      status: MessageStatus.FALLBACK,
      interactionMetadata: {
        schemaVersion: 1,
        kind: "execution_system_status",
        code: systemStatus.code,
        turnId: systemStatus.turnId,
      },
    }],
    skipDuplicates: true,
  });
  const message = await prisma.chatMessage.findUniqueOrThrow({
    where: { id },
    select: {
      id: true,
      sessionId: true,
      userId: true,
      role: true,
      content: true,
      status: true,
      aiGenerationId: true,
      createdAt: true,
    },
  });
  if (
    message.sessionId !== sessionId ||
    message.userId !== userId ||
    message.role !== MessageRole.SYSTEM
  ) {
    throw new Error("Persisted execution status does not match its conversation.");
  }
  return serializeMessage({
    ...message,
    interactionMoveEnvelope: null,
  });
};

const persistTerminalChatSupport = async ({
  userId, sessionId, systemStatus, message,
}: {
  userId: string;
  sessionId: string;
  systemStatus: UserSafeExecutionStatus;
  message: string;
}) => prisma.$transaction(async (tx) => {
  const turnId = systemStatus.turnId;
  const source = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "ChatMessage"
    WHERE "id" = ${turnId} AND "userId" = ${userId} AND "sessionId" = ${sessionId}
      AND "role" = 'USER' AND "contentDeletedAt" IS NULL
      AND "status" IN ('SAVED', 'REWRITTEN', 'FALLBACK')
    FOR SHARE
  `;
  if (!source.length) return null;
  await tx.chatMessage.createMany({
    data: [{
      id: `${terminalChatSupportPrefix}${turnId}`,
      sessionId, userId, replyToMessageId: turnId,
      role: MessageRole.SYSTEM,
      status: MessageStatus.FALLBACK,
      content: message,
      interactionMetadata: { schemaVersion: 1, kind: "chat_terminal_support", turnId },
    }],
    skipDuplicates: true,
  });
  const saved = await tx.chatMessage.findUnique({ where: { replyToMessageId: turnId }, select: recoveryApologyMessageSelect });
  if (!saved || saved.userId !== userId || saved.sessionId !== sessionId) return null;
  const presentation = presentTerminalChatSupport(saved);
  return presentation.supportFromAssistant ? {
    ...serializeMessage({ ...saved, aiGenerationId: null }), ...presentation,
  } : null;
});

const saveGeneration = async ({
  userId,
  sessionId,
  inputText,
  generation,
  status,
  rewriteOfId,
  execution,
  attemptId,
  turnId,
}: {
  userId: string;
  sessionId: string;
  inputText: string;
  generation: AiGenerationResult;
  status: AiGenerationStatus;
  rewriteOfId?: string;
  execution: ChatExecutionTrace;
  attemptId?: string;
  turnId: string;
}) =>
  prisma.aiGeneration.create({
    data: {
      userId,
      sessionId,
      sourceType: AiSourceType.CHAT,
      sourceId: turnId,
      model: generation.model,
      promptVersion: generation.promptVersion,
      inputText,
      outputText: generation.text,
      rewriteOfId,
      requestId: execution.requestId,
      turnId,
      attemptId,
      executionTrace: execution as unknown as Prisma.InputJsonValue,
      latencyMs: generation.latencyMs,
      tokenInput: generation.tokenInput,
      tokenOutput: generation.tokenOutput,
      status,
    },
    select: { id: true },
  });

const saveJudgeResult = async ({
  userId,
  generationId,
  judgeResult,
}: {
  userId: string;
  generationId: string;
  judgeResult: AiJudgeResult & { judgeModel: string; promptVersion: string };
}) =>
  prisma.aiJudgeResult.create({
    data: {
      userId,
      generationId,
      passed: judgeResult.passed,
      riskLevel: mapRiskLevel(judgeResult.riskLevel),
      issues: judgeResult.issues as Prisma.InputJsonValue,
      rewriteRequired: judgeResult.rewriteRequired,
      reason: judgeResult.reason,
      rawResult: (judgeResult.raw ?? null) as Prisma.InputJsonValue,
      judgeModel: judgeResult.judgeModel,
      promptVersion: judgeResult.promptVersion,
    },
    select: { id: true },
  });

export const commitValidatedAssistantMessage = async ({
  userId,
  sessionId,
  content,
  status,
  aiGenerationId,
  replyToMessageId,
  interactionMetadata,
  execution,
  responsePlan,
  envelopeOrigin = "response_plan",
}: {
  userId: string;
  sessionId: string;
  content: string;
  status: MessageStatus;
  aiGenerationId: string;
  replyToMessageId: string;
  interactionMetadata: InteractionState["lastCommittedAssistantMove"];
  execution: ChatExecutionTrace;
  responsePlan?: ResponsePlan | null;
  envelopeOrigin?: "response_plan" | "safety_override" | null;
}) => {
  const publication = execution.publication;
  if (!isExecutionPublishable(execution, content)) {
    throw new Error(publication
      ? "Only an eligible execution may enter the Assistant commit boundary."
      : "Only a validated execution may enter the Assistant commit boundary.");
  }
  if (publication && (interactionMetadata != null || envelopeOrigin != null || execution.conversationId !== sessionId)) {
    throw new Error("Supervised execution scope or interaction metadata is invalid.");
  }
  if (!publication && !interactionMetadata) {
    throw new Error("Validated reply requires interaction metadata.");
  }
  if (execution.turnId !== replyToMessageId) {
    throw new Error("Validated execution turn does not match the Assistant reply target.");
  }
  const select = {
    ...recoveryApologyMessageSelect,
    aiGenerationId: true,
    interactionMetadata: true,
  } satisfies Prisma.ChatMessageSelect;
  let created = false;
  const savedMessage = await prisma.$transaction(async (tx) => {
    if (publication) {
      // Hold the owned, undeleted source through commit so a governance tombstone cannot race the write.
      const userTurns = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "source"."id"
        FROM "ChatMessage" AS "source"
        WHERE "source"."id" = ${replyToMessageId}
          AND "source"."userId" = ${userId}
          AND "source"."sessionId" = ${sessionId}
          AND "source"."role" = 'USER'
          AND "source"."status" IN ('SAVED', 'REWRITTEN', 'FALLBACK')
          AND "source"."contentDeletedAt" IS NULL
        FOR SHARE OF "source"
      `;
      if (!userTurns.length) {
        throw new Error("Supervised reply target does not match the execution.");
      }
      const savedGeneration = await tx.aiGeneration.findFirst({
        where: {
          id: aiGenerationId,
          userId,
          sessionId,
          sourceType: AiSourceType.CHAT,
          sourceId: replyToMessageId,
          turnId: replyToMessageId,
          requestId: execution.requestId,
          attemptId: publication.winnerAttemptId!,
          outputText: content,
          status: AiGenerationStatus.GENERATED,
        },
        select: { id: true },
      });
      if (!savedGeneration) {
        throw new Error("Supervised generation does not match the execution.");
      }
    }
    const inserted = await tx.chatMessage.createMany({
      data: [{
        sessionId,
        userId,
        role: MessageRole.ASSISTANT,
        content,
        status,
        aiGenerationId,
        replyToMessageId,
        ...(interactionMetadata ? { interactionMetadata: interactionMetadata as unknown as Prisma.InputJsonValue } : {}),
      }],
      skipDuplicates: true,
    });
    created = inserted.count === 1;
    const message = await tx.chatMessage.findUniqueOrThrow({
      where: { replyToMessageId },
      select,
    });
    if (message.role === MessageRole.SYSTEM) throw new Error("This chat turn already has a terminal support response.");
    if (publication && (message.sessionId !== sessionId || message.userId !== userId ||
        message.replyToMessageId !== replyToMessageId || message.role !== MessageRole.ASSISTANT ||
        message.contentDeletedAt !== null || !message.content.trim() ||
        (message.status !== MessageStatus.SAVED && message.status !== MessageStatus.REWRITTEN &&
          message.status !== MessageStatus.FALLBACK))) {
      throw new Error("Supervised Assistant reply does not match its conversation.");
    }

    if (created) {
      await tx.chatSession.update({
        where: { id: sessionId },
        data: {
          lastMessage: content,
          lastMessageAt: message.createdAt,
        },
      });
    }
    let interactionMoveEnvelope: CommittedAssistantMoveEnvelopeV1 | null = null;
    let savedAiGeneration = message.aiGeneration;
    if (created) {
      if (envelopeOrigin === "response_plan" && interactionMetadata) {
        interactionMoveEnvelope = buildResponsePlanAssistantMoveEnvelope({
          assistantMoveId: message.id,
          planId: execution.planId,
          sourceUserTurnId: replyToMessageId,
          committedMove: interactionMetadata,
          handoffCommitEvidence: responsePlan
            ? {
                executionPhase: "VALIDATED",
                finalAttemptPhase: execution.attempts.at(-1)?.phase ?? null,
                executionPlanId: execution.planId,
                executionTurnId: execution.turnId,
                responsePlan,
                finalValidation: execution.attempts.at(-1)?.validation ?? null,
              }
            : null,
        });
      } else if (envelopeOrigin === "safety_override" && interactionMetadata) {
        const history = await tx.chatMessage.findMany({
          where: { sessionId },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            role: true,
            status: true,
            aiGeneration: { select: { executionTrace: true } },
          },
        });
        const committedEvents = history.map((event) => ({
          id: event.id,
          role: event.role.toLowerCase(),
          status: event.status.toLowerCase(),
          interactionMoveEnvelope: extractCommittedAssistantMoveEnvelope(
            event.aiGeneration?.executionTrace
          ),
        }));
        const currentIndex = committedEvents.findIndex((event) => event.id === replyToMessageId);
        const sourceAssistantMoveId = currentIndex > 0
          ? committedEvents[currentIndex - 1]?.id
          : null;
        if (
          sourceAssistantMoveId &&
          activeHandoff(sourceAssistantMoveId, replyToMessageId, committedEvents)
        ) {
          interactionMoveEnvelope = buildSafetyAssistantMoveEnvelope({
            assistantMoveId: message.id,
            safetyTraceId: execution.requestId,
            sourceUserTurnId: replyToMessageId,
            committedMove: interactionMetadata,
            sourceAssistantMoveId,
          });
        }
      }
      const committedExecution = {
        ...execution,
        phase: "COMMITTED" as const,
        transitions: [
          ...execution.transitions,
          {
            phase: "COMMITTED" as const,
            reason: publication ? "Authorized Assistant Message committed without interaction claims." : interactionMoveEnvelope
              ? "Assistant Message, interaction metadata, and move envelope committed atomically."
              : "Assistant Message and interaction metadata committed atomically; handoff envelope intentionally deferred for this origin.",
          },
        ],
        committedMessageId: message.id,
        ...(interactionMoveEnvelope ? { interactionMoveEnvelope } : {}),
      };
      const executionTrace = (interactionMoveEnvelope
        ? attachCommittedAssistantMoveEnvelope(committedExecution, interactionMoveEnvelope)
        : committedExecution) as unknown as Prisma.JsonObject;
      await tx.aiGeneration.update({
        where: { id: aiGenerationId },
        data: { executionTrace },
      });
      if (savedAiGeneration) savedAiGeneration = { ...savedAiGeneration, executionTrace };
    } else {
      interactionMoveEnvelope = extractCommittedAssistantMoveEnvelope(
        message.aiGeneration?.executionTrace
      );
    }

    return { ...message, aiGeneration: savedAiGeneration, interactionMoveEnvelope };
  });

  if (created) {
    await createRawMemoryFromChatMessage({
      chatMessageId: savedMessage.id,
      metadata: { source: "chat_reply_service_assistant_message" },
    }).catch((error) => {
      console.error("raw memory assistant message write failed", error);
    });
  }

  return savedMessage;
};

export const buildCommittedAssistantMove = (
  reply: Awaited<ReturnType<typeof createChatReply>>
): NonNullable<InteractionState["lastCommittedAssistantMove"]> =>
  buildCommittedResponseMove({
    plan: reply.controlTrace?.responsePlan,
    replyText: reply.generation.text,
    sourceUserTurnId: reply.execution.turnId,
    planId: reply.execution.planId,
    requestId: reply.execution.requestId,
  });

const markCommitted = (
  execution: ChatExecutionTrace,
  messageId: string,
  interactionMoveEnvelope: CommittedAssistantMoveEnvelopeV1 | null
): ChatExecutionTrace => ({
  ...execution,
  phase: "COMMITTED",
  transitions: [
    ...execution.transitions,
    {
      phase: "COMMITTED",
      reason: execution.publication ? "Authorized Assistant Message committed without interaction claims." :
        "Assistant Message and interaction metadata committed atomically.",
    },
  ],
  committedMessageId: messageId,
  ...(interactionMoveEnvelope ? { interactionMoveEnvelope } : {}),
});

export const createReviewedChatReply = async ({
  userId,
  sessionId,
  currentTurnId,
  currentTurnCreatedAt,
  retrying = false,
  userMessage,
  recentMessages,
  understandingContext,
  episodeMemoryCandidates = [],
  includeDebugTrace = false,
  supervision,
}: {
  userId: string;
  sessionId: string;
  currentTurnId?: string;
  currentTurnCreatedAt?: Date;
  retrying?: boolean;
  userMessage: string;
  recentMessages: AiConversationMessage[];
  understandingContext?: StructuredRagContext | null;
  episodeMemoryCandidates?: EpisodeMemoryCandidate[];
  includeDebugTrace?: boolean;
  supervision?: ChatSupervisionOptions;
}): Promise<
  | {
      outcome: "committed";
      assistantMessage: ReturnType<typeof serializeMessage> & ReturnType<typeof presentRecoveryApology>;
      judge: AiJudgeResult & { judgeModel: string; promptVersion: string };
      rewriteAttempted: boolean;
      fallbackUsed: boolean;
      debugTrace?: AiDebugTrace;
      execution: ChatExecutionTrace;
    }
  | {
      outcome: "failed";
      systemStatus: UserSafeExecutionStatus;
      systemMessage?: ReturnType<typeof serializeMessage> & ReturnType<typeof presentTerminalChatSupport>;
      debugTrace?: AiDebugTrace;
      execution: ChatExecutionTrace;
    }
> => {
  const loadHistory = currentTurnId && currentTurnCreatedAt ? async (historyAnchor?: string) => (
    await buildConversationRetrievalContext({
      userId, sessionId,
      currentMessage: { id: currentTurnId, content: userMessage, createdAt: currentTurnCreatedAt },
      recentMessages, historyAnchor,
    })
  ).recalledContext : undefined;
  const reply = await createChatReply({
    conversationId: sessionId,
    currentTurnId,
    retrying,
    userId,
    userMessage,
    recentMessages,
    loadMemoryContext: () => loadMemoryContext({ userId, sessionId }),
    ...(supervision ? { loadIntentHistory: loadHistory } : {}),
    ...(!supervision && loadHistory && needsChatSourceLookup(userMessage, recentMessages) ? {
      loadReplyRecall: loadHistory,
      loadApprovedReplyAdvice: (source) => readApprovedChatReplyAdviceForSource({ userId, ...source }),
    } : {}),
    understandingContext,
    episodeMemoryCandidates,
    includeDebugTrace: !supervision && includeDebugTrace,
    supervision,
  });
  const publicationOnly = Boolean(reply.execution.publication);
  const debugTrace = publicationOnly || supervision ? undefined : reply.debugTrace;
  const publishable = (!supervision || publicationOnly) && isExecutionPublishable(reply.execution, reply.generation.text);
  const terminalSupport = !publishable && supervision && reply.execution.conversationId === sessionId &&
      reply.execution.turnId === currentTurnId
    ? selectChatFailureSupport(reply.execution, { currentTurnId, currentUserMessage: userMessage, recentMessages })
    : null;
  try {
    const attemptedGenerations = reply.generationAttempts.length
      ? reply.generationAttempts
      : [reply.generation];
    let previousGenerationId: string | undefined;
    const savedGenerations: Array<{ id: string }> = [];
    for (const [index, generation] of attemptedGenerations.entries()) {
      const accepted = publishable && index === attemptedGenerations.length - 1;
      const saved = await saveGeneration({
        userId,
        sessionId,
        inputText: userMessage,
        generation,
        status: accepted
          ? reply.finalSource === "fallback"
            ? AiGenerationStatus.FALLBACK
            : AiGenerationStatus.GENERATED
          : AiGenerationStatus.FAILED,
        rewriteOfId: previousGenerationId,
        execution: reply.execution,
        attemptId: reply.execution.attempts[index]?.attemptId,
        turnId: reply.execution.turnId,
      });
      previousGenerationId = saved.id;
      savedGenerations.push(saved);
    }

    if (!publishable) {
      const systemStatus = toUserSafeExecutionStatus(reply.execution);
      if (supervision) {
        const systemMessage = terminalSupport
          ? await persistTerminalChatSupport({ userId, sessionId, systemStatus, message: terminalSupport.message })
          : null;
        return {
          outcome: "failed",
          systemStatus: {
            ...systemStatus, retryable: false,
            message: systemMessage?.content ?? "这次回复没有完成。",
            ...(systemMessage?.supportFromAssistant ? { supportFromAssistant: true } : {}),
          },
          systemMessage: systemMessage ?? undefined,
          execution: reply.execution,
        };
      }
      const systemMessage = await persistExecutionSystemMessage({ userId, sessionId, systemStatus });
      return {
        outcome: "failed",
        systemStatus,
        systemMessage,
        debugTrace,
        execution: reply.execution,
      };
    }

    const messageStatus = reply.finalSource === "fallback" ? MessageStatus.FALLBACK : MessageStatus.SAVED;
    const savedGeneration = savedGenerations.at(-1);
    if (!savedGeneration) throw new Error("Validated reply has no saved generation.");
    if (!publicationOnly) await saveJudgeResult({
      userId,
      generationId: savedGeneration.id,
      judgeResult: reply.judge,
    });
    const assistantMessage = await commitValidatedAssistantMessage({
      userId,
      sessionId,
      content: reply.generation.text,
      status: messageStatus,
      aiGenerationId: savedGeneration.id,
      replyToMessageId: reply.execution.turnId,
      interactionMetadata: publicationOnly ? null : buildCommittedAssistantMove(reply),
      execution: reply.execution,
      responsePlan: reply.controlTrace?.responsePlan ?? null,
      envelopeOrigin: publicationOnly ? null : reply.finalSource === "safety" ? "safety_override" : "response_plan",
    });
    const savedPublicationOnly = isCommittedPublicationOnly(assistantMessage.aiGeneration?.executionTrace);
    if (!publicationOnly && !savedPublicationOnly && reply.finalSource !== "safety" && !assistantMessage.interactionMoveEnvelope) {
      throw new Error("Committed Assistant Message is missing its move envelope.");
    }
    const execution = markCommitted(
      reply.execution,
      assistantMessage.id,
      assistantMessage.interactionMoveEnvelope ?? null
    );
    if (reply.controlTrace && !publicationOnly && !savedPublicationOnly) {
      const answeredObligations = reply.controlTrace.responsePlan.answerObligations.map((item) => item.id);
      reply.controlTrace.stateUpdate = {
        answeredObligations,
        remainingOpenLoops: [],
        obligationTransitions: reply.controlTrace.responsePlan.answerObligations.map((item) => ({
          id: item.id,
          from: "open",
          to: "answered",
          closeReason: "response_committed",
          sourceConversationId: item.sourceConversationId,
          sourceTurnId: item.sourceTurnId,
        })),
        notes: ["Validated Assistant Message committed; obligation transitions are now official."],
      };
      if (debugTrace) debugTrace.conversationControl = reply.controlTrace;
    }
    if (debugTrace) debugTrace.execution = execution;

    return {
      outcome: "committed",
      assistantMessage: { ...serializeMessage(assistantMessage), ...presentRecoveryApology(assistantMessage) },
      judge: reply.judge,
      rewriteAttempted: reply.rewriteAttempted,
      fallbackUsed: reply.fallbackUsed,
      debugTrace,
      execution,
    };
  } catch (error) {
    const execution: ChatExecutionTrace = {
      ...reply.execution,
      phase: "FAILED",
      transitions: [
        ...reply.execution.transitions,
        {
          phase: "FAILED",
          reason: "Persistence failed before the commit boundary completed.",
        },
      ],
      failure: {
        code: "PERSISTENCE_ERROR",
        reason: error instanceof Error ? error.message : "Unknown persistence failure",
        retryable: true,
      },
      committedMessageId: undefined,
    };
    if (debugTrace) debugTrace.execution = execution;
    const systemStatus = toUserSafeExecutionStatus(execution);
    return {
      outcome: "failed",
      systemStatus: supervision ? {
        ...systemStatus, message: terminalSupport?.message ?? "对不起，这次我没能答上。", retryable: false,
      } : systemStatus,
      debugTrace,
      execution,
    };
  }
};
