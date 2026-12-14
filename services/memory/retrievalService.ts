import {
  Evidence,
  EvidenceStatus,
  EvidenceTargetType,
  RawMemory,
  RelationshipStatus,
  RelationshipVersion,
  SemanticMemoryStatus,
  SemanticMemoryVersion,
  TimelineEventStatus,
  TimelineEventVersion,
  UnderstandingStatus,
  UnderstandingVersion,
} from "@prisma/client";

import { prisma } from "@/lib/prisma";
import { getCurrentNoteMemoryIds } from "./noteMemoryVisibility";
import {
  StructuredMemoryItem,
  StructuredRagContext,
} from "@/services/understanding/understandingTypes";

type SemanticMemoryForContext = {
  id: string;
  userId: string;
  projectionEvidenceId: string | null;
  title: string;
  content: string;
  confidence: number;
  currentVersion: number;
  currentVersionId: string | null;
  lastUpdatedAt: Date;
  currentVersionRecord: SemanticMemoryVersion | null;
};

type TimelineEventForContext = {
  id: string;
  title: string;
  description: string | null;
  startDate: Date | null;
  confidence: number;
  currentVersionId: string | null;
  currentVersionRecord: TimelineEventVersion | null;
};

type RelationshipForContext = {
  id: string;
  displayName: string;
  relationshipType: string;
  identityLabel: string | null;
  influenceSummary: string | null;
  confidence: number;
  currentVersionId: string | null;
  updatedAt: Date;
  currentVersionRecord: RelationshipVersion | null;
};

type UnderstandingForContext = {
  id: string;
  title: string;
  understanding: string;
  category: string | null;
  confidence: number;
  currentVersionId: string | null;
  lastTouchedAt: Date;
  currentVersionRecord: UnderstandingVersion | null;
};

type EvidenceWithRawMemory = Evidence & { rawMemory: RawMemory | null };

type EvidenceByTargetKey = Map<string, EvidenceWithRawMemory | EvidenceWithRawMemory[]>;

type MemoryV2StructuredMemoryItem = StructuredMemoryItem & {
  origin: "v2";
  sourceType?: string;
  sourceId?: string;
  evidenceIds: string[];
  currentVersionId?: string | null;
  priority: number;
};

type SourceBackedStructuredMemoryItem = StructuredMemoryItem & {
  origin?: "v1" | "v2";
  sourceType?: string;
  sourceId?: string;
  evidenceIds?: string[];
  currentVersionId?: string | null;
  priority?: number;
};

const emptyStructuredRagContext = (retrievalReason: string): StructuredRagContext => ({
  recentMemories: [],
  similarMemories: [],
  coreEvents: [],
  activeHypotheses: [],
  counterEvidence: [],
  professionalGuidance: [],
  userFeedback: [],
  retrievalReason,
});

const sourceKeyForItem = (item: SourceBackedStructuredMemoryItem) =>
  item.sourceType && item.sourceId ? `${item.sourceType}:${item.sourceId}` : null;

const targetKey = (targetType: EvidenceTargetType, targetId: string) => `${targetType}:${targetId}`;

const scoreItem = (item: SourceBackedStructuredMemoryItem) => {
  const originScore = item.origin === "v2" ? 100 : 0;
  const evidenceScore = item.evidenceIds?.length ? 20 : 0;
  const currentVersionScore = item.currentVersionId ? 10 : 0;
  return item.priority ?? originScore + evidenceScore + currentVersionScore;
};

const mergeAndDedupeMemoryItems = ({
  v2Items,
  v1Items = [],
}: {
  v2Items: MemoryV2StructuredMemoryItem[];
  v1Items?: StructuredMemoryItem[];
}) => {
  const v2SourceKeys = new Set(v2Items.map(sourceKeyForItem).filter(Boolean));
  const chosenV1BySource = new Map<string, SourceBackedStructuredMemoryItem>();
  const passthrough: SourceBackedStructuredMemoryItem[] = [];

  for (const item of v1Items as SourceBackedStructuredMemoryItem[]) {
    const key = sourceKeyForItem(item);
    if (!key) {
      passthrough.push(item);
      continue;
    }
    if (v2SourceKeys.has(key)) continue;

    const existing = chosenV1BySource.get(key);
    if (!existing || scoreItem(item) >= scoreItem(existing)) {
      chosenV1BySource.set(key, item);
    }
  }

  return [...v2Items, ...chosenV1BySource.values(), ...passthrough].sort((left, right) => {
    const priorityDelta = scoreItem(right) - scoreItem(left);
    if (priorityDelta !== 0) return priorityDelta;
    return left.id.localeCompare(right.id);
  }) as StructuredMemoryItem[];
};

