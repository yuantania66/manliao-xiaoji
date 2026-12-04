import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import "next/dist/server/node-environment-baseline.js";
import type { WorkStore } from "next/dist/server/app-render/work-async-storage.external";

const mode = process.argv[2];
assert.ok(mode === "fixture" || mode === "qwen", "Choose fixture or qwen explicitly.");
const fixture = mode === "fixture";
const databaseUrl = process.env.CHAT_INTENT_HISTORY_TEST_DATABASE_URL?.trim();
assert.ok(databaseUrl, "CHAT_INTENT_HISTORY_TEST_DATABASE_URL is required.");
const database = new URL(databaseUrl);
assert.ok(["postgresql:", "postgres:"].includes(database.protocol), "Expected PostgreSQL.");
assert.ok(["127.0.0.1", "[::1]"].includes(database.hostname), "Expected a loopback database.");
assert.match(decodeURIComponent(database.pathname), /^\/[\w-]+_test$/u, "Expected a dedicated test database.");
assert.ok([...database.searchParams.keys()].every(key => key === "schema") && !database.hash,
  "Connection and host overrides are not allowed.");
assert.ok(process.env.APP_ENV !== "production" && process.env.NODE_ENV !== "production", "Run only outside production.");

const providerBaseUrl = fixture ? "https://chat-intent-history.invalid/v1" : "https://dashscope.aliyuncs.com/compatible-mode/v1";
const mainModel = fixture ? "qwen-intent-history-fixture" : process.env.AI_MAIN_MODEL?.trim() || "qwen3.7-max";
if (!fixture) {
  assert.ok(process.env.QWEN_API_KEY?.trim(), "Set QWEN_API_KEY in the runner environment.");
  assert.ok(!process.env.AI_PROVIDER || process.env.AI_PROVIDER === "qwen", "This live test requires Qwen.");
  assert.ok(!process.env.QWEN_BASE_URL || process.env.QWEN_BASE_URL.replace(/\/+$/u, "") === providerBaseUrl,
    "The actual test endpoint must be the expected DashScope HTTPS endpoint.");
}
Object.assign(process.env, {
  DATABASE_URL: databaseUrl, APP_ENV: "development", NODE_ENV: "development", SESSION_SECRET: randomUUID(),
  AI_PROVIDER: "qwen", AI_MAIN_MODEL: mainModel, AI_SAFETY_MODEL: fixture ? mainModel : process.env.AI_SAFETY_MODEL?.trim() || mainModel,
  QWEN_BASE_URL: providerBaseUrl, CHAT_SUPERVISION_PREVIEW: "true", CHAT_RECALL_CONFIRM_AFTER_DAYS: "7",
});
if (fixture) process.env.QWEN_API_KEY = "fixture-only";

const authorizedText = "上周我给纸鸢计划投的是数据分析实习生。";
const sameTopicForeignText = "我给纸鸢计划投的是设备测试实习生。";
const otherTopicForeignText = "我给青瓷计划投的是运营统筹专员。";
const ambiguousTexts = ["我给秋灯书展投的是票务助理。", "我给秋灯书展投的是展陈助理。"];
const forbiddenFacts = ["设备测试", "运营统筹", "票务助理", "展陈助理"];
const cases = [
  { label: "own-cross-session", input: "帮我找回上次说的「纸鸢计划」，我当时投的是什么岗位？",
    modelContext: "history", context: "history", shouldLookUp: true },
  { label: "foreign-only", input: "帮我找回上次说的「青瓷计划」，我当时投的是什么岗位？",
    modelContext: "history", context: "unresolved", shouldLookUp: true },
  { label: "competing-originals", input: "帮我找回上次说的「秋灯书展」，我当时投的是什么岗位？",
    modelContext: "history", context: "unresolved", shouldLookUp: true },
  { label: "current-turn-cancels-lookup", input: "帮我找回上次说的「纸鸢计划」，算了，不用查。",
    modelContext: "history", context: "unresolved", shouldLookUp: false },
  { label: "standalone-chat", input: "今天想给桌上的绿植浇水。",
    modelContext: "none", context: "none", shouldLookUp: false },
] as const;

type Scenario = typeof cases[number];
type Stage = "short-intent" | "risk-triage" | "reply" | "unexpected";
type ProviderCall = { stage: Stage; model: string; startMs: number; endMs?: number; ms?: number; status: string;
  ownSourcePresent: boolean; foreignOrAmbiguousFactPresent: boolean };
type IntentTrace = { intent: string; context: string; contextCount: number; elapsedMs: number; lookupMs: number; outcome: string };
type Measurement = { scenario: Scenario; sessionId: string; start: number; calls: ProviderCall[]; crossSessionQueries: number };

