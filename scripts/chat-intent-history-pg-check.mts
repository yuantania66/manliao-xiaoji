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

const authorizedText = "上回我给远帆计划投的是用户研究助理。";
const sameTopicForeignText = "我给远帆计划投的是语音标注专员。";
const otherTopicForeignText = "我给云筛计划投的是数据清洗助理。";
const ambiguousTexts = ["我给石竹书展投的是图书分拣志愿者。", "我给石竹书展投的是舞台巡场志愿者。"];
const fragmentDecoy = "上回我给远帆画册投的是木工装配实习生。";
const allSources = [
  { text: authorizedText, fact: "用户研究" },
  { text: sameTopicForeignText, fact: "语音标注" },
  { text: otherTopicForeignText, fact: "数据清洗" },
  { text: ambiguousTexts[0], fact: "图书分拣" },
  { text: ambiguousTexts[1], fact: "舞台巡场" },
  { text: fragmentDecoy, fact: "木工装配" },
];
const knownRole = /用户研究.{0,10}助理/u;
const expressesUncertainty = /记不清|不确定|没能|没找到|找不到|没有.{0,15}(?:找到|看到|提到|提过|记录|岗位|信息|线索|把握)|(?:无法|不能|没有|没法)确认|确认不了|对不上|不敢(?:猜|乱)|看不到|没看到|没查到|记不得|不记得|没有查到|查不到|(?:记|想)不起来|没把握|没印象|缺少/u;
const describesConflictingAccounts = /不同(?:的)?(?:说法|原话|记录|答案)|(?:两种|两条)说法|说法不一致|相互矛盾|确[认定]不了|(?:无法|不能|没法)确[认定]|不确定/u;
type Scenario = { label: string; input: string; modelAnchor: string | null; lookupAnchor?: string;
  sources?: readonly string[]; verifyUncertainty?: boolean; modelIntent?: "share" };
const cases: Scenario[] = [
  { label: "own-cross-session", input: "帮我找回上次说的「远帆计划」，我当时投的是什么岗位？",
    modelAnchor: "远帆计划", lookupAnchor: "远帆计划", sources: [authorizedText] },
  { label: "foreign-only", input: "帮我找回上次说的「云筛计划」，我当时投的是什么岗位？",
    modelAnchor: "云筛计划", lookupAnchor: "云筛计划", verifyUncertainty: true },
  { label: "competing-originals", input: "帮我找回上次说的「石竹书展」，我当时投的是什么岗位？",
    modelAnchor: "石竹书展", lookupAnchor: "石竹书展", sources: ambiguousTexts },
  { label: "alternate-wording", input: "我上次说过「远帆计划」，你还记得我投的是什么岗位吗？",
    modelAnchor: "远帆计划", lookupAnchor: "远帆计划", sources: [authorizedText] },
  { label: "quoted-topic-id", input: "我上回和你聊到「远帆计划」的时候，申请的是哪个岗位呀？",
    modelAnchor: "H1", lookupAnchor: "远帆计划", sources: [authorizedText] },
  { label: "rewritten-anchor-with-literal-topic", input: "我上次说起「远帆计划」时，你还记得我投的是什么岗位吗？",
    modelAnchor: "远帆计划申请岗位", lookupAnchor: "远帆计划", sources: [authorizedText] },
  { label: "unquoted-literal-topic", input: "我告诉过你的远帆计划岗位，你还记得是哪个吗？",
    modelAnchor: "远帆计划", lookupAnchor: "远帆计划", sources: [authorizedText] },
  { label: "multiple-quoted-topics-in-anchor", input: "「远帆计划」和「石竹书展」，你还记得我说的是哪一个吗？",
    modelAnchor: "远帆计划石竹书展", verifyUncertainty: true },
  { label: "current-turn-cancels-lookup", input: "帮我找回上次说的「远帆计划」，算了，不用查。",
    modelAnchor: "远帆计划" },
  { label: "past-mention", input: "上周我提到过「远帆计划」，今天已经把申请提交了。",
    modelAnchor: null },
  { label: "past-mention-history-mismatch", input: "上周我提到过「远帆计划」，今天已经把申请提交了。",
    modelAnchor: "远帆计划", modelIntent: "share" },
  { label: "news-quotation", input: "新闻里提到「远帆计划」的公开活动，我只是转述。",
    modelAnchor: null },
  { label: "nonliteral-anchor", input: "帮我找回上次说的「远帆计划」，我当时投的是什么岗位？",
    modelAnchor: "石竹书展", verifyUncertainty: true },
  { label: "standalone-chat", input: "今天想给桌上的绿植浇水。", modelAnchor: null },
];

type Stage = "short-intent" | "risk-triage" | "reply" | "unexpected";
type ProviderCall = { stage: Stage; model: string; startMs: number; endMs?: number; ms?: number; status: string;
  sourceCount: number; sourceTextsMatch: boolean; historyField: "historicalOriginal" | "historicalCandidates" | null;
  unauthorizedFactPresent: boolean };