export const mapSemanticMemoryToStructuredRagContext = ({
  semanticMemories,
  understandings = [],
  relationships = [],
  timelineEvents = [],
  evidenceById,
  evidenceByTargetKey,
  v1Context,
}: {
  semanticMemories: SemanticMemoryForContext[];
  understandings?: UnderstandingForContext[];
  relationships?: RelationshipForContext[];
  timelineEvents?: TimelineEventForContext[];
  evidenceById?: Map<string, EvidenceWithRawMemory>;
  evidenceByTargetKey?: EvidenceByTargetKey;
  v1Context?: StructuredRagContext;
}): StructuredRagContext => {
  const evidenceFor = (type: EvidenceTargetType, id: string, fallbackId?: string | null) => {
    const linked = evidenceByTargetKey?.get(targetKey(type, id));
    const fallback = fallbackId ? evidenceById?.get(fallbackId) : undefined;
    return linked ? (Array.isArray(linked) ? linked : [linked]) : fallback ? [fallback] : [];
  };
  const understandingItems: MemoryV2StructuredMemoryItem[] = understandings.map((understanding) => {
    const currentVersion = understanding.currentVersionRecord;
    const evidences = evidenceFor(EvidenceTargetType.UNDERSTANDING, understanding.id);
    const evidence = evidences[0];
    const sourceType = evidences.length === 1 ? evidence?.rawMemory?.sourceType : undefined;
    const sourceId = evidences.length === 1 ? evidence?.rawMemory?.sourceId : undefined;
    const evidenceIds = evidences.map((item) => item.id);

    return {
      id: `memory-v2-understanding:${understanding.id}`,
      kind: "hypothesis",
      text: currentVersion?.understanding ?? understanding.understanding,
      occurredAt:
        evidence?.occurredAt?.toISOString() ??
        currentVersion?.createdAt.toISOString() ??
        understanding.lastTouchedAt.toISOString(),
      topics: [currentVersion?.category ?? understanding.category ?? "RAW_SEGMENT"],
      confidence: currentVersion?.confidence ?? understanding.confidence,
      reason: "memory_v2_understanding_current_version",
      origin: "v2",
      sourceType,
      sourceId,
      evidenceIds,
      currentVersionId: understanding.currentVersionId,
      priority: 300 + (evidenceIds.length ? 20 : 0) + (understanding.currentVersionId ? 10 : 0),
    };
  });

  const relationshipItems: MemoryV2StructuredMemoryItem[] = relationships.map((relationship) => {
    const currentVersion = relationship.currentVersionRecord;
    const evidences = evidenceFor(EvidenceTargetType.RELATIONSHIP, relationship.id);
    const evidence = evidences[0];
    const sourceType = evidences.length === 1 ? evidence?.rawMemory?.sourceType : undefined;
    const sourceId = evidences.length === 1 ? evidence?.rawMemory?.sourceId : undefined;
    const evidenceIds = evidences.map((item) => item.id);
    const displayName = currentVersion?.displayName ?? relationship.displayName;
    const relationshipType = currentVersion?.relationshipType ?? relationship.relationshipType;

    return {
      id: `memory-v2-relationship:${relationship.id}`,
      kind: "hypothesis",
      text:
        currentVersion?.influenceSummary ??
        relationship.influenceSummary ??
        `Relationship candidate: ${displayName} (${relationshipType})`,
      occurredAt:
        evidence?.occurredAt?.toISOString() ??
        currentVersion?.createdAt.toISOString() ??
        relationship.updatedAt.toISOString(),
      people: [displayName],
      topics: ["RELATIONSHIP_SUPPORTING", relationshipType],
      confidence: currentVersion?.confidence ?? relationship.confidence,
      reason: "memory_v2_relationship_supporting_current_version",
      origin: "v2",
      sourceType,
      sourceId,
      evidenceIds,
      currentVersionId: relationship.currentVersionId,
      priority: 240 + (evidenceIds.length ? 20 : 0) + (relationship.currentVersionId ? 10 : 0),
    };
  });

  const timelineItems: MemoryV2StructuredMemoryItem[] = timelineEvents.map((event) => {
    const currentVersion = event.currentVersionRecord;
    const evidences = evidenceFor(EvidenceTargetType.TIMELINE_EVENT, event.id);
    const evidence = evidences[0];
    const sourceType = evidences.length === 1 ? evidence?.rawMemory?.sourceType : undefined;
    const sourceId = evidences.length === 1 ? evidence?.rawMemory?.sourceId : undefined;
    const evidenceIds = evidences.map((item) => item.id);

    return {
      id: `memory-v2-timeline:${event.id}`,
      kind: "event",
      text: currentVersion?.description ?? event.description ?? currentVersion?.title ?? event.title,
      occurredAt:
        currentVersion?.startDate?.toISOString() ??
        event.startDate?.toISOString() ??
        evidence?.occurredAt?.toISOString() ??
        currentVersion?.createdAt.toISOString(),
      topics: ["TIMELINE_SUPPORTING"],
      confidence: currentVersion?.confidence ?? event.confidence,
      reason: "memory_v2_timeline_supporting_current_version",
      origin: "v2",
      sourceType,
      sourceId,
      evidenceIds,
      currentVersionId: event.currentVersionId,
      priority: 200 + (evidenceIds.length ? 20 : 0) + (event.currentVersionId ? 10 : 0),
    };
  });

  const semanticItems: MemoryV2StructuredMemoryItem[] = semanticMemories.map((memory) => {
    const currentVersion = memory.currentVersionRecord;
    const evidences = evidenceFor(EvidenceTargetType.SEMANTIC_MEMORY, memory.id, memory.projectionEvidenceId);
    const evidence = evidences[0];
    const sourceType = evidences.length === 1 ? evidence?.rawMemory?.sourceType : undefined;
    const sourceId = evidences.length === 1 ? evidence?.rawMemory?.sourceId : undefined;
    const evidenceIds = evidences.map((item) => item.id);

    return {
      id: `memory-v2:${memory.id}`,
      kind: "interpretation",
      text: currentVersion?.content ?? memory.content,
      occurredAt: evidence?.occurredAt?.toISOString() ?? currentVersion?.createdAt.toISOString() ?? memory.lastUpdatedAt.toISOString(),
      topics: ["RAW_SEGMENT"],
      confidence: currentVersion?.confidence ?? memory.confidence,
      reason: "memory_v2_raw_segment_current_version",
      origin: "v2",
      sourceType,
      sourceId,
      evidenceIds,
      currentVersionId: memory.currentVersionId,
      priority: 100 + (evidenceIds.length ? 20 : 0) + (memory.currentVersionId ? 10 : 0),
    };
  });
  const v2Items = [...understandingItems, ...relationshipItems, ...timelineItems, ...semanticItems];

  const v2Fragment = emptyStructuredRagContext(
    `memory_v2=understanding:${understandingItems.length},relationship:${relationshipItems.length},timeline:${timelineItems.length},raw_segment:${semanticItems.length}; dedupe=sourceType_sourceId_v2_priority`
  );
  v2Fragment.recentMemories = mergeAndDedupeMemoryItems({
    v2Items,
    v1Items: v1Context?.recentMemories,
  });

  if (!v1Context) return v2Fragment;

  return {
    ...v1Context,
    recentMemories: v2Fragment.recentMemories,
    retrievalReason: [v1Context.retrievalReason, v2Fragment.retrievalReason].filter(Boolean).join("; "),
  };
};

