import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import "next/dist/server/node-environment-baseline.js";
import type { WorkStore } from "next/dist/server/app-render/work-async-storage.external";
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
    let intentCalls = 0;
    let draftCalls = 0;
    try {
      globalThis.fetch = async (url, init) => {
        assert.equal(String(url), `${endpoint}/chat/completions`);
        const { messages } = JSON.parse(String(init?.body));
        if (messages[0]?.content.includes("[chat-turn-intent]")) {
          intentCalls++;
          return Response.json({ choices: [{ message: { content: '{"intent":"share","context":"none","recentIds":[]}' } }] });
        }
        draftCalls++;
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
      assert.equal(intentCalls, 1);
      assert.equal(draftCalls, 1, "An ordinary draft failure must not dispatch a fourth model request");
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
      assert.equal(intentCalls, 1);
      assert.equal(draftCalls, 1, "Reading or repeating a terminal turn must not request another draft");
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

      const { chatSupervisionWaitMs, startChatSupervision } = await import("../services/ai/chatSupervisionPreview");
      const { workAsyncStorage } = await import("next/dist/server/app-render/work-async-storage.external.js");
      const { POST: openGuestSession } = await import("../app/api/chat/guest/session/route");
      const { POST: sendGuestReply } = await import("../app/api/chat/guest/route");
      const environment: Record<string, string | undefined> = process.env;
      const modeKeys = ["NODE_ENV", "APP_ENV", "CHAT_SUPERVISION_PREVIEW", "CHAT_SUPERVISION_ENABLED"] as const;
      const originalMode = modeKeys.map((key) => environment[key]);
      const setMode = (...values: Array<string | undefined>) => {
        for (const [index, key] of modeKeys.entries()) {
          const value = values[index];
          if (value === undefined) delete environment[key];
          else environment[key] = value;
        }
      };
      const realNow = performance.now.bind(performance);
      let elapsedOffset = 0;
      let expireDuringIntent = false;
      const nowDescriptor = Object.getOwnPropertyDescriptor(performance, "now");
      try {
        for (const mode of [
          ["development", "development", undefined, "true"],
          ["development", "production", "true", "true"],
          ["production", "development", "true", "true"],
          ["production", undefined, "true", "true"],
          ["production", "production", "true", undefined],
          ["production", "production", "true", "false"],
          ["production", "production", "true", "TRUE"],
        ]) {
          setMode(...mode);
          assert.equal(chatSupervisionWaitMs(), undefined);
          assert.equal(startChatSupervision(), undefined);
        }
        const expectedLimits = {
          totalMs: 18_000, classificationMs: 5_000, requestMs: 8_000, reviewMs: 5_000, transientRetries: 1,
        };
        setMode("production", "production", undefined, "true");
        assert.equal(chatSupervisionWaitMs(), 22_000);
        assert.deepEqual(startChatSupervision()?.options.limits, expectedLimits);
        setMode("development", "development", "true");
        assert.equal(chatSupervisionWaitMs(), 22_000);
        assert.deepEqual(startChatSupervision()?.options.limits, expectedLimits);
        Object.defineProperty(performance, "now", { configurable: true, value: () => realNow() + elapsedOffset });
        const calls: string[] = [];
        let holdDraft: Promise<void> | undefined;
        let noteDraftStarted: (() => void) | undefined;
        let failDraft = false;
        globalThis.fetch = async (url, init) => {
          assert.equal(String(url), `${endpoint}/chat/completions`);
          const { temperature, messages } = JSON.parse(String(init?.body));
          const reply = (text: string) => Response.json({ choices: [{ message: { content: text } }] });
          if (messages[0]?.content.includes("[chat-turn-intent]")) {
            calls.push("intent");
            if (expireDuringIntent) {
              await delay(0);
              elapsedOffset += 18_001;
            }
            return reply(JSON.stringify({ intent: "share", context: "none", recentIds: [], historyAnchor: null }));
          }
          if (temperature === 0.1) {
            calls.push("understanding");
            return reply("{}");
          }
          if (temperature === 0) {
            if (messages[0]?.content.includes("Safety 风险分诊器")) {
              calls.push("legacy-safety");
              // Distinguish legacy fail-closed behavior from the valid supervised classifier.
              return reply("{}");
            }
            calls.push("classification");
            return reply(JSON.stringify({ route: "ordinary", currentness: "current", subject: "none", evidence: [] }));
          }
          if (temperature === 0.2) { calls.push("experience"); return reply("{}"); }
          assert.equal(temperature, 0.75);
          calls.push("generation");
          noteDraftStarted?.();
          if (holdDraft) await holdDraft;
          if (failDraft) return Response.json({ error: "offline provider unavailable" }, { status: 503 });
          return reply("小慢在听，你今天想从哪说起？");
        };
        const send = async (turnId: string, expectedStatus: number, explicitRetry = false) => {
          const tasks: unknown[] = [];
          const store = { afterContext: { after: (task: unknown) => tasks.push(task) } } as unknown as WorkStore;
          const response = await workAsyncStorage.run(store, () => POST(new NextRequest(
            `http://localhost/api/chat/sessions/${session.id}/messages`, {
              method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify(explicitRetry ? { retryTurnId: turnId } : { turnId, content: "你好。" }),
            },
          ), { params: Promise.resolve({ sessionId: session.id }) }));
          const payload = await response.json();
          assert.equal(response.status, expectedStatus, JSON.stringify({ calls, status: payload.data?.status, code: payload.data?.systemStatus?.code }));
          return payload.data;
        };
        const timely = await send(`b5-preview-${randomUUID()}`, 201);
        assert.equal(timely.status, "committed");
        assert.equal(timely.assistantMessage.content, "小慢在听，你今天想从哪说起？");
        assert.deepEqual(calls.slice().sort(), ["classification", "generation", "intent"]);

        calls.length = 0;
        const sharedTurn = `concurrent-budget-${randomUUID()}`;
        let releaseDraft!: () => void;
        holdDraft = new Promise(resolve => { releaseDraft = resolve; });
        const started = new Promise<void>(resolve => { noteDraftStarted = resolve; });
        const originalSend = send(sharedTurn, 201);
        await Promise.race([started, originalSend.then(() => assert.fail("Expected an in-flight draft"))]);
        const lookupTurn = async (turnId: string) => (await (await GET(new NextRequest(
          `http://localhost/api/chat/sessions/${session.id}/messages?historyOnly=1&turnId=${turnId}`,
          { headers: { authorization: `Bearer ${token}` } },
        ), { params: Promise.resolve({ sessionId: session.id }) })).json()).data;
        try {
          const duplicates = await Promise.all([send(sharedTurn, 202), send(sharedTurn, 202, true), lookupTurn(sharedTurn)]);
          assert.deepEqual(duplicates.map((item, index) => index === 2 ? item.turnResult.status : item.status),
            ["unresolved", "unresolved", "unresolved"]);
          assert.deepEqual(calls.toSorted(), ["classification", "generation", "intent"]);
        } finally {
          holdDraft = undefined;
          noteDraftStarted = undefined;
          releaseDraft();
        }
        const committedOnce = await originalSend;
        assert.equal((await send(sharedTurn, 200)).assistantMessage.id, committedOnce.assistantMessage.id);
        assert.equal(await prisma.chatMessage.count({ where: { replyToMessageId: sharedTurn } }), 1);
        assert.deepEqual(calls.toSorted(), ["classification", "generation", "intent"]);

        calls.length = 0;
        const failureTurn = `terminal-budget-${randomUUID()}`;
        failDraft = true;
        const failedOnce = await send(failureTurn, 200);
        failDraft = false;
        assert.equal(failedOnce.status, "failed");
        assert.deepEqual(calls.toSorted(), ["classification", "generation", "intent"]);
        assert.equal((await send(failureTurn, 200, true)).systemStatus.message, failedOnce.systemStatus.message);
        const failedLookup = await lookupTurn(failureTurn);
        assert.equal(failedLookup.turnResult.status, "failed");
        assert.equal(failedLookup.turnResult.systemMessage.supportFromAssistant, true);
        assert.equal(failedLookup.turnResult.systemMessage.id, failedOnce.systemMessage.id);
        assert.deepEqual(calls.toSorted(), ["classification", "generation", "intent"]);

        calls.length = 0;
        const interruptedTurn = `interrupted-budget-${randomUUID()}`;
        await prisma.chatMessage.create({ data: {
          id: interruptedTurn, sessionId: session.id, userId, role: "USER", content: "你好。", status: "SAVED",
        } });
        assert.equal((await send(interruptedTurn, 202, true)).status, "unresolved");
        assert.deepEqual(calls, []);
        await prisma.aiGeneration.create({ data: {
          userId, sessionId: session.id, turnId: interruptedTurn, sourceType: "CHAT", sourceId: interruptedTurn,
          model: "offline-synthetic", promptVersion: "test", inputText: "你好。", outputText: "被扣留的模拟正文",
          status: "FAILED", executionTrace: { publication: { outcome: "withheld" } },
        } });
        const replayedFailure = await send(interruptedTurn, 200, true);
        assert.equal(replayedFailure.systemStatus.message, "这次回复没有完成。");
        assert.equal(replayedFailure.systemMessage, null);
        const genericLookup = await lookupTurn(interruptedTurn);
        assert.equal(genericLookup.turnResult.status, "failed");
        assert.equal(genericLookup.turnResult.systemMessage.supportFromAssistant, false);
        assert(!genericLookup.items.some((item: { id: string }) => item.id === genericLookup.turnResult.systemMessage.id));
        assert(!JSON.stringify(genericLookup).includes("被扣留的模拟正文"));
        assert.deepEqual(calls, []);

        calls.length = 0;
        expireDuringIntent = true;
        const exhausted = await send(`b5-preview-${randomUUID()}`, 200);
        assert.deepEqual(calls.sort(), ["classification", "intent"], "The 18s includes short intent and permits no late draft");
        assert.equal(exhausted.status, "failed");
        assert.equal(exhausted.systemStatus.code, "TIMEOUT");
        assert.equal(exhausted.systemMessage.supportFromAssistant, true);

        calls.length = 0;
        expireDuringIntent = false;
        const guestHeaders = { "content-type": "application/json", "x-guest-transport": "mini" };
        const guestStart = await openGuestSession(new NextRequest("http://localhost/api/chat/guest/session", {
          method: "POST", headers: guestHeaders, body: "{}",
        }));
        assert.equal(guestStart.status, 200);
        const { data: guest } = await guestStart.json();
        const sendGuest = async (managed: boolean) => {
          const response = await sendGuestReply(new NextRequest("http://localhost/api/chat/guest", {
            method: "POST",
            headers: managed ? { ...guestHeaders, "x-guest-credential": guest.credential } : { "content-type": "application/json" },
            body: JSON.stringify({ ...(managed ? { conversationId: guest.conversationId } : {}), turnId: `b5-guest-${randomUUID()}`, content: "你好。" }),
          }));
          assert.equal(response.status, 200);
          const { data: answer } = await response.json();
          return answer;
        };
        const guestAnswer = await sendGuest(true);
        assert.equal(guestAnswer.status, "committed");
        assert.equal(guestAnswer.assistantMessage.unverifiedInteraction, true);
        assert.deepEqual(calls.sort(), ["classification", "generation", "intent"]);

        for (const enabled of [undefined, "false", "true"]) {
          setMode("production", "production", "true", enabled);
          const supervised = enabled === "true";
          calls.length = 0;
          const production = await send(`b5-production-${randomUUID()}`, supervised ? 201 : 200);
          assert.equal(production.status, supervised ? "committed" : "failed");
          if (!supervised) assert.equal(production.systemStatus.code, "SAFETY_BLOCKED");
          assert.deepEqual(calls.sort(), supervised
            ? ["classification", "generation", "intent"]
            : ["experience", "legacy-safety", "understanding"]);

          calls.length = 0;
          const managed = await sendGuest(true);
          assert.equal(managed.status, supervised ? "committed" : "failed");
          if (supervised) assert.equal(managed.assistantMessage.unverifiedInteraction, true);
          else assert.equal(managed.systemStatus.code, "SAFETY_BLOCKED");
          assert.deepEqual(calls.sort(), supervised ? ["classification", "generation", "intent"] : ["legacy-safety"]);
        }
        calls.length = 0;
        const legacy = await sendGuest(false);
        assert.equal(legacy.status, "failed");
        assert.equal(legacy.systemStatus.code, "SAFETY_BLOCKED");
        assert.deepEqual(calls, ["legacy-safety"]);
      } finally {
        setMode(...originalMode);
        if (nowDescriptor) Object.defineProperty(performance, "now", nowDescriptor);
        else Reflect.deleteProperty(performance, "now");
      }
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
    console.log("Supervised PostgreSQL commit passed: recovery, terminal support, replay, deletion, one winner and B5 route budgets.");
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
