import { Prisma, RawMemory, RawMemoryEventType, RawMemorySourceType } from "@prisma/client";

export type NoteMemoryRecord = Pick<RawMemory,
  "id" | "userId" | "sourceType" | "sourceId" | "sourceRevision" | "content"
>;

const sourceKey = (userId: string, sourceId: string) => `${userId}\0${sourceId}`;

// Historical note revisions remain addressable for audit, but only the current
// owned, nonempty note revision is eligible as evidence for a new reply.
export const getCurrentNoteMemoryIds = async (
  db: Prisma.TransactionClient,
  records: readonly NoteMemoryRecord[],
): Promise<Set<string>> => {
  const allowed = new Set(records.filter((raw) => raw.sourceType !== RawMemorySourceType.NOTE).map((raw) => raw.id));
  const noteRecords = records.filter((raw) => raw.sourceType === RawMemorySourceType.NOTE);
  if (!noteRecords.length) return allowed;
  const sources = [...new Map(noteRecords.map((raw) => [sourceKey(raw.userId, raw.sourceId), raw])).values()];
  const [notes, latest, events] = await Promise.all([
    db.note.findMany({
      where: { OR: sources.map((raw) => ({ userId: raw.userId, id: raw.sourceId })) },
      select: { id: true, userId: true, content: true, isDraft: true },
    }),
    db.rawMemory.findMany({
      where: { sourceType: RawMemorySourceType.NOTE, OR: sources.map((raw) => ({ userId: raw.userId, sourceId: raw.sourceId })) },
      orderBy: [{ sourceRevision: "desc" }, { id: "desc" }],
      distinct: ["userId", "sourceId"],
      select: { id: true, userId: true, sourceId: true, sourceRevision: true },
    }),
    db.rawMemoryEvent.findMany({
      where: {
        OR: noteRecords.map((raw) => ({ userId: raw.userId, rawMemoryId: raw.id })),
        eventType: { in: [RawMemoryEventType.TOMBSTONE, RawMemoryEventType.REDACTION, RawMemoryEventType.RESTORED] },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      distinct: ["rawMemoryId"],
      select: { rawMemoryId: true, eventType: true },
    }),
  ]);
  const notesBySource = new Map(notes.map((note) => [sourceKey(note.userId, note.id), note]));
  const latestBySource = new Map(latest.map((raw) => [sourceKey(raw.userId, raw.sourceId), raw]));
  const eventByRaw = new Map(events.map((event) => [event.rawMemoryId, event.eventType]));
  for (const raw of noteRecords) {
    const key = sourceKey(raw.userId, raw.sourceId);
    const note = notesBySource.get(key);
    const current = latestBySource.get(key);
    const lifecycle = eventByRaw.get(raw.id);
    if (note && !note.isDraft && note.content.trim() && note.content === raw.content &&
      current?.id === raw.id && current.sourceRevision === raw.sourceRevision &&
      lifecycle !== RawMemoryEventType.TOMBSTONE && lifecycle !== RawMemoryEventType.REDACTION) {
      allowed.add(raw.id);
    }
  }
  return allowed;
};

export const isCurrentNoteMemory = async (db: Prisma.TransactionClient, raw: NoteMemoryRecord) =>
  (await getCurrentNoteMemoryIds(db, [raw])).has(raw.id);

// Use only inside a write transaction, before checking currentness. This shares
// the edit/cancellation lock order so a late worker cannot republish old text.
export const lockNoteMemorySource = async (tx: Prisma.TransactionClient, raw: NoteMemoryRecord) => {
  if (raw.sourceType !== RawMemorySourceType.NOTE) return;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${raw.userId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "Note" WHERE "id" = ${raw.sourceId} AND "userId" = ${raw.userId} FOR UPDATE`;
};
