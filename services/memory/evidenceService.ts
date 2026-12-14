import {
  EvidenceRole,
  EvidenceSourceKind,
  EvidenceTargetType,
  EvidenceType,
  Prisma,
} from "@prisma/client";

import { prisma } from "@/lib/prisma";
import { isCurrentNoteMemory, lockNoteMemorySource } from "./noteMemoryVisibility";

export const createEvidenceFromRawMemory = async ({
  rawMemoryId,
  evidenceType = EvidenceType.RAW_SEGMENTATION,
  evidenceText,
  confidence = 0.5,
  weight = 0.5,
}: {
  rawMemoryId: string;
  evidenceType?: EvidenceType;
  evidenceText?: string;
  confidence?: number;
  weight?: number;
}) => {
  const write = () => prisma.$transaction(async (tx) => {
    const rawMemory = await tx.rawMemory.findUniqueOrThrow({
      where: { id: rawMemoryId },
    });
    // Serialize NOTE evidence creation with edits; a queued old worker may finish late.
    await lockNoteMemorySource(tx, rawMemory);
    if (!(await isCurrentNoteMemory(tx, rawMemory))) {
      throw Object.assign(new Error("Note memory is no longer current."), { code: "NOTE_MEMORY_NOT_CURRENT" });
    }
    return tx.evidence.upsert({
      where: {
        userId_rawMemoryId_evidenceType: {
          userId: rawMemory.userId,
          rawMemoryId: rawMemory.id,
          evidenceType,
        },
      },
      create: {
        userId: rawMemory.userId,
        sourceKind: EvidenceSourceKind.RAW_MEMORY,
        sourceId: rawMemory.id,
        rawMemoryId: rawMemory.id,
        evidenceType,
        evidenceText,
        occurredAt: rawMemory.occurredAt,
        confidence,
        weight,
      },
      update: {},
    });
  });
  try {
    return await write();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      // Retry in a new transaction; a unique conflict aborts the first one in PostgreSQL.
      return write();
    }
    throw error;
  }
};

export const linkEvidenceToTarget = async ({
  evidenceId,
  targetType,
  targetId,
  role = EvidenceRole.SOURCE,
}: {
  evidenceId: string;
  targetType: EvidenceTargetType;
  targetId: string;
  role?: EvidenceRole;
}) => {
  const evidence = await prisma.evidence.findUniqueOrThrow({
    where: { id: evidenceId },
    select: { id: true, userId: true },
  });

  const existing = await prisma.memoryEvidenceLink.findUnique({
    where: {
      evidenceId_targetType_targetId_role: {
        evidenceId: evidence.id,
        targetType,
        targetId,
        role,
      },
    },
  });
  if (existing) return existing;

  try {
    return await prisma.memoryEvidenceLink.create({
      data: {
        userId: evidence.userId,
        evidenceId: evidence.id,
        targetType,
        targetId,
        role,
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const racedExisting = await prisma.memoryEvidenceLink.findUnique({
        where: {
          evidenceId_targetType_targetId_role: {
            evidenceId: evidence.id,
            targetType,
            targetId,
            role,
          },
        },
      });
      if (racedExisting) return racedExisting;
    }
    throw error;
  }
};

export const listEvidenceForTarget = async ({
  targetType,
  targetId,
  role,
}: {
  targetType: EvidenceTargetType;
  targetId: string;
  role?: EvidenceRole;
}) =>
  prisma.memoryEvidenceLink.findMany({
    where: {
      targetType,
      targetId,
      ...(role ? { role } : {}),
    },
    include: {
      evidence: true,
    },
    orderBy: { createdAt: "asc" },
  });