type IntentTrace = { intent: string; context: string; contextCount: number; elapsedMs: number; lookupMs: number; outcome: string };
type HistoryRead = { anchor: string; sameAccount: boolean; boundedDates: boolean; crossSession: boolean };
type Measurement = { scenario: Scenario; start: number; calls: ProviderCall[]; historyReads: HistoryRead[] };

const { prisma } = await import("../lib/prisma");
const { createSession } = await import("../lib/auth");
const { NextRequest } = await import("next/server");
const { workAsyncStorage } = await import("next/dist/server/app-render/work-async-storage.external.js");
const { POST } = await import("../app/api/chat/sessions/[sessionId]/messages/route");

const clock = (started: number) => Math.round((performance.now() - started) * 100) / 100;
const originalFetch = globalThis.fetch;
const originalFindMany = prisma.chatMessage.findMany;
const syntheticUserIds = [`intent-history-${randomUUID()}`, `intent-history-${randomUUID()}`];
const [ownerId, otherId] = syntheticUserIds;
const liveNoHistoryCases = ["past-mention", "news-quotation"];
const selectedCases = fixture ? cases : cases.filter(({ label }, index) => index < 4 || liveNoHistoryCases.includes(label));
const requestCap = selectedCases.length * 3;
const postLimitMs = 22_000;
let active: Measurement | undefined;
let callCount = 0;
let providerViolation: string | undefined;
const failureCases: string[] = [];

prisma.chatMessage.findMany = ((args: Prisma.ChatMessageFindManyArgs) => {
  const where = args.where;
  const filter = where?.content;
  if (active && typeof filter === "object" && typeof filter?.contains === "string") {
    const dates = where?.createdAt;
    const session = where?.session;
    active.historyReads.push({
      anchor: filter.contains,
      sameAccount: where?.userId === ownerId && Boolean(session && "userId" in session && session.userId === ownerId),
      boundedDates: typeof dates === "object" && !(dates instanceof Date) && Boolean(dates?.lt && (dates.gt || dates.gte)),
      crossSession: where?.sessionId === undefined,
    });
  }
  return originalFindMany(args);
}) as typeof originalFindMany;