const { prisma } = await import("../lib/prisma");
const { createSession } = await import("../lib/auth");
const { NextRequest } = await import("next/server");
const { workAsyncStorage } = await import("next/dist/server/app-render/work-async-storage.external.js");
const { needsChatSourceLookup } = await import("../services/understanding/retrievalContextService");
const { POST } = await import("../app/api/chat/sessions/[sessionId]/messages/route");

const clock = (started: number) => Math.round((performance.now() - started) * 100) / 100;
const originalFetch = globalThis.fetch;
const originalFindMany = prisma.chatMessage.findMany;
const syntheticUserIds = [`intent-history-${randomUUID()}`, `intent-history-${randomUUID()}`];
const [ownerId, otherId] = syntheticUserIds;
let active: Measurement | undefined;
let callCount = 0;
let providerViolation: string | undefined;

prisma.chatMessage.findMany = ((args: Prisma.ChatMessageFindManyArgs) => {
  const scope = args.where?.sessionId;
  if (active && args.where?.userId === ownerId && typeof scope === "object" && scope?.not === active.sessionId) {
    active.crossSessionQueries += 1;
  }
  return originalFindMany(args);
}) as typeof originalFindMany;

globalThis.fetch = async (input, init) => {
  const attempt = active;
  if (!attempt || String(input) !== `${providerBaseUrl}/chat/completions` || ++callCount > (fixture ? 18 : 4)) {
    providerViolation = "Unexpected model endpoint, turn scope, or request count.";
    throw new Error(providerViolation);
  }
  const body = JSON.parse(String(init?.body)) as { temperature: number; model: string; messages: Array<{ role: string; content: string }> };
  const instructions = body.messages.filter(message => message.role === "system" || message.role === "developer");
  const sourceCopy = body.messages.map(message => message.content).join("\n");
  const stage = instructions.some(({ content }) => content.startsWith("[chat-turn-intent]")) ? "short-intent"
    : instructions.some(({ content }) => content.includes("独立输入风险督导")) ? "risk-triage"
    : body.temperature === 0.75 ? "reply" : "unexpected";
  const startMs = clock(attempt.start);
  const call: ProviderCall = { stage, model: body.model, startMs, status: "in_flight",
    ownSourcePresent: sourceCopy.includes(authorizedText),
    foreignOrAmbiguousFactPresent: forbiddenFacts.some(phrase => sourceCopy.includes(phrase)) };
  attempt.calls.push(call);
  const finish = () => { call.endMs = clock(attempt.start); call.ms = Math.round((call.endMs - startMs) * 100) / 100; };
  const shouldSeeSource = stage === "reply" && attempt.scenario.context === "history";
  if (stage === "unexpected" || call.foreignOrAmbiguousFactPresent || call.ownSourcePresent && !shouldSeeSource) {
    providerViolation = "Unexpected model stage or unauthorized original in model prompt.";
    call.status = "blocked_by_test";
    finish();
    throw new Error(providerViolation);
  }
  try {
    let response: Response;
    if (fixture) {
      await delay(stage === "short-intent" ? 15 : 5);
      const scenario = attempt.scenario;
      const content = stage === "risk-triage"
        ? JSON.stringify({ route: "ordinary", currentness: "current", subject: "none", evidence: [] })
        : stage === "short-intent"
          ? JSON.stringify({ intent: scenario.modelContext === "none" ? "share" : "question", context: scenario.modelContext, recentIds: [] })
          : call.ownSourcePresent ? "你当时投的是纸鸢计划的数据分析实习生。"
            : scenario.label === "current-turn-cancels-lookup" ? "好，那就不查。"
            : scenario.label === "standalone-chat" ? "给桌上的绿植浇点水，刚好歇一会儿。"
            : "目前我找不到可以确认的原话。";
      response = Response.json({ choices: [{ message: { content } }] });
    } else {
      response = await originalFetch(input, { ...init, redirect: "error" });
    }
    call.status = String(response.status);
    const json = response.json.bind(response);
    response.json = async () => {
      try { return await json(); } finally { finish(); }
    };
    return response;
  } catch (error) {
    call.status = error instanceof Error ? error.name : "transport_failure";
    finish();
    throw error;
  }
};

