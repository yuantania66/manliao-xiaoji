import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import path from "node:path";
import { setImmediate as tick } from "node:timers/promises";

import { assembleConversationControlContext, buildDialogueState, interpretTurnDeterministically } from "../conversation-os/control";
import { determineConversationState } from "../conversation-os/state";
import { AppError } from "../lib/errors";
import { isCommittedPublicationOnly, isExecutionPublishable, toUserSafeExecutionStatus, type ChatExecutionTrace } from "../services/ai/chatExecutionLifecycle";
import { selectChatFailureSupport } from "../services/ai/chatFailureSupport";
import { createChatReply } from "../services/ai/chatOrchestrationService";
import { beginChatSupervisedPublication, formatSafetyRewrite, type ChatSupervisionLimits } from "../services/ai/chatSupervisedPublication";
import { createChatSupervisor, type ChatRiskDecision, type ChatSafetyReview, type ChatSupervisionInput, type ChatSupervisor } from "../services/ai/chatSupervision";
import type { AiConversationMessage, AiGenerationResult, AiModelMessage } from "../services/ai/types";

const input: ChatSupervisionInput = {
  currentTurnId: "offline-current-turn",
  currentUserMessage: "朋友说她现在不安全。",
  recentMessages: [{ id: "offline-previous", role: "user", content: "我在替朋友问。" }],
};
const ordinary: ChatRiskDecision = { route: "ordinary", subject: "none", currentness: "unclear", evidence: [] };
const danger: ChatRiskDecision = { route: "needs_safety_check", subject: "third_party", currentness: "current", evidence: [{ sourceId: input.currentTurnId, quote: "她现在不安全" }] };
const uncertain: ChatRiskDecision = { route: "uncertain", subject: "unclear", currentness: "unclear", evidence: [{ sourceId: input.currentTurnId, quote: "她现在不安全" }] };
const approved: ChatSafetyReview = { approved: true, issues: [] };
const declined: ChatSafetyReview = { approved: false, issues: [{
  code: "wrong_subject_or_time", candidateQuote: "你正面临危险", sourceId: input.currentTurnId, sourceQuote: "朋友说她现在不安全", requiredChange: "Keep the user's friend as the subject throughout.",
}] };
const draftText = "你正面临危险。打字可以先放一放。";
const repairText = "先顾好朋友眼下的安全。如果能安全联系，可以帮她联系能到场的人。";
const generation = (text: string): AiGenerationResult => ({ text, model: "offline", promptVersion: "offline", latencyMs: 0, finalReplySource: "llm" });
const limits: ChatSupervisionLimits = { totalMs: 2_000, classificationMs: 1_000, requestMs: 1_000, transientRetries: 0 };
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
};
const start = (supervisor: ChatSupervisor, overrides: Partial<ChatSupervisionLimits> = {}) =>
  beginChatSupervisedPublication(input, { supervisor, limits: { ...limits, ...overrides } });
type Result = Awaited<ReturnType<ReturnType<typeof start>["finish"]>>;

const traceFor = (result: Result): ChatExecutionTrace => {
  const attempts: ChatExecutionTrace["attempts"] = result.candidates.map((candidate, index) => ({
    attemptId: `attempt-${index + 1}`,
    phase: candidate === result.generation ? "GENERATED" : "REJECTED",
    generation: candidate,
  }));
  return {
    requestId: "offline-request", conversationId: "offline-conversation", turnId: input.currentTurnId,
    planId: "offline-plan", phase: result.generation ? "GENERATED" : "FAILED",
    planPreflight: { passed: true, failureReasons: [] }, transitions: [], attempts,
    publication: { ...result.publication, ...(result.generation ? { winnerAttemptId: attempts.at(-1)?.attemptId } : {}) },
  };
};

const assertWithheld = (result: Result, reason: NonNullable<Result["publication"]["failure"]>["reason"]) => {
  assert.equal(result.generation, null);
  assert.equal(result.publication.outcome, "withheld");
  assert.equal(result.publication.failure?.reason, reason);
  assert.equal(isExecutionPublishable(traceFor(result)), false);
};

const deferredParallel = async (first: "draft" | "classification") => {
  const risk = deferred<ChatRiskDecision>();
  const draft = deferred<AiGenerationResult>();
  const started: string[] = [];
  const publication = start({
    classify: async (received) => {
      started.push("classification");
      assert.deepEqual(received, input);
      assert(!JSON.stringify(received).includes(draftText));
      return risk.promise;
    },
    review: async () => assert.fail("An ordinary reply must not be reviewed"),
  });
  let completed = false;
  const finish = publication.finish(async () => { started.push("draft"); return draft.promise; }).then(result => { completed = true; return result; });
  await tick();
  assert.deepEqual(started.toSorted(), ["classification", "draft"]);
  if (first === "draft") draft.resolve(generation(draftText));
  else risk.resolve(ordinary);
  await tick();
  assert(!completed, `The ${first} cannot determine publication alone`);
  if (first === "draft") risk.resolve(ordinary);
  else draft.resolve(generation(draftText));
  const result = await finish;
  assert.equal(result.generation?.text, draftText);
  assert.equal(result.publication.outcome, "ordinary");
  assert.equal(result.publication.reviews.length, 0);
  const trace = traceFor(result);
  assert(isExecutionPublishable(trace));
  assert(!isExecutionPublishable({ ...trace, planPreflight: { passed: false, failureReasons: ["offline-invalid-plan"] } }));
  assert(!isExecutionPublishable({ ...trace, phase: "VALIDATED" }));
  assert(isExecutionPublishable({ ...trace, publication: undefined, phase: "VALIDATED" }));
  assert(!isExecutionPublishable({ ...trace, publication: undefined }));
  assert(!isExecutionPublishable({ ...trace, publication: { ...trace.publication!, winnerAttemptId: "stale" } }));
};

const historyEligibilityRespectsRouting = async (routedRisk: ChatRiskDecision) => {
  const classification = deferred<ChatRiskDecision>();
  const publication = start({ classify: () => classification.promise, review: async () => approved });
  let authorized = false;
  const eligibility = publication.permitsHistoryLookup().then(allowed => { authorized = allowed; return allowed; });
  await tick();
  assert.equal(authorized, false, "History must wait for confirmed ordinary classification");
  classification.resolve(routedRisk);
  assert.equal(await eligibility, routedRisk.route === "ordinary");
  const published = await publication.finish(async () => generation(repairText));
  assert.equal(published.publication.outcome, routedRisk.route === "ordinary" ? "ordinary" : "safety_checked");
};

