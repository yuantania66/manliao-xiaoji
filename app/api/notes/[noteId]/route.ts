import { NextRequest } from "next/server";

import { failFromError, ok } from "@/lib/api-response";
import { requireUser } from "@/lib/auth";
import { AppError } from "@/lib/errors";
import { readJsonObject as readJson } from "@/lib/validation";
import { prisma } from "@/lib/prisma";
import { RawMemorySourceType } from "@prisma/client";
import { drainAccountCancellationFiles } from "@/services/auth/accountCancellationService";
import { lockNoteForRevision, syncNoteMemoryRevision } from "@/services/memory/rawMemoryService";
import { createRefinementJobForRawMemory } from "@/services/memory/refinementJobService";

const serializeNote = (note: {
  id: string;
  content: string;
  moodName: string | null;
  moodIcon: string | null;
  mediaUrls: unknown;
  recordDate: Date;
  createdAt: Date;
  updatedAt: Date;
}) => ({
  id: note.id,
  content: note.content,
  moodName: note.moodName,
  moodIcon: note.moodIcon,
  mediaUrls: Array.isArray(note.mediaUrls) ? note.mediaUrls : [],
  recordDate: note.recordDate.toISOString().slice(0, 10),
  createdAt: note.createdAt.toISOString(),
  updatedAt: note.updatedAt.toISOString(),
});

const findOwnedNote = async (noteId: string, userId: string) => {
  const note = await prisma.note.findFirst({
    where: { id: noteId, userId },
    select: {
      id: true,
      content: true,
      moodName: true,
      moodIcon: true,
      mediaUrls: true,
      recordDate: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  if (!note) throw new AppError("NOT_FOUND", "小记不存在", 404);
  return note;
};

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ noteId: string }> }
) {
  try {
    const user = await requireUser(request);
    const { noteId } = await context.params;
    const note = await findOwnedNote(noteId, user.id);
    return ok(serializeNote(note));
  } catch (error) {
    return failFromError(error);
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ noteId: string }> }
) {
  try {
    const user = await requireUser(request);
    const { noteId } = await context.params;
    await findOwnedNote(noteId, user.id);
    const body = await readJson(request);
    if (typeof body.content !== "string") {
      throw new AppError("VALIDATION_ERROR", "content 必须是字符串", 400, { field: "content" });
    }
    const content = body.content.trim();
    if (content.length > 500) {
      throw new AppError("VALIDATION_ERROR", "content 不能超过 500 个字符", 400, { field: "content", maxLength: 500 });
    }
    const { note, rawMemoryId } = await prisma.$transaction(async (tx) => {
      const current = await lockNoteForRevision(tx, user.id, noteId);
      if (!content && (!Array.isArray(current.mediaUrls) || current.mediaUrls.length === 0)) {
        throw new AppError("VALIDATION_ERROR", "文字和图片至少需要一项", 400);
      }
      const note = current.content === content
        ? current
        : await tx.note.update({ where: { id: noteId }, data: { content } });
      const rawMemory = await syncNoteMemoryRevision(tx, note, { source: "note_edit" });
      return { note, rawMemoryId: rawMemory?.id };
    });
    if (rawMemoryId) {
      await createRefinementJobForRawMemory({ rawMemoryId }).catch(() => {
        console.error("refinement job note revision creation failed");
      });
    }

    return ok(serializeNote(note));
  } catch (error) {
    return failFromError(error);
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ noteId: string }> }
) {
  try {
    const user = await requireUser(request);
    const { noteId } = await context.params;
    const cleanupTaskIds = await prisma.$transaction(async (tx) => {
      // Match account cancellation's lock order before touching its shared queue.
      const users = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "User" WHERE "id" = ${user.id} FOR UPDATE
      `;
      if (users.length !== 1) throw new AppError("UNAUTHORIZED", "请先登录", 401);
      const notes = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Note" WHERE "id" = ${noteId} AND "userId" = ${user.id} FOR UPDATE
      `;
      if (notes.length !== 1) throw new AppError("NOT_FOUND", "小记不存在", 404);

      const uploads = await tx.noteUpload.findMany({
        where: { noteId, userId: user.id },
        select: { id: true, storageKey: true },
      });
      const tasks = await Promise.all(uploads.map((upload) => tx.accountCancellationFileDeletion.upsert({
        where: { storageKey: upload.storageKey },
        create: { storageKey: upload.storageKey },
        update: {},
        select: { id: true },
      })));
      // Revoke the upload in this transaction, before Note's SetNull cascade.
      // It must never become an unbound upload eligible for another note.
      const removed = await tx.noteUpload.deleteMany({
        where: { id: { in: uploads.map((upload) => upload.id) }, noteId, userId: user.id },
      });
      if (removed.count !== uploads.length) throw new AppError("CONFLICT", "图片状态已变化，请稍后重试", 409);
      await tx.rawMemory.deleteMany({ where: { userId: user.id, sourceType: RawMemorySourceType.NOTE, sourceId: noteId } });
      await tx.note.delete({ where: { id: noteId } });
      return tasks.map((task) => task.id);
    });
    // The durable tasks already committed. Cleanup outages must not turn a
    // completed logical deletion into a failed request; the worker can retry.
    await drainAccountCancellationFiles(cleanupTaskIds).catch(() => {
      console.error("note media cleanup deferred");
    });
    return ok({ deleted: true });
  } catch (error) {
    return failFromError(error);
  }
}
