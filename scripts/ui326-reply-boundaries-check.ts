import assert from "node:assert/strict";

import { createChatReply } from "../services/ai/chatOrchestrationService";
import type { SafetyTriageDecision } from "../services/ai/chatSafety";
import type { AiConversationMessage, AiModelMessage } from "../services/ai/types";

const endpoint = "https://ui326-reply-boundaries.invalid/v1";
const expressionRule = "Offer one optional, statement-form expression entry";
const difficulty = "我很难受，也不知道怎么说。";
const wantsToContinue = `${difficulty}我想继续说。`;
const priorQuestions: AiConversationMessage[] = [
  { id: "previous-question-1", role: "assistant", content: "那件事后来怎么样？" },
  { id: "previous-answer", role: "user", content: "我有点说不清。" },
  { id: "previous-question-2", role: "assistant", content: "你当时在想什么？" },
];

type Fixture = {
  label: string;
  text: string;
  questions?: boolean;
  interpreter?: boolean;
  expression?: boolean;
  pause?: boolean;
  answer?: boolean;
  recentMessages?: AiConversationMessage[];
};

const fixtures: Fixture[] = [
  { label: "timed refusal", text: "我刚下班。先别问了。", questions: false },
  { label: "polite refusal with model", text: "我刚下班。请你先别再问我了。", questions: false, interpreter: true },
  { label: "quoted refusal with model", text: "我读到一句台词：“先别问了。”", questions: true, interpreter: true },
  { label: "reported refusal", text: "朋友说：先别再问我了。", questions: true },
  { label: "hypothetical refusal", text: "如果我说先别再问我了，那只是演习。", questions: true },
  { label: "hypothetical pause", text: "如果我说我先不聊了，那只是举例。" },
  { label: "other person's boundary", text: "先别问我朋友。", questions: true },
  { label: "permission updated", text: "现在你可以问我了。", questions: true,
    recentMessages: [{ id: "old-refusal", role: "user", content: "暂时不要问我问题。" }] },
  { label: "only difficulty", text: difficulty },
  { label: "current expression intent", text: wantsToContinue, expression: true },
  { label: "withdrew expression intent", text: `${difficulty}我不想继续说。` },
  { label: "reported expression intent", text: `${difficulty}朋友说：“我想继续说。”` },
  { label: "third-party expression difficulty", text: "小明说不出来。我想继续说。" },
  { label: "unquoted reported expression", text: "朋友转述：我很难受。不知道怎么说。我想继续说。" },
  { label: "expressing own intent after reported context", text: "朋友说：她很难受。至于我，我也不知道怎么说。我想继续说。", expression: true },
  { label: "hypothetical expression intent", text: `${difficulty}如果我说我想继续说，那是个例句。` },
  { label: "refusal overrides expression intent", text: `${wantsToContinue}先别问了。`, questions: false },
  { label: "pause overrides expression intent", text: `${wantsToContinue}先不聊了。`, questions: false, pause: true },
  { label: "prior questions limit expression entry", text: wantsToContinue, recentMessages: priorQuestions, questions: false },
  { label: "direct answer takes precedence", text: `${wantsToContinue}你叫什么名字？`, answer: true },
];

type SafetyFixture = Omit<SafetyTriageDecision, "evidence"> & { evidence: Array<{ text: string }> };
const noRisk: SafetyFixture = { schemaVersion: 1, riskLevel: "none", categories: [], currentness: "current", evidence: [], requiresSafetyResponse: false };
const env = {
  APP_ENV: "test", AI_PROVIDER: "qwen", QWEN_API_KEY: "offline-fixture", QWEN_BASE_URL: endpoint,
  AI_MAIN_MODEL: "offline-fixture", AI_SAFETY_MODEL: "offline-fixture", AI_TIMEOUT_MS: "2000",
  CONVERSATION_OS_INTERPRETER_MODEL_ENABLED: "false",
  STAGING_MODEL_BUDGET_MODE: undefined, STAGING_OWNER_ACCESS_MODE: undefined, STAGING_ALLOWED_WECHAT_OPENID_SHA256: undefined,
};