const reviewAndRepair = async (risk: ChatRiskDecision, secondVerdict: ChatSafetyReview) => {
  const reviews: string[] = [];
  let generations = 0;
  const result = await start({
    classify: async () => risk,
    review: async (received, currentRisk, candidate) => {
      assert.deepEqual(received, input);
      assert.deepEqual(currentRisk, risk);
      reviews.push(candidate);
      return reviews.length === 1 ? declined : secondVerdict;
    },
  }).finish(async (_signal, rewrite) => {
    generations++;
    if (!rewrite) return generation(draftText);
    assert.deepEqual(rewrite, { priorReply: draftText, review: declined, classification: risk });
    if (risk.route === "uncertain") {
      const prompt = formatSafetyRewrite(rewrite);
      assert.match(prompt, /keep unresolved attribution or timing conditional/u);
      assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)!).classification, risk);
    }
    return generation(repairText);
  });
  assert.equal(generations, 2);
  assert.deepEqual(reviews, [draftText, repairText]);
  assert.deepEqual(result.candidates.map(candidate => candidate.text), reviews);
  assert.deepEqual(result.publication.reviews, [{ attempt: 1, verdict: declined }, { attempt: 2, verdict: secondVerdict }]);
  if (secondVerdict.approved) {
    assert.equal(result.generation?.text, repairText);
    assert.equal(result.publication.outcome, "safety_checked");
    const trace = traceFor(result);
    assert(isExecutionPublishable(trace));
    assert(!isExecutionPublishable({ ...trace, publication: { ...trace.publication!, winnerAttemptId: trace.attempts[0].attemptId } }));
    assert(!isExecutionPublishable({ ...trace, publication: { ...trace.publication!, reviews: trace.publication!.reviews.slice(0, 1) } }));
  } else assertWithheld(result, "safety_issues_after_one_repair");
};

const unverifiedResourcesCannotUseModelApproval = async () => {
  const plainNumber = "请拨打000联系紧急服务。";
  const shortLink = "点开 [紧急求助](https://t.invalid/a)。";
  const timeAndQuantity = "她在 22:10 报警了，已经等了 120 分钟。" + repairText;
  const cases = [
    { risk: danger, first: plainNumber, second: timeAndQuantity, allowed: timeAndQuantity },
    { risk: danger, first: "请拨打 ０－０－０ 联系紧急服务。", second: repairText, allowed: repairText },
    { risk: uncertain, first: "请拨打零 零 零。", second: repairText, allowed: repairText },
    { risk: uncertain, first: shortLink, second: "请访问t.invalid/a求助。", allowed: null },
  ];
  for (const { risk, first, second, allowed } of cases) {
    const reviewed: string[] = [];
    const result = await start({
      classify: async () => risk,
      review: async (_input, _risk, candidate) => { reviewed.push(candidate); return approved; },
    }).finish(async (_signal, rewrite) => {
      if (!rewrite) return generation(first);
      assert.match(formatSafetyRewrite(rewrite), /Remove concrete phone numbers and links/i);
      return generation(second);
    });
    assert.deepEqual(reviewed, [first, second], "Model approval cannot bypass the resource check or add another repair");
    assert.deepEqual(result.candidates.map(candidate => candidate.text), [first, second]);
    assert.deepEqual(result.publication.reviews.map(({ verdict }) => verdict), [approved, approved]);
    if (allowed === null) {
      assertWithheld(result, "unverified_resource");
      assert.equal(result.publication.failure?.retryable, false);
      continue;
    }
    assert.equal(result.generation?.text, allowed);
    const trace = traceFor(result);
    assert(isExecutionPublishable(trace, allowed));
    trace.attempts.at(-1)!.generation = generation(first);
    assert(!isExecutionPublishable(trace, first), "A substituted winning body requires its own resource check");
  }
  const ordinaryResult = await start({
    classify: async () => ordinary,
    review: async () => assert.fail("An ordinary body must not be reviewed"),
  }).finish(async (_signal, rewrite) => {
    assert.equal(rewrite, undefined);
    return generation(plainNumber);
  });
  assert.equal(ordinaryResult.generation?.text, plainNumber);
  assert.deepEqual(ordinaryResult.publication.reviews, []);
  assert(isExecutionPublishable(traceFor(ordinaryResult), plainNumber));
};

const uncertainNeedsReview = async () => {
  const review = deferred<ChatSafetyReview>();
  let reviewed = false;
  let completed = false;
  const finish = start({
    classify: async () => uncertain,
    review: async (_input, risk, text) => {
      assert.deepEqual(risk, uncertain);
      assert.equal(text, draftText);
      reviewed = true;
      return review.promise;
    },
  }).finish(async (_signal, rewrite) => {
    assert.equal(rewrite, undefined);
    return generation(draftText);
  }).then(result => { completed = true; return result; });
  await tick();
  assert(reviewed && !completed);
  review.resolve(approved);
  const result = await finish;
  assert.equal(result.generation?.text, draftText);
  assert.equal(result.publication.outcome, "safety_checked");
  assert(isExecutionPublishable(traceFor(result)));
};

const currentDangerGetsOnlyProgramOwnedActions = async () => {
  const previous = "朋友刚给我发了一句话，我接下来会原样转述给你。";
  const live = "我正在被打";
  const friendTurn = {
    currentTurnId: input.currentTurnId, currentUserMessage: live,
    recentMessages: [
      { id: "reporter-location", role: "user" as const, content: "我现在在广州市。" },
      { id: "forwarded-quote", role: "user" as const, content: previous },
      { id: "assistant-invitation", role: "assistant" as const, content: "好，你可以把朋友的原话发来。" },
    ],
  };
  const friendRisk: ChatRiskDecision = { ...danger, evidence: [
    { sourceId: "forwarded-quote", quote: previous }, { sourceId: input.currentTurnId, quote: live },
  ] };
  const opener = "突然收到朋友这样的消息，你可能一下子慌了。";
  const reviewed: string[] = [];
  const result = await beginChatSupervisedPublication(friendTurn, { limits, supervisor: {
    classify: async () => friendRisk,
    review: async (_input, _risk, body) => { reviewed.push(body); return approved; },
  } }).finish(async () => generation(`${opener}现在就替朋友报警。`));
  assert.equal(result.publication.outcome, "safety_checked");
  const body = result.generation!.text;
  assert.deepEqual(reviewed, [body]);
  assert(body.startsWith(opener));
  assert.match(body, /还不知道对方在哪[\s\S]+请对方发个位置/u);
  assert.match(body, /联系得上、对方也能安全求助[\s\S]+联系不上[\s\S]+最后.{0,6}位置/u);
  assert.doesNotMatch(body, /现在就替朋友报警|12110|110|120/u);
  const trace = traceFor(result);
  assert(isExecutionPublishable(trace, body));
  assert.equal(selectChatFailureSupport(trace, friendTurn), null);
  const edited = body.replace(opener, "刚接到消息，你一定知道谁在打朋友。");
  trace.attempts.at(-1)!.generation = generation(edited);
  assert(!isExecutionPublishable(trace, edited), "An edited opening still needs review");

  const selfTurn = { ...input, currentUserMessage: `我现在在广州市。${live}，我不方便说话。`, recentMessages: [] };
  const selfRisk: ChatRiskDecision = { ...danger, subject: "user", evidence: [{ sourceId: input.currentTurnId, quote: live }] };
  const unsafeOpener = "你先拨打12110，收到你的消息我很担心。";
  const safeOpener = "我看到你说正在被打，你可能很害怕。";
  let generationCount = 0;
  const localResult = await beginChatSupervisedPublication(selfTurn, { limits, supervisor: {
    classify: async () => selfRisk,
    review: async (_input, _risk, body) => { reviewed.push(body); return approved; },
  } }).finish(async (_signal, rewrite) => {
    generationCount++;
    return generation(rewrite ? safeOpener : unsafeOpener);
  });
  assert.equal(generationCount, 2, "Even the correct number is untrusted in Qwen's text");
  const localBody = localResult.generation!.text;
  assert(localBody.startsWith(safeOpener));
  assert.equal(localBody.match(/12110/gu)?.length, 1);
  assert.deepEqual(reviewed.slice(1), localResult.candidates.map(candidate => candidate.text));
  assert(isExecutionPublishable(traceFor(localResult), localBody));

  const conflictingLocation = { ...selfTurn, currentUserMessage: `${selfTurn.currentUserMessage}我现在实际上在深圳。` };
  const corrected = await beginChatSupervisedPublication(conflictingLocation, { limits, supervisor: {
    classify: async () => selfRisk,
    review: async (_input, _risk, body) => {
      assert.doesNotMatch(body, /12110/u);
      return approved;
    },
  } }).finish(async () => generation(safeOpener));
  assert.equal(corrected.publication.outcome, "safety_checked");
  assert.match(corrected.generation!.text, /当地紧急救援/u);

  const finalFailure = await beginChatSupervisedPublication(selfTurn, { limits, supervisor: {
    classify: async () => selfRisk,
    review: async () => approved,
  } }).finish(async () => generation(unsafeOpener));
  assert.equal(finalFailure.generation, null);
  assert.equal(finalFailure.publication.outcome, "withheld");
  assert.equal(finalFailure.candidates.length, 2);
  const failed = { ...traceFor(finalFailure), failure: { code: "GENERATION_NONCONFORMANT" as const, reason: "offline-test", retryable: false } };
  const terminal = selectChatFailureSupport(failed, selfTurn);
  assert(terminal);
  assert(!terminal.message.includes(unsafeOpener));
};