export const retrieveMemoryV2ContextForUser = async ({
  userId,
  v1Context,
  take = 20,
}: {
  userId: string;
  v1Context?: StructuredRagContext;
  take?: number;
}): Promise<StructuredRagContext> => {
  const semanticMemories = await prisma.semanticMemory.findMany({
    where: {
      userId,
      kind: "RAW_SEGMENT",
      status: { in: [SemanticMemoryStatus.ACTIVE, SemanticMemoryStatus.USER_CORRECTED] },
      currentVersionId: { not: null },
    },
    include: {
      currentVersionRecord: true,
    },
    orderBy: [{ currentVersion: "desc" }, { lastUpdatedAt: "desc" }],
    take,
  });
  const understandings = await prisma.understanding.findMany({
    where: {
      userId,
      status: {
        in: [
          UnderstandingStatus.OPEN,
          UnderstandingStatus.DEEPENING,
          UnderstandingStatus.USER_CORRECTED,
        ],
      },
      currentVersionId: { not: null },
    },
    include: {
      currentVersionRecord: true,
    },
    orderBy: [{ currentVersion: "desc" }, { lastTouchedAt: "desc" }],
    take,
  });
  const timelineEvents = await prisma.timelineEvent.findMany({
    where: {
      userId,
      status: {
        in: [TimelineEventStatus.ACTIVE, TimelineEventStatus.USER_CORRECTED],
      },
      currentVersionId: { not: null },
    },
    include: {
      currentVersionRecord: true,
    },
    orderBy: [{ currentVersion: "desc" }, { startDate: "desc" }, { createdAt: "desc" }],
    take,
  });
  const relationships = await prisma.relationship.findMany({
    where: {
      userId,
      status: {
        in: [
          RelationshipStatus.ACTIVE,
          RelationshipStatus.WEAKENED,
          RelationshipStatus.USER_CORRECTED,
        ],
      },
      currentVersionId: { not: null },
    },
    include: {
      currentVersionRecord: true,
    },
    orderBy: [{ currentVersion: "desc" }, { updatedAt: "desc" }],
    take,
  });

  const targets = [
    ...semanticMemories.map((item) => ({ type: EvidenceTargetType.SEMANTIC_MEMORY, versionType: EvidenceTargetType.SEMANTIC_MEMORY_VERSION, id: item.id, versionId: item.currentVersionId, fallback: item.projectionEvidenceId })),
    ...understandings.map((item) => ({ type: EvidenceTargetType.UNDERSTANDING, versionType: EvidenceTargetType.UNDERSTANDING_VERSION, id: item.id, versionId: item.currentVersionId, fallback: null })),
    ...timelineEvents.map((item) => ({ type: EvidenceTargetType.TIMELINE_EVENT, versionType: EvidenceTargetType.TIMELINE_EVENT_VERSION, id: item.id, versionId: item.currentVersionId, fallback: null })),
    ...relationships.map((item) => ({ type: EvidenceTargetType.RELATIONSHIP, versionType: EvidenceTargetType.RELATIONSHIP_VERSION, id: item.id, versionId: item.currentVersionId, fallback: null })),
  ];
  // Parent links may include old versions. Current-version provenance is
  // authoritative; use parent links only for older records without version links.
  const links = targets.length ? await prisma.memoryEvidenceLink.findMany({
    where: {
      userId,
      OR: targets.flatMap((target) => [
        { targetType: target.type, targetId: target.id },
        ...(target.versionId ? [{ targetType: target.versionType, targetId: target.versionId }] : []),
      ]),
    },
  }) : [];
  const idsByTarget = new Map<string, string[]>();
  for (const target of targets) {
    const versionLinks = links.filter((link) => link.userId === userId && link.targetType === target.versionType && link.targetId === target.versionId);
    const parentLinks = links.filter((link) => link.userId === userId && link.targetType === target.type && link.targetId === target.id);
    const ids = (versionLinks.length ? versionLinks : parentLinks).map((link) => link.evidenceId);
    if (!versionLinks.length && target.fallback) ids.push(target.fallback);
    idsByTarget.set(targetKey(target.type, target.id), [...new Set(ids)]);
  }
  const allIds = [...new Set([...idsByTarget.values()].flat())];
  const evidenceRecords = allIds.length ? await prisma.evidence.findMany({
    where: { userId, id: { in: allIds } },
    include: { rawMemory: true },
  }) : [];
  const allowedRawIds = await getCurrentNoteMemoryIds(prisma, evidenceRecords.flatMap((evidence) =>
    evidence.userId === userId && evidence.rawMemory?.userId === userId ? [evidence.rawMemory] : []
  ));
  const evidenceById = new Map(evidenceRecords.filter((evidence) =>
    evidence.userId === userId && evidence.status === EvidenceStatus.ACTIVE &&
    evidence.rawMemory?.userId === userId && allowedRawIds.has(evidence.rawMemory.id)
  ).map((evidence) => [evidence.id, evidence]));
  const evidenceByTargetKey: EvidenceByTargetKey = new Map();
  for (const [key, ids] of idsByTarget) {
    // One surviving source cannot vouch for a cached text also based on a
    // withdrawn note. Keep all history/independent sources; omit that version.
    if (ids.length && ids.every((id) => evidenceById.has(id))) {
      evidenceByTargetKey.set(key, ids.map((id) => evidenceById.get(id)!));
    }
  }
  const eligible = (type: EvidenceTargetType, id: string) => evidenceByTargetKey.has(targetKey(type, id));
  return mapSemanticMemoryToStructuredRagContext({
    semanticMemories: semanticMemories.filter((item) => eligible(EvidenceTargetType.SEMANTIC_MEMORY, item.id) &&
      item.currentVersionRecord?.userId === userId && item.currentVersionRecord.id === item.currentVersionId &&
      item.currentVersionRecord.semanticMemoryId === item.id),
    understandings: understandings.filter((item) => eligible(EvidenceTargetType.UNDERSTANDING, item.id) &&
      item.currentVersionRecord?.userId === userId && item.currentVersionRecord.id === item.currentVersionId &&
      item.currentVersionRecord.understandingId === item.id),
    relationships: relationships.filter((item) => eligible(EvidenceTargetType.RELATIONSHIP, item.id) &&
      item.currentVersionRecord?.userId === userId && item.currentVersionRecord.id === item.currentVersionId &&
      item.currentVersionRecord.relationshipId === item.id),
    timelineEvents: timelineEvents.filter((item) => eligible(EvidenceTargetType.TIMELINE_EVENT, item.id) &&
      item.currentVersionRecord?.userId === userId && item.currentVersionRecord.id === item.currentVersionId &&
      item.currentVersionRecord.timelineEventId === item.id),
    evidenceById,
    evidenceByTargetKey,
    v1Context,
  });
};
