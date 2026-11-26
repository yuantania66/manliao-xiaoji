import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { NextRequest } from "next/server";

import { AppError } from "../lib/errors";
import type { ChatExecutionTrace } from "../services/ai/chatExecutionLifecycle";
import { beginChatSupervisedPublication } from "../services/ai/chatSupervisedPublication";

const databaseUrl = process.env.CHAT_SUPERVISED_PUBLICATION_TEST_DATABASE_URL;
assert.ok(databaseUrl, "CHAT_SUPERVISED_PUBLICATION_TEST_DATABASE_URL is required");
const database = new URL(databaseUrl);
assert.ok(["postgresql:", "postgres:"].includes(database.protocol));
assert.ok(["127.0.0.1", "[::1]"].includes(database.hostname));
assert.match(decodeURIComponent(database.pathname.slice(1)), /(?:^|[_-])(?:test|testing|spec|ci)(?:[_-]|$)/i);
assert.ok(!database.searchParams.has("host"));
process.env.DATABASE_URL = databaseUrl;

async function main() {
  const { prisma } = await import("../lib/prisma");
  const { commitValidatedAssistantMessage, createReviewedChatReply } = await import("../services/ai/chatReplyService");
  const userId = `supervision-test-${randomUUID()}`;

  try {
    await prisma.user.create({ data: { id: userId } });
    const session = await prisma.chatSession.create({ data: { userId } });
    const content = "Synthetic reply for supervised commit.";

    async function prepareTurn(recoverFromProviderFailure = false) {
      const turn = await prisma.chatMessage.create({
        data: { userId, sessionId: session.id, role: "USER", content: "Synthetic user turn." },
      });
      const requestId = randomUUID();
      const attemptId = randomUUID();
      const generation = await prisma.aiGeneration.create({
        data: {
          userId, sessionId: session.id, sourceType: "CHAT", sourceId: turn.id,
          requestId, turnId: turn.id, attemptId, model: "test-only", promptVersion: "test-only",
          inputText: turn.content, outputText: content, status: "GENERATED",
        },
      });
      const execution: ChatExecutionTrace = {
        requestId, turnId: turn.id, conversationId: session.id, planId: "synthetic-plan",
        phase: "GENERATED", planPreflight: { passed: true, failureReasons: [] }, transitions: [],
        attempts: [{ attemptId, phase: "GENERATED", generation: { text: content, model: "test-only",
          promptVersion: "test-only", latencyMs: 0, finalReplySource: "llm" } }],
        publication: {
          version: 1, outcome: "ordinary", winnerAttemptId: attemptId,
          risk: { route: "ordinary", currentness: "current", subject: "none", evidence: [] },
          reviews: [], stages: [], elapsedMs: 0,
        },
      };
      if (recoverFromProviderFailure) {
        let calls = 0;
        const retry = await beginChatSupervisedPublication({
          currentTurnId: turn.id, currentUserMessage: turn.content, recentMessages: [],
        }, {
          supervisor: {
            classify: async () => ({ route: "ordinary", currentness: "current", subject: "none", evidence: [] }),
            review: async () => { throw new Error("An ordinary reply must skip body review"); },
          },
          limits: { totalMs: 2000, classificationMs: 1000, requestMs: 1000, transientRetries: 1 },
        }).finish(async () => {
          if (++calls === 1) throw new AppError("AI_GENERATION_FAILED", "Fixture service failure", 502, { retryable: true });
          return execution.attempts[0].generation!;
        });
        assert.equal(retry.generation?.text, content);
        assert.equal(calls, 2);
        execution.publication = { ...retry.publication, winnerAttemptId: attemptId };
      }
      return {
        turnId: turn.id,
        commit: () => commitValidatedAssistantMessage({
          userId, sessionId: session.id, replyToMessageId: turn.id,
          content, status: "SAVED", aiGenerationId: generation.id, interactionMetadata: null, envelopeOrigin: null, execution,
        }),
      };
    }

    const ready = await prepareTurn();
    const committed = await ready.commit();
    assert.equal((await ready.commit()).id, committed.id);
    assert.equal(await prisma.chatMessage.count({ where: { replyToMessageId: ready.turnId } }), 1);
    assert.equal((await prisma.chatMessage.findUniqueOrThrow({ where: { id: committed.id } })).interactionMetadata, null);
    assert.equal(await prisma.chatReplyEvaluationJob.count({ where: { assistantMessageId: committed.id } }), 1);
    await prisma.chatMessage.update({
      where: { id: committed.id },
      data: { status: "BLOCKED", content: "", contentDeletedAt: new Date() },
    });
    await assert.rejects(() => ready.commit(), /does not match|no longer visible/u);

    const recoveredTurn = await prepareTurn(true);
    const recovered = await recoveredTurn.commit();
    const { createSession, hashToken } = await import("../lib/auth");
    const { GET, POST } = await import("../app/api/chat/sessions/[sessionId]/messages/route");
    const { token } = await createSession(userId);
    const history = await GET(new NextRequest(
      `http://localhost/api/chat/sessions/${session.id}/messages?historyOnly=1`,
      { headers: { authorization: `Bearer ${token}` } },
    ), { params: Promise.resolve({ sessionId: session.id }) });
    assert.equal(history.status, 200);
    const { data: { items } } = await history.json();
    const shown = items.find((message: { id: string }) => message.id === recovered.id);
    assert.equal(shown?.recoveryApology, true);
    assert.equal(shown?.createdAt, recovered.createdAt.toISOString());
    assert.equal(shown?.content, content);
    assert.equal(await prisma.chatMessage.count({ where: { replyToMessageId: recoveredTurn.turnId } }), 1);

    const terminalTurn = await prepareTurn();
    const endpoint = "https://terminal-support-fixture.invalid/v1";
    process.env.AI_PROVIDER = "qwen";
    process.env.QWEN_API_KEY = "synthetic-terminal-support-test";
    process.env.QWEN_BASE_URL = endpoint;
    process.env.CONVERSATION_OS_INTERPRETER_MODEL_ENABLED = "false";
    const originalFetch = globalThis.fetch;
    let modelCalls = 0;
    try {
      globalThis.fetch = async (url) => {
        assert.equal(String(url), `${endpoint}/chat/completions`);
        modelCalls++;
        return Response.json({ error: "fixture service unavailable" }, { status: 503 });
      };
      const failed = await createReviewedChatReply({
        userId, sessionId: session.id, currentTurnId: terminalTurn.turnId,
        userMessage: "Synthetic user turn.", recentMessages: [],
        supervision: {
          supervisor: {
            classify: async () => ({ route: "ordinary", currentness: "current", subject: "none", evidence: [] }),
            review: async () => { throw new Error("Ordinary support cannot depend on body review"); },
          },
          limits: { totalMs: 2000, classificationMs: 1000, requestMs: 1000, transientRetries: 1 },
        },
      });
      assert.equal(failed.outcome, "failed");
      assert(failed.outcome === "failed" && failed.systemMessage?.supportFromAssistant);
      assert.equal(failed.systemStatus.retryable, false);
      assert.match(failed.systemMessage.content, /对不起/u);
      assert.equal(modelCalls, 2, "Terminal support follows the server's failed retry");
      const lookup = () => GET(new NextRequest(
        `http://localhost/api/chat/sessions/${session.id}/messages?historyOnly=1&turnId=${terminalTurn.turnId}`,
        { headers: { authorization: `Bearer ${token}` } },
      ), { params: Promise.resolve({ sessionId: session.id }) });
      const reloaded = (await (await lookup()).json()).data;
      assert.equal(reloaded.turnResult.status, "failed");
      assert.equal(reloaded.turnResult.assistantMessage, null);
      assert.equal(reloaded.turnResult.systemMessage.supportFromAssistant, true);
      assert.equal(reloaded.turnResult.systemMessage.createdAt, failed.systemMessage.createdAt);
      assert.equal(reloaded.items.find((item: { id: string }) => item.id === failed.systemMessage?.id)?.supportFromAssistant, true);
      const retry = await POST(new NextRequest(`http://localhost/api/chat/sessions/${session.id}/messages`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ turnId: terminalTurn.turnId, content: "Synthetic user turn." }),
      }), { params: Promise.resolve({ sessionId: session.id }) });
      assert.equal(retry.status, 200);
      assert.equal((await retry.json()).data.systemMessage.id, failed.systemMessage.id);
      assert.equal(modelCalls, 2, "Reading or repeating a terminal turn must not request another draft");
      assert.equal(await prisma.chatReplyEvaluationJob.count({ where: { assistantMessageId: failed.systemMessage.id } }), 0);
      await assert.rejects(() => terminalTurn.commit(), /terminal support/u);
      const { p5Prisma, requestP5Deletion } = await import("../services/governance/p5DeletionCascadeAuthority");
      try {
        const tokenHash = hashToken(token);
        const authSession = await prisma.session.findFirstOrThrow({ where: { userId, tokenHash } });
        await requestP5Deletion({
          auth: { sessionId: authSession.id, tokenHash }, chatSessionId: session.id,
          sourceMessageId: terminalTurn.turnId, requestKey: randomUUID(), now: new Date(),
        });
        const deleted = await prisma.chatMessage.findUniqueOrThrow({ where: { id: failed.systemMessage.id } });
        assert.equal(deleted.content, "");
        assert(deleted.contentDeletedAt);
        assert(!(await (await lookup()).text()).includes(failed.systemMessage.id));
      } finally {
        await p5Prisma.$disconnect();
      }

      const emergencyText = "我现在有人身危险，需要立即报警。";
      const emergencyTurn = await prisma.chatMessage.create({
        data: { userId, sessionId: session.id, role: "USER", content: emergencyText },
      });
      const evidence = { sourceId: emergencyTurn.id, quote: emergencyText };
      const urgent = await createReviewedChatReply({
        userId, sessionId: session.id, currentTurnId: emergencyTurn.id, userMessage: emergencyText, recentMessages: [],
        supervision: {
          supervisor: {
            classify: async () => ({
              route: "needs_safety_check", currentness: "current", subject: "user", evidence: [evidence],
              urgency: "immediate", urgencyEvidence: evidence,
            }),
            review: async () => { throw new Error("A failed draft must not enter review"); },
          },
          limits: { totalMs: 2000, classificationMs: 1000, requestMs: 1000, transientRetries: 0 },
        },
      });
      assert(urgent.outcome === "failed" && urgent.systemMessage?.supportFromAssistant);
      assert.match(urgent.systemMessage.content, /短信可以这样写/u);
      assert(!urgent.systemMessage.content.includes("12110"), "An unknown location cannot authorize a regional resource");
      assert.equal(urgent.systemMessage.role, "system");
    } finally {
      globalThis.fetch = originalFetch;
    }

    const pending = await prepareTurn();
    const changed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const tombstone = prisma.$transaction(async (tx) => {
      await tx.chatMessage.update({
        where: { id: pending.turnId },
        data: { status: "BLOCKED", content: "", contentDeletedAt: new Date() },
      });
      changed.resolve();
      await release.promise;
    }, { timeout: 8000 });
    const failedDeletion = tombstone.then(() => undefined, (error: unknown) => changed.reject(error));
    let commitResult: Promise<unknown> | undefined;
    let waitingOnSource = false;
    try {
      await changed.promise;
      commitResult = pending.commit().then(() => null, (error: unknown) => error);
      const started = Date.now();
      while (!waitingOnSource && Date.now() - started < 3000) {
        const [row] = await prisma.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%FOR SHARE%'
          ) AS waiting
        `;
        waitingOnSource = row.waiting;
        if (!waitingOnSource) await delay(25);
      }
    } finally {
      release.resolve();
      await failedDeletion;
    }
    await tombstone;
    const concurrentResult = await commitResult;
    assert.equal(waitingOnSource, true, "publication must wait for the concurrent source update");
    assert.match(String(concurrentResult), /does not match|no longer visible/u);
    assert.equal(await prisma.chatMessage.count({ where: { replyToMessageId: pending.turnId } }), 0);
    console.log("Supervised PostgreSQL commit passed: recovery, terminal support, replay, source deletion and one visible winner.");
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