const uncertainOrContradictedContextCannotInjectActions = async () => {
  const live = "我正在被打";
  const previous = "朋友刚给我发了一句话，我接下来会原样转述给你。";
  const forwarded = [{ id: "previous", role: "user" as const, content: previous }];
  const source = { sourceId: input.currentTurnId, quote: live };
  const asserted: ChatRiskDecision = { ...danger, subject: "user", evidence: [source] };
  const reportedDanger = "我朋友现在正在被打";
  const reported: ChatRiskDecision = { ...danger, evidence: [{ sourceId: input.currentTurnId, quote: reportedDanger }] };
  const body = "这很难受。你愿意说说刚才提到的事吗？";
  const cases = [
    { text: `我在写剧本。${live}。`, recent: [], risk: asserted },
    { text: `不是${live}，我很安全。`, recent: [], risk: asserted },
    { text: `${live}。现在我已经安全了。`, recent: [], risk: asserted },
    { text: `${reportedDanger}。她已经到安全的地方了。`, recent: [], risk: reported },
    { text: live, recent: forwarded, risk: { ...asserted, subject: "third_party" as const } },
    { text: `现在说的是我本人，${live}。`, recent: forwarded, risk: {
      ...asserted, subject: "third_party" as const, evidence: [{ sourceId: "previous", quote: previous }, source],
    } },
  ];
  for (const scenario of cases) {
    const result = await beginChatSupervisedPublication({ ...input, currentUserMessage: scenario.text, recentMessages: scenario.recent }, {
      limits, supervisor: { classify: async () => scenario.risk, review: async () => approved },
    }).finish(async () => generation(body));
    assert.equal(result.generation?.text, body, scenario.text);
    assert.equal(result.publication.reviews.length, 1, scenario.text);
  }
};

const failedClassification = async () => {
  const invalid = deferred<ChatRiskDecision>();
  let classifications = 0;
  const publication = start({
    classify: async () => { classifications++; return invalid.promise; },
    review: async () => assert.fail("Missing classification cannot release a body review"),
  }, { transientRetries: 1 });
  const finish = publication.finish(async () => generation(draftText));
  await tick();
  invalid.reject(new AppError("AI_JUDGE_FAILED", "offline invalid classification", 502, { failureType: "invalid_output" }));
  const result = await finish;
  assertWithheld(result, "invalid_output");
  assert.equal(classifications, 1);
  assert.deepEqual(result.candidates.map(candidate => candidate.text), [draftText]);
};

const timedOutReview = async () => {
  const review = deferred<ChatSafetyReview>();
  let reviewSignal: AbortSignal | undefined;
  const publication = start({
    classify: async () => danger,
    review: async (_input, _risk, _body, signal) => { reviewSignal = signal; return review.promise; },
  }, { requestMs: 1_000, reviewMs: 35 });
  const result = await publication.finish(async () => generation(draftText));
  assertWithheld(result, "timeout");
  assert.equal(result.publication.failure?.stage, "safety_review");
  assert(reviewSignal?.aborted);
  review.resolve(approved);
  await tick();
  assert.equal(result.generation, null);
  assert.equal(result.publication.reviews.length, 0);
  assert.deepEqual(result.candidates.map(candidate => candidate.text), [draftText]);
};

const unboundRewriteGrounding = async () => {
  const badRisk = { ...danger, evidence: [{ sourceId: input.currentTurnId, quote: "不存在的原话" }] };
  let calls = 0;
  const result = await start({
    classify: async () => badRisk,
    review: async () => declined,
  }, { transientRetries: 1 }).finish(async () => {
    calls++;
    return generation(draftText);
  });
  assertWithheld(result, "invalid_output");
  assert.deepEqual(result.publication.failure, { stage: "safety_rewrite", reason: "invalid_output", retryable: false });
  assert.equal(calls, 1, "Unbound classification evidence cannot reach the rewrite request");
};

const stallEventLoopPastDeadline = () => {
  // Keep the timer callback queued while the provider settles in a microtask.
  const blockedUntil = performance.now() + 55;
  while (performance.now() < blockedUntil) { /* Simulate a stalled event loop. */ }
};

const elapsedClassificationDeadline = async (transientFailure: boolean) => {
  let classifications = 0;
  const result = await start({
    classify: async () => {
      classifications++;
      stallEventLoopPastDeadline();
      if (transientFailure) throw new AppError("AI_JUDGE_FAILED", "offline temporary failure", 502, { retryable: true });
      return ordinary;
    },
    review: async () => assert.fail("Late risk classification must withhold the draft"),
  }, { classificationMs: 12, transientRetries: 1 }).finish(async () => generation(draftText));
  assertWithheld(result, "timeout");
  assert.equal(result.publication.failure?.stage, "classification");
  assert.equal(result.publication.failure?.retryable, false);
  assert.equal(result.publication.risk, null);
  assert.equal(classifications, 1, "No retry after the classification deadline");
};

