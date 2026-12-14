import { removeNoteUploadFile } from "@/app/api/uploads/notes/storage";
import { AppError } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { anonymizeCancellationFeedback } from "./cancellationFeedback";

export const drainAccountCancellationFiles = async (taskIds: string[]) => {
  const tasks = await prisma.accountCancellationFileDeletion.findMany({
    where: { id: { in: taskIds }, completedAt: null },
    select: { id: true, storageKey: true },
  });

  let pending = 0;
  for (const task of tasks) {
    try {
      const referenced = await prisma.noteUpload.findUnique({
        where: { storageKey: task.storageKey },
        select: { id: true },
      });
      if (referenced) {
        throw Object.assign(new Error("file_still_referenced"), { code: "FILE_STILL_REFERENCED" });
      }
      await removeNoteUploadFile(task.storageKey);
      await prisma.accountCancellationFileDeletion.deleteMany({ where: { id: task.id, completedAt: null } });
    } catch (error) {
      const code = error instanceof Error && "code" in error
        ? String((error as NodeJS.ErrnoException).code || "FILE_DELETE_FAILED")
        : "FILE_DELETE_FAILED";
      const retained = await prisma.accountCancellationFileDeletion.updateMany({
        where: { id: task.id, completedAt: null },
        data: { attempts: { increment: 1 }, lastErrorCode: code.slice(0, 64) },
      });
      pending += retained.count;
    }
  }
  return pending;
};

export const drainPendingAccountCancellationFiles = async (limit = 100) => {
  const tasks = await prisma.accountCancellationFileDeletion.findMany({
    where: { completedAt: null },
    orderBy: { createdAt: "asc" },
    take: Math.max(1, Math.min(limit, 500)),
    select: { id: true },
  });
  return {
    attempted: tasks.length,
    pending: await drainAccountCancellationFiles(tasks.map((task) => task.id)),
  };
};

export const cancelAccountData = async ({
  userId,
  phone,
  cancelCodeId,
}: {
  userId: string;
  phone: string | null;
  cancelCodeId: string | null;
}) => prisma.$transaction(async (tx) => {
  const lockedUsers = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE
  `;
  if (lockedUsers.length !== 1) throw new Error("account_cancellation_user_not_found");

  if (cancelCodeId) {
    await tx.verificationCode.update({
      where: { id: cancelCodeId },
      data: { consumedAt: new Date() },
    });
  }

  const originalFeedback = await tx.feedback.findMany({
    where: { userId }, select: { type: true, content: true },
  });
  const anonymousFeedback = originalFeedback.map(anonymizeCancellationFeedback).filter(row => row !== null);
  await tx.feedback.deleteMany({ where: { userId } });
  if (anonymousFeedback.length) await tx.feedback.createMany({ data: anonymousFeedback });
  const uploads = await tx.noteUpload.findMany({
    where: { userId },
    select: { storageKey: true },
  });
  const cleanupTasks = await Promise.all(
    uploads.map((upload) => tx.accountCancellationFileDeletion.upsert({
      where: { storageKey: upload.storageKey },
      create: { storageKey: upload.storageKey },
      update: {},
      select: { id: true },
    })),
  );
  await tx.verificationCode.deleteMany({
    where: { OR: [{ userId }, ...(phone ? [{ phone }] : [])] },
  });
  await tx.user.delete({ where: { id: userId } });
  return cleanupTasks.map((task) => task.id);
});

export const abandonIncompleteProfile = async ({
  userId,
  sessionTokenHash,
}: {
  userId: string;
  sessionTokenHash: string;
}) => prisma.$transaction(async (tx) => {
  const lockedUsers = await tx.$queryRaw<Array<{
    id: string;
    phone: string | null;
    nickname: string | null;
    avatarUrl: string | null;
    isProvisional: boolean;
    profileCompletedAt: Date | null;
  }>>`
    SELECT "id", "phone", "nickname", "avatarUrl", "isProvisional", "profileCompletedAt"
    FROM "User" WHERE "id" = ${userId} FOR UPDATE
  `;
  const user = lockedUsers[0];
  if (!user) throw new AppError("UNAUTHORIZED", "请先登录", 401);
  await tx.session.deleteMany({ where: { userId, tokenHash: sessionTokenHash } });

  const profileIsComplete = Boolean(
    user.nickname?.trim() && user.avatarUrl?.trim() && user.profileCompletedAt,
  );
  if (!user.isProvisional || profileIsComplete) {
    return { accountRemoved: false, cleanupTaskIds: [] as string[] };
  }

  await tx.feedback.deleteMany({ where: { userId } });
  const uploads = await tx.noteUpload.findMany({ where: { userId }, select: { storageKey: true } });
  const cleanupTasks = await Promise.all(uploads.map((upload) =>
    tx.accountCancellationFileDeletion.upsert({
      where: { storageKey: upload.storageKey },
      create: { storageKey: upload.storageKey },
      update: {},
      select: { id: true },
    }),
  ));
  await tx.verificationCode.deleteMany({
    where: { OR: [{ userId }, ...(user.phone ? [{ phone: user.phone }] : [])] },
  });
  await tx.user.delete({ where: { id: userId } });
  return { accountRemoved: true, cleanupTaskIds: cleanupTasks.map((task) => task.id) };
});