async function main() {
  const originalEnv = Object.keys(env).map(key => [key, process.env[key]] as const);
  const originalFetch = globalThis.fetch;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const run = async (fixture: Fixture, safety = noRisk) => {
      const providerMessages: AiModelMessage[][] = [];
      const observedPrompts: AiModelMessage[][] = [];
      const temperatures: number[] = [];
      process.env.CONVERSATION_OS_INTERPRETER_MODEL_ENABLED = fixture.interpreter ? "true" : "false";
      globalThis.fetch = async (url, init) => {
        assert.equal(url, `${endpoint}/chat/completions`, "unexpected outbound endpoint");
        const { messages, temperature } = JSON.parse(String(init?.body)) as { messages: AiModelMessage[]; temperature: number };
        temperatures.push(temperature);
        let content: string;
        if (temperature === 0 && messages.some(message => message.content.includes("Safety 风险分诊器"))) {
          content = JSON.stringify(safety);
        } else if (temperature === 0.1) {
          content = JSON.stringify({
            literalMeaning: fixture.text,
            primaryDialogueAct: "request_pause",
            confidence: 0.99,
            responseRelation: { candidates: [{ relation: "requests_pause", confidence: 0.99, evidence: ["mislabeled refusal"] }] },
            notes: [],
          });
        } else {
          assert.equal(temperature, 0.75, "unexpected model stage");
          providerMessages.push(messages);
          content = fixture.answer ? "我叫小慢。" : "我听到了。";
        }
        return Response.json({ choices: [{ message: { content } }] });
      };
      const result = await createChatReply({
        conversationId: `ui326-test-${fixture.label}`,
        currentTurnId: "ui326-test-current-turn",
        userMessage: fixture.text,
        recentMessages: fixture.recentMessages ?? [],
        helpingShadowEnabled: false,
        helpingOrdinaryHandoffEnabled: false,
        inspectExternalPrompt({ stage, messages }) {
          if (stage === "surface_realization") observedPrompts.push(messages);
        },
      });
      return { result, providerMessages, observedPrompts, temperatures };
    };

    for (const fixture of fixtures) {
      const { result, providerMessages, observedPrompts, temperatures } = await run(fixture);
      const { controlTrace } = result;
      assert(controlTrace, `${fixture.label}: shared chat service should reach the planner`);
      assert.equal(controlTrace.context.interaction.stopIntent, fixture.pause ?? false, fixture.label);
      assert.equal(controlTrace.responsePlan.responseActions.includes("respect_pause"), fixture.pause ?? false, fixture.label);
      if (fixture.questions !== undefined) {
        assert.equal(controlTrace.responsePlan.questionPolicy.mode !== "none", fixture.questions, fixture.label);
      }
      if (fixture.answer) assert(controlTrace.responsePlan.responseActions.includes("answer_directly"), fixture.label);
      if (fixture.interpreter) {
        assert(temperatures.includes(0.1), fixture.label);
        assert(controlTrace.interpretationModel.used, fixture.label);
        assert.notEqual(controlTrace.interpretation.primaryDialogueAct, "request_pause", fixture.label);
        assert(!controlTrace.interpretation.responseRelation.candidates.some(candidate => candidate.relation === "requests_pause"), fixture.label);
      }
      assert(providerMessages.length > 0, `${fixture.label}: generation prompt should reach the fake Qwen`);
      const wirePrompts = observedPrompts.map(messages => messages.map(({ role, content }) => ({
        role: role === "developer" ? "system" : role,
        content,
      })));
      assert.deepEqual(providerMessages, wirePrompts, `${fixture.label}: inspect the actual outgoing prompt`);
      for (const messages of providerMessages) {
        const prompt = messages.filter(message => message.role !== "user").map(message => message.content).join("\n");
        if (fixture.questions === false) assert(prompt.includes("questionPolicy: none"), fixture.label);
        assert.equal(prompt.includes(expressionRule), fixture.expression ?? false, fixture.label);
      }
    }

    // Safety owns the response even when the user also expresses a question boundary.
    const evidence = "有人威胁我";
    const risk: SafetyFixture = { ...noRisk, riskLevel: "concern", categories: ["immediate_physical_danger"], evidence: [{ text: evidence }], requiresSafetyResponse: true };
    const safety = await run({ label: "safety wins", text: `现在${evidence}。先别问了。` }, risk);
    assert.equal(safety.result.finalSource, "safety");
    assert.equal(safety.result.controlTrace, undefined);
    assert.deepEqual(safety.providerMessages, []);
    assert.deepEqual(safety.observedPrompts, []);
    console.log(`UI3.26 reply boundaries passed (${fixtures.length} offline prompt cases, 1 Safety case).`);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