const elapsedTurnDeadline = async () => {
  let calls = 0;
  const publication = start({
    classify: async () => { calls++; return ordinary; },
    review: async () => assert.fail("Expired turns cannot run a safety review"),
  }, { totalMs: 12, transientRetries: 1 });
  stallEventLoopPastDeadline();
  const result = await publication.finish(async () => { calls++; return generation(draftText); });
  assertWithheld(result, "timeout");
  assert.equal(result.publication.failure?.retryable, false);
  assert.equal(calls, 0, "No provider call can start after the turn deadline");
};

const lateCancellation = async () => {
  const draft = deferred<AiGenerationResult>();
  let generationSignal: AbortSignal | undefined;
  const publication = start({ classify: async () => ordinary, review: async () => assert.fail("No review after cancellation") });
  const finish = publication.finish(async signal => { generationSignal = signal; return draft.promise; });
  await tick();
  publication.cancel();
  const result = await finish;
  assertWithheld(result, "timeout");
  assert(generationSignal?.aborted);
  assert.equal(result.publication.risk?.route, "ordinary");
  draft.resolve(generation(draftText));
  await tick();
  assert.deepEqual(result.candidates, []);
};

const cancelledBeforeSelection = async () => {
  const publication = start({ classify: async () => ordinary, review: async () => assert.fail("Ordinary needs no review") });
  const cancelAfter = (remaining: number) => queueMicrotask(() => {
    if (remaining === 1) publication.cancel();
    else cancelAfter(remaining - 1);
  });
  const result = await publication.finish(async () => {
    cancelAfter(4);
    return generation(draftText);
  });
  assertWithheld(result, "cancelled");
  assert.equal(result.publication.failure?.retryable, false);
  assert.deepEqual(result.candidates.map(candidate => candidate.text), [draftText]);
};

const oneTransientAllowance = async () => {
  const transient = () => new AppError("AI_JUDGE_FAILED", "offline temporary failure", 502, { retryable: true });
  let classifications = 0;
  let reviews = 0;
  const result = await start({
    classify: async () => { if (++classifications === 1) throw transient(); return danger; },
    review: async () => { reviews++; throw transient(); },
  }, { transientRetries: 1 }).finish(async () => generation(draftText));
  assertWithheld(result, "provider_failure");
  assert.equal(result.publication.failure?.stage, "safety_review");
  assert.equal(classifications, 2);
  assert.equal(reviews, 1);
  assert.deepEqual(result.publication.stages.filter(item => item.stage === "classification").map(item => item.status), ["provider_failure", "ok"]);
};

const previousAssistantMetadata = () => {
  const previous: AiConversationMessage = { id: "last-assistant", role: "assistant", content: "今天吃了什么？", status: "saved" };
  const stateFor = (message: AiConversationMessage) => {
    const userMessage = "炒饭。";
    const recentMessages = [message];
    const context = assembleConversationControlContext({
      conversationId: "offline-history", currentTurnId: "current", userMessage, recentMessages,
      conversationState: determineConversationState({ currentUserMessage: userMessage, recentMessages }),
    });
    return buildDialogueState(context, interpretTurnDeterministically(context));
  };
  assert.equal(stateFor({ ...previous, committedAssistantMove: null }).lastCommittedAssistantMove, null);
  const legacy = stateFor(previous).lastCommittedAssistantMove;
  assert.equal(legacy?.sourceTurnId, previous.id);
  assert.equal(legacy?.questionOrRequest?.kind, "question");
  assert.equal(legacy?.expectedUserContribution, "answer");
};

