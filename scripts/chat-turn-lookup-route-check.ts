import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

const databaseUrl = process.env.CHAT_TURN_LOOKUP_TEST_DATABASE_URL?.trim();
assert(databaseUrl, "CHAT_TURN_LOOKUP_TEST_DATABASE_URL is required");
const database = new URL(databaseUrl);
assert(["postgresql:", "postgres:"].includes(database.protocol), "Expected PostgreSQL");
assert(["127.0.0.1", "[::1]"].includes(database.hostname), "Expected a loopback database");
assert.match(decodeURIComponent(database.pathname), /^\/[\w-]+_test$/iu);
assert(![...database.searchParams.keys()].some((key) => /^host(addr)?$/iu.test(key)), "Host override is not allowed");

async function main() {
  process.env.DATABASE_URL = databaseUrl;
  process.env.SESSION_SECRET = "synthetic-chat-turn-lookup-test-secret";
  process.env.AI_PROVIDER = "qwen";
  process.env.QWEN_API_KEY = "synthetic-turn-lookup-test";
  process.env.QWEN_BASE_URL = "https://turn-lookup-fixture.invalid/v1";
  const { prisma } = await import("../lib/prisma");
  const { createSession } = await import("../lib/auth");
  const { persistExecutionSystemMessage } = await import("../services/ai/chatReplyService");
  const { GET, POST } = await import("../app/api/chat/sessions/[sessionId]/messages/route");
  const ids: string[] = [];
  const originalFetch = globalThis.fetch;
  let forbiddenFetches = 0;
  globalThis.fetch = async () => {
    forbiddenFetches++;
    throw new Error("A history-only request must not call an external provider");
  };

  try {
    const [owner, other] = await prisma.$transaction([prisma.user.create({ data: {} }), prisma.user.create({ data: {} })]);
    ids.push(owner.id, other.id);
    const { token: ownerToken } = await createSession(owner.id);
    const { token: otherToken } = await createSession(other.id);
    const [session, otherSession] = await prisma.$transaction([
      prisma.chatSession.create({ data: { userId: owner.id } }),
      prisma.chatSession.create({ data: { userId: other.id } }),
    ]);

    const request = async (params: Record<string, string>, token = ownerToken) => {
      const url = new URL(`http://localhost/api/chat/sessions/${session.id}/messages`);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      const response = await GET(new NextRequest(url, { headers: { authorization: `Bearer ${token}` } }),
        { params: Promise.resolve({ sessionId: session.id }) });
      return { status: response.status, payload: await response.json() };
    };
    const history = await request({ historyOnly: "1", retryGreeting: "1" });
    assert.equal(history.status, 200);
    assert.deepEqual(history.payload.data.items, []);
    assert.equal(history.payload.data.turnResult, null);
    assert.equal(history.payload.data.greetingStatus, null);

    const createTurn = (prefix: string, createdAt = new Date()) => prisma.chatMessage.create({ data: {
      id: `${prefix}-${randomUUID()}`, userId: owner.id, sessionId: session.id, role: "USER", content: "合成的用户话轮。", createdAt,
    } });
    const turn = await createTurn("lookup-turn");
    const found = (turnId: string, extra: Record<string, string> = {}) =>
      request({ turnId, ...extra }).then(({ status, payload }) => {
        assert.equal(status, 200);
        assert.equal(payload.data.turnResult.turnId, turnId);
        return payload.data;
      });
    const awaiting = await found(turn.id);
    assert.equal(awaiting.turnResult.status, "unresolved");
    assert.equal(awaiting.turnResult.userMessage.id, turn.id);
    assert.equal(awaiting.turnResult.systemMessage, null);
    assert.equal(awaiting.turnResult.assistantMessage, null);
    assert.equal((await found(`missing-${randomUUID()}`)).turnResult.status, "not_found");

    const failure = await persistExecutionSystemMessage({ userId: owner.id, sessionId: session.id, systemStatus: {
      type: "system_status", code: "PROVIDER_ERROR", message: "这是已保存的合成失败状态。", retryable: true, turnId: turn.id,
    } });
    const failed = (await found(turn.id)).turnResult;
    assert.equal(failed.status, "failed");
    assert.equal(failed.systemMessage.id, failure.id);
    assert.equal(failed.systemMessage.content, failure.content);
    assert.equal(failed.systemMessage.interactionMetadata, undefined);
    assert.equal(failed.assistantMessage, null);
    assert.equal(failed.systemMessage.recoveryApology, undefined);

    const assistant = await prisma.chatMessage.create({ data: {
      userId: owner.id, sessionId: session.id, role: "ASSISTANT", replyToMessageId: turn.id, content: "这是后来保存的合成回复。",
    } });
    const unrelated = await createTurn("newer-turn", new Date(Date.now() + 1000));
    const resolved = await found(turn.id, { historyOnly: "1", pageSize: "1" });
    assert.equal(resolved.turnResult.status, "committed");
    assert.equal(resolved.turnResult.assistantMessage.id, assistant.id);
    assert.equal(resolved.turnResult.systemMessage, null);
    assert.equal(resolved.turnResult.assistantMessage.recoveryApology, undefined);
    assert(resolved.hasMore);
    assert.equal(resolved.items.length, 1);
    assert.equal(resolved.items[0].id, unrelated.id);

    const requestId = randomUUID();
    const attemptId = randomUUID();
    const winner = {
      attemptId, phase: "GENERATED", generation: { text: assistant.content, finalReplySource: "llm" },
    };
    const committedTrace = {
      phase: "COMMITTED", conversationId: session.id, turnId: turn.id, committedMessageId: assistant.id,
      requestId, planPreflight: { passed: true }, attempts: [winner],
    };
    const generation = await prisma.aiGeneration.create({ data: {
      userId: owner.id, sessionId: session.id, sourceType: "CHAT", sourceId: turn.id, turnId: turn.id,
      model: "fixture", promptVersion: "fixture", inputText: turn.content, outputText: assistant.content,
      requestId, attemptId, status: "GENERATED", executionTrace: committedTrace,
    } });
    const committedAt = new Date("2026-11-26T02:00:00+08:00");
    const reopenedAt = new Date("2026-11-26T04:00:00+08:00");
    await prisma.chatMessage.update({ where: { id: assistant.id }, data: {
      aiGenerationId: generation.id, createdAt: committedAt,
    } });
    assert.equal((await found(turn.id)).turnResult.assistantMessage.recoveryApology, undefined);

    const stages = [
      { stage: "classification", status: "ok", elapsedMs: 100 },
      { stage: "generation", status: "provider_failure", elapsedMs: 400 },
      { stage: "generation", status: "ok", elapsedMs: 900 },
    ];
    const publication = { version: 1, outcome: "ordinary", risk: { route: "ordinary" }, winnerAttemptId: attemptId, reviews: [], stages };
    const supervisedTrace = { ...committedTrace, publication };
    await prisma.aiGeneration.update({ where: { id: generation.id }, data: { executionTrace: supervisedTrace } });
    const recovered = (await found(turn.id)).turnResult.assistantMessage;
    assert.equal(recovered.recoveryApology, true);
    assert.equal(recovered.content, assistant.content);
    assert.equal(recovered.createdAt, committedAt.toISOString());
    assert.equal(reopenedAt.valueOf() - Date.parse(recovered.createdAt), 2 * 60 * 60 * 1000);
    assert.deepEqual(Object.keys(recovered).sort(), ["content", "createdAt", "id", "recoveryApology", "role", "status"]);
    const reopened = await request({ historyOnly: "1" });
    assert.equal(reopened.status, 200);
    const reopenedReply = reopened.payload.data.items.find((item: { id: string }) => item.id === assistant.id);
    assert.deepEqual({ content: reopenedReply.content, createdAt: reopenedReply.createdAt, recoveryApology: reopenedReply.recoveryApology },
      { content: recovered.content, createdAt: recovered.createdAt, recoveryApology: true });

    const replay = await POST(new NextRequest(`http://localhost/api/chat/sessions/${session.id}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ turnId: turn.id, content: turn.content }),
    }), { params: Promise.resolve({ sessionId: session.id }) });
    assert.equal(replay.status, 200);
    const replayedReply = (await replay.json()).data.assistantMessage;
    assert.equal(replayedReply.recoveryApology, true);
    assert.equal(replayedReply.createdAt, recovered.createdAt);

    await prisma.aiGeneration.update({ where: { id: generation.id }, data: { userId: other.id } });
    assert.equal((await found(turn.id)).turnResult.assistantMessage.recoveryApology, undefined);
    await prisma.aiGeneration.update({ where: { id: generation.id }, data: { userId: owner.id } });
    for (const trace of [
      { ...supervisedTrace, committedMessageId: "different-message" },
      { ...supervisedTrace, attempts: [{ ...winner, generation: { ...winner.generation, text: "不同正文" } }] },
      { ...supervisedTrace, publication: { ...publication, outcome: "safety_checked", risk: { route: "needs_safety_check" } } },
      { ...supervisedTrace, publication: { ...publication, outcome: "withheld" } },
      { ...supervisedTrace, publication: { ...publication, risk: { route: "uncertain" } } },
      { ...supervisedTrace, publication: { ...publication, stages: [stages[0], stages[2]] } },
      { ...supervisedTrace, publication: { ...publication, stages: [
        { stage: "classification", status: "timeout", elapsedMs: 400 }, stages[0], stages[2],
      ] } },
      { ...supervisedTrace, publication: { ...publication, stages: [
        stages[0], { stage: "generation", status: "invalid_generation", elapsedMs: 400 }, stages[2],
      ] } },
    ]) {
      await prisma.aiGeneration.update({ where: { id: generation.id }, data: { executionTrace: trace } });
      assert.equal((await found(turn.id)).turnResult.assistantMessage.recoveryApology, undefined);
    }
    await prisma.aiGeneration.update({ where: { id: generation.id }, data: { executionTrace: supervisedTrace } });
    await prisma.chatMessage.update({ where: { id: turn.id }, data: { contentDeletedAt: new Date() } });
    const afterSourceDeletion = await request({ historyOnly: "1" });
    assert.equal(afterSourceDeletion.status, 200);
    assert.equal(afterSourceDeletion.payload.data.items.find((item: { id: string }) => item.id === assistant.id)?.recoveryApology, undefined);

    const wrongScope = await createTurn("wrong-scope");
    await prisma.chatMessage.create({ data: {
      userId: other.id, sessionId: otherSession.id, role: "ASSISTANT", replyToMessageId: wrongScope.id, content: "合成的其他账号内容。",
    } });
    assert.equal((await found(wrongScope.id)).turnResult.status, "unresolved");
    assert.equal((await request({ turnId: turn.id }, otherToken)).status, 404);
    assert.equal((await request({ turnId: "!" })).status, 400);

    const retired = await createTurn("removed-turn");
    const removedReply = await prisma.chatMessage.create({ data: {
      userId: owner.id, sessionId: session.id, role: "ASSISTANT", replyToMessageId: retired.id,
      content: "此合成墓碑文本不能展示。", contentDeletedAt: new Date(),
    } });
    const removed = await found(retired.id);
    assert.equal(removed.turnResult.status, "unresolved");
    assert(!JSON.stringify(removed).includes(removedReply.content));
    const olderPage = await request({ historyOnly: "1", before: removedReply.id });
    assert.equal(olderPage.status, 200);
    assert(!JSON.stringify(olderPage.payload).includes(removedReply.content));

    assert.equal(forbiddenFetches, 0, "Neither history nor turn lookup may enter model generation");
    console.log("Authenticated chat history and exact turn lookup checks passed against isolated PostgreSQL.");
  } finally {
    globalThis.fetch = originalFetch;
    try {
      if (ids.length) await prisma.user.deleteMany({ where: { id: { in: ids } } });
    } finally {
      await prisma.$disconnect();
    }
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
