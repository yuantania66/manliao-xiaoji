import { MessageRole, MessageStatus, Prisma, UserStatus } from "@prisma/client";

import { prisma } from "@/lib/prisma";
import { rawSourcesAreCurrent } from "@/services/ai/chatReplyReviewPacket";
import { prepareExperienceExtraction, writeExperienceExtraction } from "@/services/experience/experienceExtractorService";
import { extractUnderstandingFromMessage, writeUnderstandingExtraction } from "@/services/understanding/extractService";
import { updateUnderstandingHypotheses } from "@/services/understanding/hypothesisService";

const visibleStatuses = [MessageStatus.SAVED, MessageStatus.REWRITTEN, MessageStatus.FALLBACK];

export async function enrichCommittedChatTurn({ userId, sessionId, messageId }: {
  userId: string;
  sessionId: string;
  messageId: string;
}): Promise<void> {
  const scope: Prisma.ChatMessageWhereInput = {
    id: messageId,
    userId,
    sessionId,
    user: { status: UserStatus.ACTIVE },
    session: { userId },
    role: MessageRole.USER,
    status: { in: visibleStatuses },
    contentDeletedAt: null,
    assistantReply: {
      userId,
      sessionId,
      role: MessageRole.ASSISTANT,
      status: { in: visibleStatuses },
      contentDeletedAt: null,
      content: { not: "" },
    },
  };
  const source = await prisma.chatMessage.findFirst({
    where: scope,
    select: { id: true, content: true, createdAt: true },
  });
  if (!source?.content.trim() || !await rawSourcesAreCurrent(prisma, userId, [source])) return;

  const input = { userId, sessionId, messageId, content: source.content, createdAt: source.createdAt };
  const understandingSource = { userId, sourceType: "chat" as const, sourceId: messageId, createdAt: source.createdAt };

  // The resulting records are attributed to this source, so only send this turn for extraction.
  const [understanding, experience] = await Promise.all([
    extractUnderstandingFromMessage({ ...understandingSource, content: source.content }),
    prepareExperienceExtraction(input, { includeExistingEventTitles: false }),
  ]);

  await prisma.$transaction(async (tx) => {
    // Match account cancellation's lock order and serialize account-level legacy merges.
    const owners = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "User" WHERE "id" = ${userId} AND "status" = 'ACTIVE' FOR NO KEY UPDATE
    `;
    if (!owners.length) return;
    const sourceRows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ChatMessage"
      WHERE "id" = ${messageId} AND "userId" = ${userId} AND "sessionId" = ${sessionId}
      FOR NO KEY UPDATE
    `;
    if (!sourceRows.length || !await tx.chatMessage.findFirst({
      where: { ...scope, content: source.content, createdAt: source.createdAt },
      select: { id: true },
    })) return;

    // A RawMemory lifecycle append references this row. Hold it through commit, then read its latest event.
    await tx.$queryRaw`
      SELECT "id" FROM "RawMemory"
      WHERE "userId" = ${userId} AND "sourceType" = 'CHAT_MESSAGE' AND "sourceId" = ${messageId}
      ORDER BY "sourceRevision" DESC LIMIT 1 FOR UPDATE
    `;
    if (!await rawSourcesAreCurrent(tx, userId, [source])) return;

    const understandingScope = { userId, sourceType: "CHAT" as const, sourceId: messageId };
    const [fact, experienceSlice, emotionSlice, event] = await Promise.all([
      tx.fact.findFirst({ where: understandingScope, select: { id: true } }),
      tx.experienceSlice.findFirst({ where: understandingScope, select: { id: true } }),
      tx.emotionSlice.findFirst({ where: { userId, sourceMessageId: messageId }, select: { id: true } }),
      tx.event.findFirst({ where: { userId, sourceMessageIds: { array_contains: [messageId] } }, select: { id: true } }),
    ]);
    if (!fact && !experienceSlice) {
      const written = await writeUnderstandingExtraction({ ...understandingSource, extraction: understanding, db: tx });
      await updateUnderstandingHypotheses({ userId, extraction: understanding, writtenFacts: written.facts, db: tx });
    }
    if (!emotionSlice && !event) await writeExperienceExtraction(input, experience, tx);
  });
}