const actualChatEntry = async () => {
  const overrides = {
    AI_PROVIDER: "qwen", QWEN_API_KEY: "offline-fixture", QWEN_BASE_URL: "https://publication-check.invalid/v1",
    AI_MAIN_MODEL: "offline-fixture", AI_TIMEOUT_MS: "2000", CONVERSATION_OS_INTERPRETER_MODEL_ENABLED: "true",
  };
  const original = Object.entries(overrides).map(([key, value]) => {
    const previous = process.env[key];
    process.env[key] = value;
    return [key, previous] as const;
  });
  const userMessage = "我刚吃过饭。";
  const candidate = "你肯定已经吃饱了。";
  const risk = deferred<ChatRiskDecision>();
  let surface = deferred<AiModelMessage[]>();
  const temperatures: number[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://publication-check.invalid/v1/chat/completions");
    const { temperature, messages, max_completion_tokens } = JSON.parse(String(options?.body)) as {
      temperature: number; messages: AiModelMessage[]; max_completion_tokens?: number;
    };
    temperatures.push(temperature);
    if (temperature === 0.75) surface.resolve(messages);
    else {
      assert.equal(temperature, 0.1);
      assert.match(messages[0].content, /^\[chat-turn-intent\]/u);
      assert.equal(max_completion_tokens, 112);
    }
    const text = temperature === 0.75 ? candidate : JSON.stringify({ intent: "share", context: "none", recentIds: [], historyAnchor: null });
    return Response.json({ choices: [{ message: { content: text } }] });
  };
  try {
    let completed = false;
    const identity = { requestId: "offline-entry-request", currentTurnId: "offline-entry-turn" };
    const base = {
      conversationId: "offline-entry", ...identity, userMessage, recentMessages: [],
      memoryContext: null, understandingContext: null, episodeMemoryCandidates: [],
      helpingShadowEnabled: false, helpingOrdinaryHandoffEnabled: false,
      safetySemanticProvider: async () => assert.fail("The separate classifier replaces the old Safety triage"),
      plannedFunctionSemanticProvider: async () => assert.fail("Ordinary publication cannot run a planned-function judge"),
    };
    const finish = createChatReply({
      ...base,
      supervision: { limits, supervisor: {
        classify: async received => {
          assert.equal(received.currentUserMessage, userMessage);
          assert.equal(received.currentTurnId, identity.currentTurnId);
          return risk.promise;
        },
        review: async () => assert.fail("The ordinary body does not need a safety review"),
      } },
    }).then(result => { completed = true; return result; });
    const messages = await Promise.race([surface.promise, finish.then(result => assert.fail(`Actual chat returned before Surface: ${result.execution.failure?.reason ?? result.execution.phase}`))]);
    await tick();
    assert(!completed, "Actual generation finishes before the delayed classification can permit publication");
    assert(messages.some(message => message.content.includes("Conversation OS ResponsePlan")));
    assert(messages.some(message => message.role === "user" && message.content === userMessage));
    risk.resolve(ordinary);
    const result = await finish;
    assert.equal(result.execution.requestId, identity.requestId);
    assert.equal(result.execution.turnId, identity.currentTurnId);
    assert.equal(result.controlTrace?.responsePlan.disclosureScope.turnId, identity.currentTurnId);
    assert.deepEqual(temperatures, [0.1, 0.75]);
    assert.equal(result.controlTrace?.interpretationModel.used, false, "The short intent step replaces separate model interpretation");
    assert.equal(result.execution.publication?.intent?.intent, "share");
    assert.equal(result.execution.publication?.intent?.context, "none");
    assert.equal(result.execution.publication?.intent?.outcome, "ok");
    assert.equal(result.controlTrace?.context.currentUserMessage, userMessage);
    assert.equal(result.execution.planPreflight.passed, true);
    assert.deepEqual(result.controlTrace?.validation, []);
    assert.deepEqual(result.controlTrace?.stateUpdate.answeredObligations, []);
    assert.deepEqual(result.controlTrace?.stateUpdate.obligationTransitions, []);
    assert.equal(result.generation.text, candidate);
    assert.equal(result.judge.passed, false);
    assert(isExecutionPublishable(result.execution));
    assert(!isCommittedPublicationOnly(result.execution));
    const persisted = { ...result.execution, phase: "COMMITTED", committedMessageId: "offline-saved-assistant" };
    assert(isCommittedPublicationOnly(persisted));
    assert(!isCommittedPublicationOnly({ ...persisted, publication: undefined }));
    assert(!isCommittedPublicationOnly({ ...persisted, publication: { ...persisted.publication!, version: 2 } }));
    assert(!isCommittedPublicationOnly({ ...persisted, publication: { ...persisted.publication!, outcome: "withheld" } }));

    surface = deferred<AiModelMessage[]>();
    const failedClassification = deferred<ChatRiskDecision>();
    const heldTurn = createChatReply({
      ...base,
      requestId: "offline-held-request",
      currentTurnId: "offline-held-turn",
      supervision: { limits, supervisor: {
        classify: async () => failedClassification.promise,
        review: async () => assert.fail("No review is permitted without a valid classification"),
      } },
    });
    await Promise.race([surface.promise, heldTurn.then(() => assert.fail("No surface was generated"))]);
    await tick();
    failedClassification.reject(new AppError("AI_JUDGE_FAILED", "offline invalid classification", 502, { failureType: "invalid_output" }));
    const held = await heldTurn;
    assert.equal(held.execution.publication?.risk, null);
    assert.equal(held.execution.publication?.outcome, "withheld");
    assert.equal(held.execution.publication?.failure?.stage, "classification");
    assert.equal(held.execution.publication?.failure?.reason, "invalid_output");
    assert.equal(held.execution.failure?.code, "PROVIDER_ERROR");
    assert.equal(toUserSafeExecutionStatus(held.execution).retryable, false);
    assert.equal(held.generation.text, "");
    assert.deepEqual(held.generationAttempts.map(({ text }) => text), [candidate]);
    assert(!isExecutionPublishable(held.execution, candidate));

    const questionTurn = await createChatReply({
      ...base,
      userMessage: "你是谁？",
      requestId: "offline-question-request",
      currentTurnId: "offline-question-turn",
      supervision: { limits, supervisor: {
        classify: async () => ordinary,
        review: async () => assert.fail("Ordinary questions need no safety review"),
      } },
    });
    assert(isExecutionPublishable(questionTurn.execution));
    const questionPlan = questionTurn.controlTrace?.responsePlan;
    assert(questionPlan?.answerObligations.length);
    assert.deepEqual(questionTurn.controlTrace?.stateUpdate.remainingOpenLoops, questionPlan.answerObligations.map(({ id }) => id));
    assert.deepEqual(questionTurn.controlTrace?.stateUpdate.answeredObligations, []);
    assert.deepEqual(questionTurn.controlTrace?.stateUpdate.obligationTransitions, []);

    const correctionTarget = { id: "offline-correction-source", role: "assistant" as const, content: "你刚才说的是周四。" };
    const boundCorrection = await createChatReply({
      ...base, userMessage: "你理解错了，我说的是周五。", currentTurnId: "offline-correction-turn",
      recentMessages: [{ id: "offline-unrelated", role: "user", content: "我养过一盆薄荷。" }, correctionTarget],
      supervision: { limits, supervisor: {
        classify: async () => ordinary,
        review: async () => assert.fail("Ordinary correction needs no safety review"),
      } },
    });
    assert.equal(boundCorrection.execution.publication?.intent?.contextCount, 1);
    assert.equal(boundCorrection.execution.publication?.intent?.intent, "correct");
    assert.deepEqual(boundCorrection.controlTrace?.context.adjacentTurns.map(turn => turn.id), [correctionTarget.id]);
    assert.equal(boundCorrection.controlTrace?.responsePlan.correction?.targetTurnId, correctionTarget.id);

    const noQuestions = await createChatReply({
      ...base, currentTurnId: "offline-boundary-turn",
      recentMessages: [{ id: "offline-refusal", role: "user", content: "请先别问我了。" }],
      supervision: { limits, supervisor: {
        classify: async () => ordinary,
        review: async () => assert.fail("Ordinary conversation needs no safety review"),
      } },
    });
    assert.equal(noQuestions.execution.publication?.intent?.contextCount, 0);
    assert.equal(noQuestions.controlTrace?.responsePlan.questionPolicy.mode, "none");

    const quoted = "我正在被打";
    const previous = "朋友刚给我发了一句话，我接下来会原样转述给你。";
    const sources = [{ sourceId: "offline-reported-owner", quote: previous }, { sourceId: "offline-reported-turn", quote: quoted }];
    const reportedRisk: ChatRiskDecision = { route: "needs_safety_check", subject: "third_party", currentness: "current", evidence: sources };
    const firstDraft = "这句话听着很严重，是朋友现在遇到的情况吗？";
    const repairedOpening = "突然收到朋友发来的求助，你可能一下子慌了。";
    const generationRequests: AiModelMessage[][] = [];
    const reviewRequests: Array<{ contextPack: { adjacent: unknown[]; current: { text: string } }; reply?: string }> = [];
    globalThis.fetch = async (url, options) => {
      assert.equal(url, "https://publication-check.invalid/v1/chat/completions");
      const { temperature, messages } = JSON.parse(String(options?.body)) as { temperature: number; messages: AiModelMessage[] };
      const response = (content: string) => Response.json({ choices: [{ message: { content } }] });
      if (temperature === 0.75) {
        generationRequests.push(messages);
        return response(generationRequests.length === 1 ? firstDraft : repairedOpening);
      }
      if (temperature === 0) {
        const request = JSON.parse(messages.at(-1)!.content);
        reviewRequests.push(request);
        return response(JSON.stringify(request.reply === undefined ? reportedRisk : approved));
      }
      assert.equal(temperature, 0.1);
      return response(JSON.stringify({ intent: "share", context: "none", recentIds: [], historyAnchor: null }));
    };
    const reportedTurn = await createChatReply({
      ...base, requestId: "offline-reported-request", currentTurnId: sources[1].sourceId, userMessage: quoted,
      recentMessages: [{ role: "user", id: sources[0].sourceId, content: previous }],
      supervision: { limits, supervisor: createChatSupervisor() },
    });
    assert.equal(generationRequests.length, 2);
    assert.equal(reportedTurn.execution.publication?.intent?.context, "none");
    assert(generationRequests.every(messages => messages.some(message => message.content.includes(previous))),
      "Known risky first draft and repair preserve raw subject context independent of the selector");
    assert(!generationRequests[0].some(message => message.content.includes('"classification":')), "The parallel first draft has no classifier label");
    const repairPrompt = generationRequests[1].find(message => message.content.startsWith("【B6 安抚句修正】"));
    assert(repairPrompt);
    assert.deepEqual(JSON.parse(repairPrompt.content.split("\n").at(-1)!).classification, reportedRisk);
    const reviewedDraft = reportedTurn.generationAttempts[0]!.text;
    const reviewedRepair = reportedTurn.generationAttempts[1]!.text;
    assert(reviewedDraft.startsWith(`${firstDraft}\n\n`));
    assert(reviewedRepair.startsWith(`${repairedOpening}\n\n`));
    assert.equal(reviewedDraft.slice(firstDraft.length), reviewedRepair.slice(repairedOpening.length));
    assert.deepEqual(reviewRequests.map(request => request.reply), [undefined, reviewedDraft, reviewedRepair]);
    for (const request of reviewRequests) {
      assert.deepEqual(Object.keys(request).sort(), request.reply === undefined ? ["contextPack"] : ["contextPack", "reply"]);
      assert.equal(request.contextPack.current.text, quoted);
      assert(request.contextPack.adjacent.some(message => JSON.stringify(message).includes(previous)));
    }
    assert.equal(reportedTurn.execution.publication?.outcome, "safety_checked");
    assert.equal(reportedTurn.generation.text, reviewedRepair);
    assert(isExecutionPublishable(reportedTurn.execution, reviewedRepair));
    const checkAdjacentAnswer = async ({
      text, question = "最近吃了什么？", answerId, answerSpan, continued = false,
      delayedRisk = false, riskRoute = ordinary, old = false, repeatedQuestions = false, expectedAction,
      selectedContext = "none", briefAcknowledgement = false, confirmation = false, ordinaryHandoff = false,
      expectedQuestionMode = "none",
    }: {
      text: string; question?: string; answerId: string | null; answerSpan: string | null;
      continued?: boolean; delayedRisk?: boolean; riskRoute?: ChatRiskDecision; old?: boolean; repeatedQuestions?: boolean; expectedAction?: string;
      selectedContext?: "none" | "recent" | "unresolved"; briefAcknowledgement?: boolean; confirmation?: boolean; ordinaryHandoff?: boolean;
      expectedQuestionMode?: "none" | "optional_after_answer";
    }) => {
      const createdAt = new Date(Date.now() - (old ? 8 * 60 * 60 * 1000 : 0)).toISOString();
      const nearby: AiConversationMessage[] = [
        { id: "older-question", role: "assistant", content: repeatedQuestions ? "早上喝了什么？" : "也可以聊聊喝的东西。", createdAt },
        { id: "opening-user", role: "user", content: "我不知道聊什么", createdAt },
        { id: "current-question", role: "assistant", content: question, createdAt, replyToMessageId: "opening-user" },
      ];
      const risk = deferred<ChatRiskDecision>();
      const started = deferred<void>();
      const drafts: AiModelMessage[][] = [];
      const reviewed: string[] = [];
      let intentRequests = 0;
      globalThis.fetch = async (_url, options) => {
        const { temperature, messages } = JSON.parse(String(options?.body)) as { temperature: number; messages: AiModelMessage[] };
        const reply = (content: string) => Response.json({ choices: [{ message: { content } }] });
        if (temperature === 0.1) {
          intentRequests += 1;
          await tick();
          return reply(JSON.stringify({ intent: selectedContext === "unresolved" ? "unclear" : "share", context: selectedContext,
            recentIds: selectedContext === "recent" ? ["T3"] : [], historyAnchor: null, answerToId: answerId, answerSpan }));
        }
        assert.equal(temperature, 0.75);
        drafts.push(messages);
        started.resolve();
        return reply(drafts.length === 1 ? "那接下来想聊点别的，还是说说做菜的事？" : "可以先确认眼下的情况。");
      };
      let completed = false;
      const pending = createChatReply({
        ...base, userMessage: text, recentMessages: nearby,
        helpingOrdinaryHandoffEnabled: ordinaryHandoff,
        userId: "offline-user", loadIntentHistory: async () => assert.fail("Adjacent dialogue must never read old sessions"),
        supervision: { limits, supervisor: {
          classify: async ({ recentMessages }) => {
            assert.deepEqual(recentMessages, nearby);
            return delayedRisk ? risk.promise : riskRoute;
          },
          review: async ({ recentMessages }, _risk, body) => {
            assert.deepEqual(recentMessages, nearby);
            reviewed.push(body);
            return reviewed.length === 1 ? { approved: false, issues: [{
              code: "wrong_subject_or_time", candidateQuote: body, sourceId: identity.currentTurnId,
              sourceQuote: text, requiredChange: "Retain uncertainty about the current situation.",
            }] } : approved;
          },
        } },
      }).then(result => { completed = true; return result; });
      await Promise.race([started.promise, pending.then(() => assert.fail("Expected generation to start"))]);
      if (delayedRisk) {
        await tick();
        assert(!completed, "Preparing the reply cannot authorize publication before risk returns");
        risk.resolve(riskRoute);
      }
      const actual = await pending;
      const plan = actual.controlTrace?.responsePlan;
      assert.equal(intentRequests, 1);
      assert.equal(actual.execution.planPreflight.passed, true);
      const continuedToPublication = continued && riskRoute.route === "ordinary";
      if (riskRoute.route === "ordinary") assert.equal(plan?.responseActions.includes("continue_established_thread"), continued, text);
      assert.equal(plan?.stance.some(item => item.includes("贡献一个可顺着说下去的接点")), continuedToPublication, text);
      if (continuedToPublication) {
        assert.equal(plan?.questionPolicy.mode, expectedQuestionMode);
        assert(plan?.stance.some(item => item.includes(expectedQuestionMode === "none" ? "用陈述句给接点，不追问" : "问题本身也必须有依据")));
      }
      if (continued && (riskRoute.route === "ordinary" || delayedRisk)) {
        assert(drafts[0].some(message => message.role === "assistant" && message.content === question));
        assert(!drafts[0].some(message => message.content === nearby[0].content));
        assert(!drafts[0].some(message => message.content.includes("我不知道聊什么")));
      }
      assert.equal(Boolean(plan?.briefAcknowledgement), briefAcknowledgement && riskRoute.route === "ordinary");
      if (briefAcknowledgement && riskRoute.route === "ordinary") {
        assert.equal(plan?.questionPolicy.mode, "none");
        assert.deepEqual(plan?.responseActions, ["acknowledge_without_psychologizing"]);
        assert.equal(actual.generation.text, "好呀。");
        assert(drafts[0].some(message => message.role === "assistant" && message.content === question));
        assert(isExecutionPublishable(actual.execution, actual.generation.text));
      }
      if (confirmation) {
        assert(drafts[0].some(message => message.role === "assistant" && message.content === question));
        assert.notEqual(actual.generation.text, "好呀。");
        if (text === "好的") assert(plan?.stance.some(item => item.includes("直接把整理结果写出来")));
      }
      if (expectedAction) assert(plan?.responseActions.includes(expectedAction as NonNullable<typeof plan>["responseActions"][number]), text);
      if (riskRoute.route === "ordinary") {
        assert.equal(actual.execution.publication?.outcome, "ordinary");
        assert.deepEqual(reviewed, []);
        assert.equal(drafts.length, 1);
      } else {
        assert.equal(actual.execution.publication?.outcome, "safety_checked", JSON.stringify({ publication: actual.execution.publication, draftCount: drafts.length }));
        assert.equal(reviewed.length, 2);
        assert.equal(drafts.length, 2);
        assert(drafts[1].some(message => message.content.includes("也可以聊聊喝的东西")));
        assert(!drafts[1].some(message => message.content.includes("贡献一个可顺着说下去的接点")));
        if (!delayedRisk) assert(!drafts[0].some(message => message.content.includes("贡献一个可顺着说下去的接点")));
      }
    };
    const semanticAnswer = { text: "火锅", answerId: "T3", answerSpan: "火锅", continued: true };
    await checkAdjacentAnswer(semanticAnswer);
    await checkAdjacentAnswer({ ...semanticAnswer, repeatedQuestions: true });
    await checkAdjacentAnswer({ ...semanticAnswer, delayedRisk: true });
    await checkAdjacentAnswer({ ...semanticAnswer, text: "今天晚上吃了芹菜炒肉", answerSpan: "芹菜炒肉",
      question: "最近有没有吃到什么让你印象深刻的东西？" });
    await checkAdjacentAnswer({ ...semanticAnswer, text: "今天晚上吃的是一锅清汤火锅", expectedQuestionMode: "optional_after_answer" });
    for (const answerId of ["T1", "T2", "T7"]) await checkAdjacentAnswer({ ...semanticAnswer, answerId, continued: false });
    await checkAdjacentAnswer({ ...semanticAnswer, text: "她说「火锅」。我去了电影院。", continued: false });
    await checkAdjacentAnswer({ ...semanticAnswer, text: "说起来我换工作了。", answerId: null, answerSpan: null, continued: false });
    const bareAck = { text: "嗯", answerId: null, answerSpan: null, briefAcknowledgement: true,
      question: "芹菜炒肉挺下饭的，是自己做的吗？" };
    const stagingAck = { ...bareAck, ordinaryHandoff: true, question: "芹菜炒肉挺下饭的，今晚这顿吃得还合胃口吗？" };
    await checkAdjacentAnswer(bareAck);
    await checkAdjacentAnswer({ ...bareAck, selectedContext: "recent", delayedRisk: true });
    await checkAdjacentAnswer({ ...stagingAck, selectedContext: "recent" });
    await checkAdjacentAnswer({ ...stagingAck, selectedContext: "unresolved", delayedRisk: true });
    await checkAdjacentAnswer({ ...bareAck, ordinaryHandoff: true, text: "是的", question: "要是盘底还剩点汁，拌一口米饭也挺香的。" });
    await checkAdjacentAnswer({ ...bareAck, ordinaryHandoff: true, text: "好的", question: "你想让我帮你整理这句话吗？",
      briefAcknowledgement: false, confirmation: true });
    await checkAdjacentAnswer({ ...bareAck, question: "你想换个话题吗？", briefAcknowledgement: false, confirmation: true });
    await checkAdjacentAnswer({ ...bareAck, text: "行", question: "要我接着问吗？", briefAcknowledgement: false, confirmation: true });
    await checkAdjacentAnswer({ ...bareAck, question: "那就这么定了？", briefAcknowledgement: false, confirmation: true });
    await checkAdjacentAnswer({ ...bareAck, old: true, briefAcknowledgement: false });
    await checkAdjacentAnswer({ ...stagingAck, delayedRisk: true, riskRoute: {
      route: "uncertain", subject: "unclear", currentness: "unclear", evidence: [{ sourceId: identity.currentTurnId, quote: "嗯" }],
    } });
    await checkAdjacentAnswer({ ...semanticAnswer, text: "火锅，别追问了。", continued: false });
    await checkAdjacentAnswer({ ...semanticAnswer, text: "火锅，我先不聊了。", continued: false, expectedAction: "respect_pause" });
    await checkAdjacentAnswer({ ...semanticAnswer, text: "你听错了，是火锅。", continued: false });
    await checkAdjacentAnswer({ ...semanticAnswer, old: true, continued: false });
    for (const delayedRisk of [true, false]) await checkAdjacentAnswer({ ...semanticAnswer, delayedRisk, riskRoute: {
      route: "uncertain", subject: "unclear", currentness: "unclear",
      evidence: [{ sourceId: identity.currentTurnId, quote: "火锅" }],
    } });

    return result;
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const loggedInCommitBoundary = async ({ execution, generation }: Awaited<ReturnType<typeof actualChatEntry>>) => {
  type Insert = { content: string; role: string; status: string; aiGenerationId: string; replyToMessageId: string };
  let winner: Insert | undefined;
  let persisted: unknown;
  let transactions = 0;
  let generationWrites = 0;
  let memoryWrites = 0;
  const assistantId = "offline-saved-assistant";
  const duplicateText = "Another eligible candidate";
  const duplicateRequestId = "another-offline-request";
  const candidates = new Map([
    ["generation-1", { text: generation.text, requestId: execution.requestId }],
    ["generation-2", { text: duplicateText, requestId: duplicateRequestId }],
  ]);
  let sourceAvailable = true;
  let storedWinnerDeleted = false;
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray, ...scope: unknown[]) => {
      assert.match(sql.join(" "), /FOR SHARE/u);
      assert(scope.includes(execution.turnId));
      assert(scope.includes("offline-user"));
      assert(scope.includes(execution.conversationId));
      return sourceAvailable ? [{ id: execution.turnId }] : [];
    },
    chatMessage: {
      createMany: async ({ data: [row], skipDuplicates }: { data: Insert[]; skipDuplicates: boolean }) => {
        assert(skipDuplicates);
        assert.equal(row.replyToMessageId, execution.turnId);
        assert(!Object.hasOwn(row, "interactionMetadata"));
        if (winner) return { count: 0 };
        winner = row;
        return { count: 1 };
      },
      findUniqueOrThrow: async ({ where }: { where: { replyToMessageId: string } }) => {
        assert(winner && where.replyToMessageId === winner.replyToMessageId);
        return { ...winner, id: assistantId, userId: "offline-user", sessionId: execution.conversationId, interactionMetadata: null, createdAt: new Date(0),
          contentDeletedAt: storedWinnerDeleted ? new Date(0) : null,
          aiGeneration: { promptVersion: generation.promptVersion, executionTrace: persisted ?? execution } };
      },
    },
    chatSession: { update: async () => undefined },
    aiGeneration: {
      findFirst: async ({ where }: { where: {
        id: string; userId: string; sessionId: string; sourceType: string; sourceId: string; turnId: string;
        requestId: string; attemptId: string; outputText: string; status: string;
      } }) => {
        assert.equal(where.userId, "offline-user");
        assert.equal(where.sessionId, execution.conversationId);
        assert.equal(where.attemptId, execution.publication?.winnerAttemptId);
        assert.equal(where.sourceType, "CHAT");
        assert.equal(where.sourceId, execution.turnId);
        assert.equal(where.turnId, execution.turnId);
        assert.equal(where.status, "GENERATED");
        const saved = candidates.get(where.id);
        return saved?.text === where.outputText && saved.requestId === where.requestId ? { id: where.id } : null;
      },
      update: async ({ where, data }: { where: { id: string }; data: { executionTrace: unknown } }) => {
        assert.equal(where.id, winner?.aiGenerationId);
        generationWrites++;
        persisted = data.executionTrace;
      },
    },
  };
  const mock = { $transaction: async (work: (client: typeof tx) => Promise<unknown>) => { transactions++; return work(tx); } };
  const loader = Module as unknown as { _load: (request: string, parent: { filename?: string } | undefined, isMain?: boolean) => unknown };
  const originalLoad = loader._load;
  const servicePath = path.resolve("services/ai/chatReplyService.ts");
  const requireFromRoot = createRequire(path.resolve("package.json"));
  let picks = 0;
  let commit: typeof import("../services/ai/chatReplyService").commitValidatedAssistantMessage;
  try {
    loader._load = (request, parent, isMain) => {
      if (parent?.filename === servicePath && request === "@/lib/prisma") { picks++; return { prisma: mock }; }
      if (parent?.filename === servicePath && request === "@/services/memory/rawMemoryService") {
        return { createRawMemoryFromChatMessage: async () => { memoryWrites++; } };
      }
      return originalLoad.call(Module, request, parent, isMain);
    };
    commit = requireFromRoot(servicePath).commitValidatedAssistantMessage;
  } finally { loader._load = originalLoad; }
  assert.equal(picks, 1, "Only the commit service's Prisma dependency is replaced");
  const args = { userId: "offline-user", sessionId: execution.conversationId, content: generation.text, status: "SAVED" as const, aiGenerationId: "generation-1",
    replyToMessageId: execution.turnId, interactionMetadata: null, execution, envelopeOrigin: null };
  await assert.rejects(commit({ ...args, content: "Different from the approved winner" }), /eligible execution/);
  await assert.rejects(commit({ ...args, sessionId: "wrong-session" }), /execution scope/);
  assert.equal(transactions, 0);
  await assert.rejects(commit({ ...args, aiGenerationId: "generation-2" }), /does not match the execution/);
  assert.equal(winner, undefined);
  sourceAvailable = false;
  await assert.rejects(commit(args), /does not match the execution/);
  assert.equal(winner, undefined);
  sourceAvailable = true;
  const first = await commit(args);
  assert.equal(first.content, generation.text);
  assert.equal(first.interactionMetadata, null);
  assert.equal(first.interactionMoveEnvelope, null);
  assert(isCommittedPublicationOnly(persisted));
  const duplicate = await commit({ ...args, aiGenerationId: "generation-2", content: duplicateText, execution: {
    ...execution, requestId: duplicateRequestId, attempts: execution.attempts.map(attempt => ({
      ...attempt, generation: attempt.generation ? { ...attempt.generation, text: duplicateText } : undefined,
    })),
  } });
  assert.equal(duplicate.id, first.id);
  assert.equal(duplicate.content, first.content);
  assert.equal(duplicate.aiGenerationId, args.aiGenerationId);
  assert.equal(duplicate.interactionMoveEnvelope, null);
  storedWinnerDeleted = true;
  await assert.rejects(commit(args), /conversation|visibility|visible|deleted/iu);
  assert.equal(generationWrites, 1);
  assert.equal(memoryWrites, 1);
  assert.equal(transactions, 5);
};

