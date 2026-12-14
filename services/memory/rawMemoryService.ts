import {
  EvidenceStatus,
  MemoryActor,
  Note,
  Prisma,
  RawMemoryEventType,
  RawMemoryKind,
  RawMemorySourceType,
} from "@prisma/client";

import { prisma } from "@/lib/prisma";
import { AppError } from "@/lib/errors";

import { createRefinementJobForRawMemory } from "./refinementJobService";

type PrismaClientLike = Prisma.TransactionClient;
type AppendRawMemoryEventType = typeof RawMemoryEventType.TOMBSTONE | typeof RawMemoryEventType.REDACTION;

const asJson = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

const createRawMemoryCreatedEvent = async ({
  tx,
  userId,
  rawMemoryId,
  metadata,
}: {
  tx: PrismaClientLike;
  userId: string;
  rawMemoryId: string;
  metadata?: Prisma.InputJsonValue;
}) =>
  tx.rawMemoryEvent.create({
    data: {
      userId,
      rawMemoryId,
      eventType: RawMemoryEventType.CREATED,
      metadata,
      createdBy: MemoryActor.SYSTEM,
    },
  });

export const appendRawMemoryEvent = async ({
  rawMemoryId,
  userId,
  eventType,
  reason,
  metadata,
}: {
  rawMemoryId: string;
  userId: string;
  eventType: AppendRawMemoryEventType;
  reason?: string;
  metadata?: Prisma.InputJsonValue;
}) =>
  prisma.rawMemoryEvent.create({
    data: {
      rawMemoryId,
      userId,
      eventType,
      reason,
      metadata,
      createdBy: MemoryActor.SYSTEM,
    },
  });

export const createRawMemoryFromChatMessage = async ({
  chatMessageId,
  metadata,
}: {
  chatMessageId: string;
  metadata?: Prisma.InputJsonValue;
}) => {
  const rawMemory = await prisma.$transaction(async (tx) => {
    const message = await tx.chatMessage.findUniqueOrThrow({
      where: { id: chatMessageId },
      select: {
        id: true,
        userId: true,
        sessionId: true,
        role: true,
        content: true,
        status: true,
        createdAt: true,
      },
    });

    const payload = {
      chatMessageId: message.id,
      sessionId: message.sessionId,
      role: message.role,
      status: message.status,
      content: message.content,
      createdAt: message.createdAt.toISOString(),
    };

    const existing = await tx.rawMemory.findUnique({
      where: {
        userId_sourceType_sourceId_sourceRevision: {
          userId: message.userId,
          sourceType: RawMemorySourceType.CHAT_MESSAGE,
          sourceId: message.id,
          sourceRevision: 1,
        },
      },
    });
    if (existing) return existing;

    const rawMemory = await tx.rawMemory.create({
      data: {
        userId: message.userId,
        kind: RawMemoryKind.CONVERSATION_MESSAGE,
        sourceType: RawMemorySourceType.CHAT_MESSAGE,
        sourceId: message.id,
        sourceRevision: 1,
        sessionId: message.sessionId,
        conversationId: message.sessionId,
        role: message.role,
        content: message.content,
        payload: asJson(payload),
        metadata,
        occurredAt: message.createdAt,
      },
    });

    await createRawMemoryCreatedEvent({
      tx,
      userId: message.userId,
      rawMemoryId: rawMemory.id,
      metadata: metadata ?? asJson({ source: "chat_message" }),
    });

    return rawMemory;
  });

  await createRefinementJobForRawMemory({ rawMemoryId: rawMemory.id }).catch((error) => {
    console.error("refinement job raw memory creation failed", error);
  });

  return rawMemory;
};

// All note captures and edits share this order with deletion and account cancellation.
export const lockNoteForRevision = async (
  tx: PrismaClientLike,
  userId: string,
  noteId: string,
): Promise<Note> => {
  const users = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE
  `;
  if (users.length !== 1) throw new AppError("UNAUTHORIZED", "请先登录", 401);
  const notes = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Note" WHERE "id" = ${noteId} AND "userId" = ${userId} FOR UPDATE
  `;
  if (notes.length !== 1) throw new AppError("NOT_FOUND", "小记不存在", 404);
  return tx.note.findUniqueOrThrow({ where: { id: noteId } });
};

const NOTE_REVISION_REASONS = new Set(["note_revision_superseded", "note_revision_cleared"]);