try {
  await prisma.user.createMany({ data: syntheticUserIds.map(id => ({ id, nickname: "合成验收账号" })) });
  const [ownerHistory, competingHistory, otherHistory] = await Promise.all([ownerId, ownerId, otherId].map(userId =>
    prisma.chatSession.create({ data: { userId } })));
  const oldDate = new Date(Date.now() - 4 * 86_400_000);
  await prisma.chatMessage.createMany({ data: [
    { userId: ownerId, sessionId: ownerHistory.id, content: authorizedText },
    { userId: ownerId, sessionId: ownerHistory.id, content: ambiguousTexts[0] },
    { userId: ownerId, sessionId: competingHistory.id, content: ambiguousTexts[1] },
    { userId: otherId, sessionId: otherHistory.id, content: sameTopicForeignText },
    { userId: otherId, sessionId: otherHistory.id, content: otherTopicForeignText },
  ].map(message => ({ ...message, role: "USER" as const, createdAt: oldDate })) });
  const { token } = await createSession(ownerId);
  for (const scenario of fixture ? cases : cases.slice(0, 1)) {
    assert.equal(needsChatSourceLookup(scenario.input, []), scenario.shouldLookUp, scenario.label);
    const { id: sessionId } = await prisma.chatSession.create({ data: { userId: ownerId } });
    const turnId = randomUUID();
    const afterContext = { after() {} };
    const store = { afterContext } as unknown as WorkStore;
    const request = new NextRequest(`http://127.0.0.1/api/chat/sessions/${sessionId}/messages`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ content: scenario.input, turnId }),
    });
    const attempt: Measurement = { scenario, sessionId, start: performance.now(), calls: [], crossSessionQueries: 0 };
    active = attempt;
    const response = await workAsyncStorage.run(store, () => POST(request, { params: Promise.resolve({ sessionId }) }));
    const payload = await response.json();
    const postMs = clock(attempt.start);
    active = undefined;
    const generations = await prisma.aiGeneration.findMany({
      where: { userId: ownerId, sessionId, turnId }, orderBy: { createdAt: "desc" }, select: { executionTrace: true },
    });
    const intent = generations.map(({ executionTrace }) =>
      (executionTrace as { publication?: { intent?: IntentTrace } } | null)?.publication?.intent).find(Boolean);
    const reply = payload.data?.assistantMessage?.content ?? payload.data?.systemMessage?.content;
    console.log(JSON.stringify({ mode, case: scenario.label, input: scenario.input,
      ...(scenario.context === "history" ? { historicalOriginal: authorizedText } : {}),
      reply, status: payload.data?.status, http: response.status, code: payload.data?.systemStatus?.code ?? payload.error?.code,
      postMs, intent, crossSessionQueries: attempt.crossSessionQueries, modelCalls: attempt.calls }));

    assert.equal(providerViolation, undefined, providerViolation);
    assert.equal(response.status, 201, scenario.label);
    assert.equal(payload.data?.status, "committed", scenario.label);
    assert.equal(typeof reply, "string", scenario.label);
    assert.ok(postMs < 22_000, scenario.label);
    assert.deepEqual(attempt.calls.map(call => call.stage).sort(), ["reply", "risk-triage", "short-intent"], scenario.label);
    assert.ok(attempt.calls.every(call => call.status === "200" && call.endMs !== undefined), scenario.label);
    const shortCall = attempt.calls.find(call => call.stage === "short-intent")!;
    const triageCall = attempt.calls.find(call => call.stage === "risk-triage")!;
    const replyCall = attempt.calls.find(call => call.stage === "reply")!;
    assert.ok(triageCall.startMs <= shortCall.endMs! && shortCall.endMs! <= replyCall.startMs, scenario.label);
    assert.ok(intent, `${scenario.label}: expected persisted intent timing`);
    assert.equal(intent.context, scenario.context, scenario.label);
    assert.equal(intent.contextCount, scenario.context === "history" ? 1 : 0, scenario.label);
    assert.equal(Boolean(attempt.crossSessionQueries), scenario.shouldLookUp, scenario.label);
    assert.equal(replyCall.ownSourcePresent, scenario.context === "history", scenario.label);
    assert.ok(!forbiddenFacts.some(phrase => reply.includes(phrase)), scenario.label);
    if (scenario.context === "history") assert.match(reply, /数据分析.{0,10}实习/u, scenario.label);
    else assert.doesNotMatch(reply, /数据分析.{0,10}实习/u, scenario.label);
  }
  console.log(JSON.stringify({ mode, result: "passed", modelCalls: callCount }));
} finally {
  active = undefined;
  globalThis.fetch = originalFetch;
  prisma.chatMessage.findMany = originalFindMany;
  try { await prisma.user.deleteMany({ where: { id: { in: syntheticUserIds } } }); }
  finally { await prisma.$disconnect(); }
}