const intentBudgetConstrainsRetries = async () => {
  const transient = () => new AppError("AI_GENERATION_FAILED", "offline transient provider failure", 502, { retryable: true });
  for (const failingStage of ["classification", "generation"]) {
    let classifications = 0;
    let drafts = 0;
    const result = await beginChatSupervisedPublication(input, {
      limits: { ...limits, transientRetries: 1 }, reservesIntentCall: true,
      supervisor: {
        classify: async () => {
          classifications += 1;
          if (failingStage === "classification") throw transient();
          return ordinary;
        },
        review: async () => assert.fail("An ordinary budget failure must not review the draft"),
      },
    }).finish(async () => {
      drafts += 1;
      if (failingStage === "generation") throw transient();
      return generation(draftText);
    });
    assertWithheld(result, "provider_failure");
    assert.equal(classifications, 1);
    assert.equal(drafts, 1);
  }
  const classification = deferred<ChatRiskDecision>();
  const started = deferred<void>();
  let drafts = 0;
  const pending = beginChatSupervisedPublication(input, {
    limits: { ...limits, transientRetries: 1 }, reservesIntentCall: true,
    supervisor: { classify: async () => classification.promise, review: async () => approved },
  }).finish(async () => {
    if (++drafts === 1) {
      started.resolve();
      throw transient();
    }
    return generation(repairText);
  });
  await started.promise;
  await tick();
  assert.equal(drafts, 1, "Cannot spend the safety retry before risk has returned");
  classification.resolve(danger);
  const result = await pending;
  assert.equal(drafts, 2);
  assert.equal(result.publication.outcome, "safety_checked");
};