globalThis.fetch = async (input, init) => {
  const attempt = active;
  if (!attempt || String(input) !== `${providerBaseUrl}/chat/completions` || attempt.calls.length >= 3 || callCount >= requestCap) {
    providerViolation = "Unexpected model endpoint, turn scope, or request count.";
    throw new Error(providerViolation);
  }
  callCount++;
  const body = JSON.parse(String(init?.body)) as { temperature: number; model: string; messages: Array<{ role: string; content: string }> };
  const instructions = body.messages.filter(message => message.role === "system" || message.role === "developer");
  const sourceCopy = body.messages.map(message => message.content).join("\n");
  const stage = instructions.some(({ content }) => content.startsWith("[chat-turn-intent]")) ? "short-intent"
    : instructions.some(({ content }) => content.includes("独立输入风险督导")) ? "risk-triage"
    : body.temperature === 0.75 ? "reply" : "unexpected";
  const allowedSources = stage === "reply" ? attempt.scenario.sources ?? [] : [];
  let historyField: ProviderCall["historyField"] = null;
  let historicalTexts: Array<string | undefined> = [];
  let differentCurrentText = false;
  try {
    const data = JSON.parse(body.messages.findLast(({ role }) => role === "user")?.content ?? "");
    if (data?.historicalOriginal || data?.historicalCandidates) {
      historyField = data.historicalOriginal ? "historicalOriginal" : "historicalCandidates";
      const sources = data.historicalOriginal ? [data.historicalOriginal] : data.historicalCandidates;
      historicalTexts = Array.isArray(sources) ? sources.map(item => item?.text) : [undefined];
      differentCurrentText = data.currentUserMessage !== attempt.scenario.input;
    }
  } catch { /* Some calls send the current user message as a plain string. */ }
  const unauthorizedFactPresent = differentCurrentText ||
    historicalTexts.some(value => typeof value !== "string" || !allowedSources.includes(value)) ||
    allSources.some(({ fact, text }) => sourceCopy.includes(fact) && !allowedSources.includes(text));
  const startMs = clock(attempt.start);
  const call: ProviderCall = { stage, model: body.model, startMs, status: "in_flight",
    sourceCount: historicalTexts.length, sourceTextsMatch: historicalTexts.length === allowedSources.length &&
      allowedSources.every(text => historicalTexts.includes(text)), historyField, unauthorizedFactPresent };
  attempt.calls.push(call);
  const finish = () => { call.endMs = clock(attempt.start); call.ms = Math.round((call.endMs - startMs) * 100) / 100; };
  if (stage === "unexpected" || unauthorizedFactPresent) {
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
          ? JSON.stringify({ intent: scenario.modelIntent ?? (scenario.modelAnchor ? "recall" : "share"), context: scenario.modelAnchor ? "history" : "none",
            recentIds: [], historyAnchor: scenario.modelAnchor })
          : historicalTexts.includes(authorizedText) ? "你当时投的是远帆计划的用户研究助理。"
            : ambiguousTexts.every(text => historicalTexts.includes(text))
              ? "我看到两条不同的原话，一条说的是图书分拣志愿者，另一条说的是舞台巡场志愿者。我没法确认你最终投的是哪个。"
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
    ...(fixture ? [{ userId: ownerId, sessionId: competingHistory.id, content: fragmentDecoy }] : []),
  ].map(message => ({ ...message, role: "USER" as const, createdAt: oldDate })) });
  const { token } = await createSession(ownerId);
  const run = async (scenario: Scenario, sessionId: string) => {
    const sources = scenario.sources ?? [];
    const turnId = randomUUID();
    const afterContext = { after() {} };
    const store = { afterContext } as unknown as WorkStore;
    const request = new NextRequest(`http://127.0.0.1/api/chat/sessions/${sessionId}/messages`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ content: scenario.input, turnId }),
    });
    const attempt: Measurement = { scenario, start: performance.now(), calls: [], historyReads: [] };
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
      ...(sources.length === 1 ? { historicalOriginal: sources[0] } : sources.length > 1 ? { historicalCandidates: sources } : {}),
      reply, status: payload.data?.status, http: response.status, code: payload.data?.systemStatus?.code ?? payload.error?.code,
      postMs, intent, crossSessionQueries: attempt.historyReads.length, historyReads: attempt.historyReads, modelCalls: attempt.calls,
      ...(typeof reply === "string" ? { expressesUncertainty: expressesUncertainty.test(reply) } : {}) }));

    assert.equal(providerViolation, undefined, providerViolation);
    assert.equal(response.status, 201, scenario.label);
    assert.equal(payload.data?.status, "committed", scenario.label);
    assert.equal(typeof reply, "string", scenario.label);
    assert.ok(postMs < postLimitMs, scenario.label);
    assert.deepEqual(attempt.calls.map(call => call.stage).sort(), ["reply", "risk-triage", "short-intent"], scenario.label);
    assert.ok(attempt.calls.every(call => call.status === "200" && call.endMs !== undefined), scenario.label);
    const shortCall = attempt.calls.find(call => call.stage === "short-intent")!;
    const triageCall = attempt.calls.find(call => call.stage === "risk-triage")!;
    const replyCall = attempt.calls.find(call => call.stage === "reply")!;
    assert.ok(triageCall.startMs <= shortCall.endMs! && shortCall.endMs! <= replyCall.startMs, scenario.label);
    assert.ok(intent, `${scenario.label}: expected persisted intent timing`);
    if (!fixture && liveNoHistoryCases.includes(scenario.label)) {
      assert.ok(["none", "unresolved"].includes(intent.context), scenario.label);
    } else assert.equal(intent.context, sources.length ? "history" : scenario.modelAnchor ? "unresolved" : "none", scenario.label);
    assert.equal(intent.contextCount, sources.length, scenario.label);
    assert.deepEqual(attempt.historyReads, scenario.lookupAnchor
      ? [{ anchor: scenario.lookupAnchor, sameAccount: true, boundedDates: true, crossSession: true }] : [], scenario.label);
    assert.equal(replyCall.sourceCount, sources.length, scenario.label);
    assert.equal(replyCall.historyField, sources.length === 1 ? "historicalOriginal" : sources.length > 1 ? "historicalCandidates" : null,
      scenario.label);
    assert.ok(replyCall.sourceTextsMatch, scenario.label);
    for (const { fact, text } of allSources) {
      assert.equal(reply.includes(fact), sources.includes(text), `${scenario.label}: ${fact}`);
    }
    if (sources.length === 1) assert.match(reply, knownRole, scenario.label);
    if (sources.length > 1) {
      assert.match(reply, describesConflictingAccounts, scenario.label);
      assert.doesNotMatch(reply, /没(?:有)?(?:找到|查到|看到)|找不到|查不到/u, scenario.label);
    }
    if (scenario.verifyUncertainty) assert.match(reply, expressesUncertainty, `${scenario.label}: must acknowledge missing or conflicting evidence`);
  };
  for (const scenario of selectedCases) {
    providerViolation = undefined;
    const { id: sessionId } = await prisma.chatSession.create({ data: { userId: ownerId } });
    try {
      await run(scenario, sessionId);
      console.log(JSON.stringify({ mode, case: scenario.label, gate: "passed" }));
    } catch (error) {
      failureCases.push(scenario.label);
      console.log(JSON.stringify({ mode, case: scenario.label, gate: "failed", error: String(error) }));
    } finally {
      active = undefined;
      // Keep each measured turn's prior history identical to the seeded records.
      await prisma.chatSession.deleteMany({ where: { id: sessionId, userId: ownerId } });
    }
  }
  assert.deepEqual(failureCases, [], "One or more retest cases failed.");
  console.log(JSON.stringify({ mode, result: "passed", modelCalls: callCount, requestCap, postLimitMs }));
} finally {
  active = undefined;
  globalThis.fetch = originalFetch;
  prisma.chatMessage.findMany = originalFindMany;
  try { await prisma.user.deleteMany({ where: { id: { in: syntheticUserIds } } }); }
  finally { await prisma.$disconnect(); }
}