// Caller holds User -> Note locks. Source and lifecycle writes commit atomically.
export const syncNoteMemoryRevision = async (
  tx: PrismaClientLike,
  note: Note,
  metadata?: Prisma.InputJsonValue,
) => {
  const revisions = await tx.rawMemory.findMany({
    where: { userId: note.userId, sourceType: RawMemorySourceType.NOTE, sourceId: note.id },
    orderBy: { sourceRevision: "desc" },
  });
  const lifecycle = await tx.rawMemoryEvent.findMany({
    where: {
      userId: note.userId,
      rawMemoryId: { in: revisions.map((raw) => raw.id) },
      eventType: { in: [RawMemoryEventType.TOMBSTONE, RawMemoryEventType.REDACTION, RawMemoryEventType.RESTORED] },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const latest = revisions[0];
  const latestEvent = latest && lifecycle.find((event) => event.rawMemoryId === latest.id);
  const withdrawn = latestEvent && latestEvent.eventType !== RawMemoryEventType.RESTORED;
  // An edit/capture is not authority to undo an unrelated privacy withdrawal.
  if (withdrawn && !NOTE_REVISION_REASONS.has(latestEvent.reason ?? "")) return null;
  const eligible = !note.isDraft && Boolean(note.content.trim());
  const current = eligible && latest && latest.content === note.content && !withdrawn ? latest : null;
  const retired = revisions.filter((raw) => raw.id !== current?.id);
  for (const raw of retired) {
    const event = lifecycle.find((item) => item.rawMemoryId === raw.id);
    if (event && event.eventType !== RawMemoryEventType.RESTORED) continue;
    await tx.rawMemoryEvent.create({
      data: {
        userId: note.userId,
        rawMemoryId: raw.id,
        eventType: RawMemoryEventType.TOMBSTONE,
        reason: eligible ? "note_revision_superseded" : "note_revision_cleared",
        metadata: asJson({ source: "note_revision", noteId: note.id }),
        createdBy: MemoryActor.USER,
      },
    });
  }
  if (retired.length) {
    await tx.evidence.updateMany({
      where: { userId: note.userId, rawMemoryId: { in: retired.map((raw) => raw.id) }, status: EvidenceStatus.ACTIVE },
      data: { status: EvidenceStatus.SUPERSEDED },
    });
  }
  if (current || !eligible) return current;

  const payload = {
    noteId: note.id,
    content: note.content,
    moodName: note.moodName,
    moodIcon: note.moodIcon,
    mediaUrls: note.mediaUrls,
    recordDate: note.recordDate.toISOString(),
    coreEventIds: note.coreEventIds,
    emotionSliceIds: note.emotionSliceIds,
    generatedFromChatIds: note.generatedFromChatIds,
    isDraft: note.isDraft,
    createdAt: note.createdAt.toISOString(),
    updatedAt: note.updatedAt.toISOString(),
  };
  const rawMemory = await tx.rawMemory.create({
    data: {
      userId: note.userId,
      kind: RawMemoryKind.NOTE,
      sourceType: RawMemorySourceType.NOTE,
      sourceId: note.id,
      sourceRevision: (latest?.sourceRevision ?? 0) + 1,
      revisionOfRawMemoryId: latest?.id ?? null,
      content: note.content,
      payload: asJson(payload),
      metadata,
      occurredAt: note.recordDate,
    },
  });
  await createRawMemoryCreatedEvent({
    tx,
    userId: note.userId,
    rawMemoryId: rawMemory.id,
    metadata: metadata ?? asJson({ source: "note" }),
  });
  return rawMemory;
};

export const createRawMemoryFromNote = async ({
  noteId,
  metadata,
}: {
  noteId: string;
  metadata?: Prisma.InputJsonValue;
}) => {
  const captured = await prisma.$transaction(async (tx) => {
    const owner = await tx.note.findUniqueOrThrow({ where: { id: noteId }, select: { userId: true } });
    const note = await lockNoteForRevision(tx, owner.userId, noteId);
    return { note, rawMemory: await syncNoteMemoryRevision(tx, note, metadata) };
  });
  if (!captured.rawMemory) {
    if (captured.note.isDraft) throw new Error("Draft notes are not eligible for RawMemory until published.");
    if (!captured.note.content.trim()) throw new Error("Textless notes do not create text RawMemory.");
    throw new Error("Note memory remains withdrawn.");
  }
  await createRefinementJobForRawMemory({ rawMemoryId: captured.rawMemory.id }).catch(() => {
    console.error("refinement job note revision creation failed");
  });
  return captured.rawMemory;
};