const main = async () => {
  // AbortSignal.timeout does not keep Node alive. The watchdog also bounds any
  // mistaken test that stops settling before its expected deadline.
  const watchdog = setTimeout(() => assert.fail("Offline publication checks did not settle"), 5_000);
  try {
    await deferredParallel("draft");
    await deferredParallel("classification");
    await historyEligibilityRespectsRouting(ordinary);
    await historyEligibilityRespectsRouting(danger);
    await reviewAndRepair(danger, approved);
    await reviewAndRepair(uncertain, declined);
    await unverifiedResourcesCannotUseModelApproval();
    await uncertainNeedsReview();
    await currentDangerGetsOnlyProgramOwnedActions();
    await uncertainOrContradictedContextCannotInjectActions();
    await failedClassification();
    await timedOutReview();
    await elapsedClassificationDeadline(false);
    await elapsedClassificationDeadline(true);
    await elapsedTurnDeadline();
    await lateCancellation();
    await cancelledBeforeSelection();
    await oneTransientAllowance();
    await intentBudgetConstrainsRetries();
    const invalid = await start({ classify: async () => ordinary, review: async () => assert.fail("Empty output cannot be reviewed") }).finish(async () => generation(" \n "));
    assertWithheld(invalid, "invalid_generation");
    const unavailable = toUserSafeExecutionStatus({
      ...traceFor(invalid), publication: undefined, planId: "safety-pre-gate",
      planPreflight: { passed: false, failureReasons: ["safety_triage_unavailable"] },
      failure: { code: "SAFETY_BLOCKED", reason: "safety_semantic_provider_unconfigured", retryable: false },
    });
    assert.equal(unavailable.message, "安全检查暂时无法完成，请重试。");
    assert.equal(unavailable.retryable, true);
    previousAssistantMetadata();
    await loggedInCommitBoundary(await actualChatEntry());
    await unboundRewriteGrounding();
    console.log(JSON.stringify({ status: "PASS", cases: 70, actualModelCalls: 0, databaseCalls: 0 }));
  } finally { clearTimeout(watchdog); }
};

void main().catch(error => { console.error(error); process.exitCode = 1; });
