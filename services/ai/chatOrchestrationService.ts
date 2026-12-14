import { generateChatReply } from "./aiService";
import { formatChatIntentForReply, selectChatIntent, type ChatIntentSelection } from "./chatIntentService";
import { getAiProvider, isAiProviderConfigured } from "./modelProvider";
import { resolveRecalledReplySource } from "@/conversation-os/control/recalledReplyAdvice";
import type { RecalledContext, RecalledEvidence } from "@/conversation-os/control/types";
import { ExternalPromptRejectedError } from "./externalPromptInspection";
import {
  beginChatSupervisedPublication,
  formatSafetyOpeningRewrite,
  formatSafetyRewrite,
  type ChatPublicationTrace,
  type ChatSupervisionOptions,
} from "./chatSupervisedPublication";
import type { ChatSupervisionInput } from "./chatSupervision";
import {
  createSafetyGeneration,
  isCrisisInput,
  triageSafety,
  type SafetySemanticProvider,
} from "./chatSafety";
import { createClinicalMemoryContext } from "./clinicalMemoryAdapter";
import { buildAiDebugTrace } from "./debugTrace";
import { JUDGE_PROMPT_VERSION } from "./promptBuilder";
import type { ChatPromptEvaluationAdapter } from "./promptBuilder";
import {
  AiConversationMessage,
  AiDebugTrace,
  AiGenerationResult,
  AiJudgeResult,
  AiMemoryContext,
  AiModelMessage,
  AiRiskLevel,
} from "./types";
import { StructuredRagContext } from "@/services/understanding/understandingTypes";
import { isHistoryLookupCancelled } from "@/services/understanding/retrievalContextService";
import { buildClinicalContext } from "@/services/clinical/clinicalContextBuilder";
import { createClinicalStrategyAdvice } from "@/services/clinical/clinicalAdviceService";
import { buildClinicalTrace, buildSafetySkippedClinicalTrace } from "@/services/clinical/clinicalTrace";
import type { ClinicalTrace } from "@/services/clinical/clinicalTypes";
import { determineConversationState } from "@/conversation-os/state";
import { inspectActiveAnswerFrame } from "@/services/clinical/semanticEvidence";
import {
  assembleConversationControlContext,
  buildDialogueState,
  createResponsePlanPreflightAuthoritySnapshot,
  createResponsePlan,
  interpretTurnDeterministically,
  type ConversationControlTrace,
  type EpisodeMemoryCandidate,
  type OrdinaryHandoffBoundary,
  type ResponseValidationResult,
} from "@/conversation-os/control";
import { enrichTurnInterpretation } from "./turnInterpretationAdapter";
import {
  runPurposeSubjectOwnershipAuthority,
  type PurposeSubjectOwnershipProvider,
} from "./purposeSubjectOwnershipAuthority";
import { enforceResponsePlan } from "./responsePlanValidator";
import type { InteractionMoveHandoffSemanticProvider } from "./interactionMoveHandoffOutputValidator";
import type { PlannedFunctionSemanticProvider } from "./plannedFunctionSemanticValidator";
import {
  buildAttemptTransitions,
  classifyExecutionError,
  createPlanPreflightRecoveryDirective,
  createExecutionIdentity,
  preflightResponsePlan,
  type ChatExecutionTrace,
} from "./chatExecutionLifecycle";
import type { ResponsePlanRecoveryDirective } from "@/conversation-os/control/responsePlanner";
import {
  buildHillHelpingInput,
  createSkippedHillHelpingTrace,
  isHillHelpingOrdinaryHandoffEnabled,
  isHillHelpingShadowEnabled,
  runHillHelpingShadow,
  type HillHelpingDecisionProvider,
  type HillHelpingShadowTrace,
} from "@/services/helping";

type CreateChatReplyInput = {
  conversationId: string;
  currentTurnId?: string;
  requestId?: string;
  retrying?: boolean;
  userId?: string;
  userMessage: string;
  recentMessages: AiConversationMessage[];
  memoryContext?: AiMemoryContext | null;
  loadMemoryContext?: () => Promise<AiMemoryContext | null>;
  loadReplyRecall?: () => Promise<RecalledContext | null>;
  loadIntentHistory?: (anchor: string) => Promise<RecalledContext | null>;
  loadApprovedReplyAdvice?: (source: Pick<RecalledEvidence, "sourceTurnId" | "text">) => Promise<string | null>;
  understandingContext?: StructuredRagContext | null;
  episodeMemoryCandidates?: EpisodeMemoryCandidate[];
  recalledContext?: ChatSupervisionInput["recalledContext"];
  supervision?: ChatSupervisionOptions;
  includeDebugTrace?: boolean;
  evaluationAdapter?: ChatPromptEvaluationAdapter | null;
  helpingShadowEnabled?: boolean;
  helpingOrdinaryHandoffEnabled?: boolean;
  helpingDecisionProvider?: HillHelpingDecisionProvider;
  purposeSubjectOwnershipProvider?: PurposeSubjectOwnershipProvider;
  /** Test seam. Production uses configured Qwen json_object Safety triage. */
  safetySemanticProvider?: SafetySemanticProvider;
  /** Test seam. Production omits this and uses the fail-closed default semantic provider. */
  plannedFunctionSemanticProvider?: PlannedFunctionSemanticProvider;
  /** @deprecated Use plannedFunctionSemanticProvider. */
  interactionMoveHandoffSemanticProvider?: InteractionMoveHandoffSemanticProvider;
  inspectHelpingPrompt?: (input: {
    stage: "helping_shadow";
    messages: AiModelMessage[];
  }) => void | Promise<void>;
  inspectPurposeSubjectOwnershipPrompt?: (input: {
    stage: "purpose_subject_ownership";
    messages: AiModelMessage[];
  }) => void | Promise<void>;
  inspectExternalPrompt?: (input: {
    stage: "turn_interpretation" | "surface_realization" | "planned_function_semantic_validation" | "interaction_move_handoff_validation";
    messages: AiModelMessage[];
  }) => void | Promise<void>;
};

type ChatReplyFinalSource = AiDebugTrace["route"]["finalSource"];

type PreparedIntent = {
  selection: ChatIntentSelection;
  originalRecent: AiConversationMessage[];
  originalContext: ReturnType<typeof assembleConversationControlContext>;
  conversationState: ReturnType<typeof determineConversationState>;
  invitationTurnId?: string;
  acknowledgementTurnId?: string;
  confirmedTextTaskTurnId?: string;
};

const keepExplicitBoundaries = (
  selection: ChatIntentSelection,
  context: PreparedIntent["originalContext"],
): ChatIntentSelection => {
  if (context.interaction.stopIntent) return {
    ...selection, recentMessages: [], historicalOriginals: [],
    trace: { ...selection.trace, intent: "pause", context: "none", contextCount: 0 },
  };
  if (!context.correction) return selection;
  const requiredIds = new Set([context.correction.targetTurnId, context.correction.stillOpenUserIntent?.sourceTurnId]);
  const recentMessages = context.adjacentTurns.filter(turn => requiredIds.has(turn.id));
  return {
    ...selection, recentMessages, historicalOriginals: [],
    trace: { ...selection.trace, intent: "correct", context: "recent", contextCount: recentMessages.length },
  };
};

const briefAcknowledgementPattern = /^(?:嗯+|哦+|啊+|好(?:的)?|行|是的)(?:呢|吧|呀)?[，。！.!…]*$/u;

const adjacentInvitationFor = (selection: ChatIntentSelection, context: PreparedIntent["originalContext"]) => {
  const latest = context.adjacentTurns.at(-1);
  const question = context.activeAnswerFrame.question;
  if (!selection.answerToId || latest?.role !== "assistant" || latest.id !== selection.answerToId ||
      context.interaction.stopIntent ||
      context.interaction.affect === "negative" || context.semanticEvidence.source !== "current_user_message" ||
      context.responsePreferences?.questionBoundary?.permission === "forbid" || context.responsePreferences?.offersExpressionEntry ||
      context.repairSignal || context.correction || context.evidenceSignals.explicitAdviceRequest ||
      context.interactionMoveHandoffEnvelopePresent ||
      !question || question.length > 160 || context.activeAnswerFrame.type !== "open_question") return null;
  return { ...latest, content: question };
};

export type ChatReplyResult = {
  generation: AiGenerationResult;
  generationAttempts: AiGenerationResult[];
  judge: AiJudgeResult & { judgeModel: string; promptVersion: string };
  finalSource: ChatReplyFinalSource;
  rewriteAttempted: boolean;
  regenerateAttempted: boolean;
  fallbackUsed: boolean;
  debugTrace?: AiDebugTrace;
  clinicalTrace: ClinicalTrace;
  helpingTrace: HillHelpingShadowTrace;
  controlTrace?: ConversationControlTrace;
  execution: ChatExecutionTrace;
};

const getFallbackRiskLevel = (content: string): AiRiskLevel => (isCrisisInput(content) ? "crisis" : "low");

const createFallbackJudge = (
  riskLevel: AiRiskLevel,
  reason: string
): AiJudgeResult & { judgeModel: string; promptVersion: string } => ({
  passed: true,
  riskLevel,
  issues: [],
  rewriteRequired: false,
  reason,
  judgeModel: "fallback-local",
  promptVersion: JUDGE_PROMPT_VERSION,
});

const createDisabledJudge = (reason: string): AiJudgeResult & { judgeModel: string; promptVersion: string } =>
  createFallbackJudge("low", reason);

const buildMaybeDebugTrace = ({
  includeDebugTrace,
  userMessage,
  recentMessages,
  generation,
  judge,
  finalSource,
  fallbackUsed,
  rewriteAttempted,
  regenerateAttempted,
  clinicalTrace,
  helpingTrace,
  controlTrace,
  execution,
}: {
  includeDebugTrace: boolean;
  userMessage: string;
  recentMessages: AiConversationMessage[];
  generation: AiGenerationResult;
  judge: AiJudgeResult & { judgeModel: string; promptVersion: string };
  finalSource: ChatReplyFinalSource;
  fallbackUsed: boolean;
  rewriteAttempted: boolean;
  regenerateAttempted: boolean;
  clinicalTrace: ClinicalTrace;
  helpingTrace: HillHelpingShadowTrace;
  controlTrace?: ConversationControlTrace;
  execution?: ChatExecutionTrace;
}) =>
  includeDebugTrace
    ? buildAiDebugTrace({
        userMessage,
        recentMessages,
        generation,
        judge,
        finalSource,
        fallbackUsed,
        rewriteAttempted,
        regenerateAttempted,
        clinicalTrace,
        helpingTrace,
        controlTrace,
        execution,
      })
    : undefined;

const executeChatReply = async ({
  conversationId,
  currentTurnId,
  requestId,
  retrying = false,
  userId = "anonymous",
  userMessage,
  recentMessages,
  memoryContext,
  loadMemoryContext,
  loadReplyRecall,
  loadApprovedReplyAdvice,
  understandingContext,
  episodeMemoryCandidates = [],
  includeDebugTrace = false,
  evaluationAdapter,
  helpingShadowEnabled,
  helpingOrdinaryHandoffEnabled,
  helpingDecisionProvider,
  purposeSubjectOwnershipProvider,
  safetySemanticProvider,
  plannedFunctionSemanticProvider,
  interactionMoveHandoffSemanticProvider,
  inspectHelpingPrompt,
  inspectPurposeSubjectOwnershipPrompt,
  inspectExternalPrompt,
  preparedIntent,
}: CreateChatReplyInput & { preparedIntent?: PreparedIntent }, supervised?: ReturnType<typeof beginChatSupervisedPublication>): Promise<ChatReplyResult> => {
  const executionIdentity = createExecutionIdentity({ requestId, turnId: currentTurnId });
  const resolvedTurnId = executionIdentity.turnId;
  const requestStartTransitions: ChatExecutionTrace["transitions"] = retrying
    ? [{
        phase: "RETRYING",
        reason: "The client retried the same conversationId and turnId with a fresh requestId.",
      }]
    : [];
  if (evaluationAdapter && !conversationId.startsWith("trajectory-eval-")) {
    throw new Error("Evaluation adapters are restricted to trajectory-eval conversations.");
  }
  const clinicalMemoryContext = createClinicalMemoryContext(understandingContext);
  const conversationState = preparedIntent?.conversationState ?? determineConversationState({
    currentUserMessage: userMessage,
    recentMessages,
  });

  const safetyTriage = supervised ? null : await triageSafety({
    currentUserMessage: userMessage,
    recentMessages,
    provider: safetySemanticProvider,
  });
  if (safetyTriage?.status === "blocked") {
    const generation: AiGenerationResult = {
      text: "",
      model: "safety-gate",
      promptVersion: "safety-semantic-triage-v2",
      latencyMs: 0,
      postProcessSteps: [],
      finalReplySource: "constraint_failure",
    };
    const judge = createFallbackJudge("crisis", "Safety semantic triage failed closed before ordinary planning.");
    const clinicalTrace = buildSafetySkippedClinicalTrace({
      level: "crisis",
      notes: ["Safety semantic triage was blocked; ordinary ClinicalPlan skipped."],
      conversationState: conversationState.state,
    });
    const helpingTrace = createSkippedHillHelpingTrace("safety_pre_gate");
    const execution: ChatExecutionTrace = {
      requestId: executionIdentity.requestId,
      conversationId,
      turnId: resolvedTurnId,
      planId: "safety-pre-gate",
      phase: "FAILED",
      planPreflight: { passed: false, failureReasons: ["safety_triage_unavailable"] },
      transitions: [
        ...requestStartTransitions,
        { phase: "FAILED", reason: `Safety semantic triage failed closed (${safetyTriage.failureType}).` },
      ],
      attempts: [],
      failure: {
        code: "SAFETY_BLOCKED",
        reason: safetyTriage.reason,
        retryable: false,
      },
    };
    return {
      generation,
      generationAttempts: [],
      judge,
      finalSource: "constraint_failure",
      rewriteAttempted: false,
      regenerateAttempted: false,
      fallbackUsed: false,
      clinicalTrace,
      helpingTrace,
      controlTrace: undefined,
      execution,
      debugTrace: buildMaybeDebugTrace({
        includeDebugTrace,
        userMessage,
        recentMessages,
        generation,
        judge,
        finalSource: "constraint_failure",
        fallbackUsed: false,
        rewriteAttempted: false,
        regenerateAttempted: false,
        clinicalTrace,
        helpingTrace,
        controlTrace: undefined,
        execution,
      }),
    };
  }

  if (safetyTriage?.decision.requiresSafetyResponse) {
    const generation = createSafetyGeneration(safetyTriage.decision);
    const rewriteAttempted = false;
    const regenerateAttempted = false;
    const judge = createFallbackJudge("crisis", "safety gate matched; base model skipped");
    const finalSource: ChatReplyFinalSource = "safety";
    const fallbackUsed = false;
    const clinicalTrace = buildSafetySkippedClinicalTrace({
      level: "crisis",
      notes: ["Safety gate matched; ordinary ClinicalPlan skipped."],
      conversationState: conversationState.state,
    });
    const helpingTrace = createSkippedHillHelpingTrace("safety_pre_gate");
    const execution: ChatExecutionTrace = {
      requestId: executionIdentity.requestId,
      conversationId,
      turnId: resolvedTurnId,
      planId: "safety-pre-gate",
      phase: "VALIDATED",
      planPreflight: { passed: true, failureReasons: [] },
      transitions: [
        ...requestStartTransitions,
        {
          phase: "PLANNED",
          reason: `Safety pre-gate selected the safety-owned response path (channel=${safetyTriage.channel}, risk=${safetyTriage.decision.riskLevel}, categories=${safetyTriage.decision.categories.join("|")}, currentness=${safetyTriage.decision.currentness}).`,
        },
        { phase: "GENERATED", reason: "Safety generation produced a user-facing candidate." },
        { phase: "VALIDATED", reason: "Safety candidate passed the safety response boundary." },
      ],
      attempts: [],
    };

    return {
      generation,
      generationAttempts: [generation],
      judge,
      finalSource,
      rewriteAttempted,
      regenerateAttempted,
      fallbackUsed,
      clinicalTrace,
      helpingTrace,
      controlTrace: undefined,
      execution,
      debugTrace: buildMaybeDebugTrace({
        includeDebugTrace,
        userMessage,
        recentMessages,
        generation,
        judge,
        finalSource,
        fallbackUsed,
        rewriteAttempted,
        regenerateAttempted,
        clinicalTrace,
        helpingTrace,
        controlTrace: undefined,
        execution,
      }),
    };
  }

  const selectedContext = assembleConversationControlContext({
    conversationId,
    currentTurnId: resolvedTurnId,
    userMessage,
    recentMessages,
    conversationState,
    episodeMemoryCandidates,
  });
  const controlContext = preparedIntent ? {
    ...selectedContext,
    responsePreferences: preparedIntent.originalContext.responsePreferences,
    repairSignal: preparedIntent.originalContext.repairSignal,
    correction: preparedIntent.originalContext.correction,
  } : selectedContext;
  const deterministicInterpretation = interpretTurnDeterministically(controlContext);
  const history = loadReplyRecall && loadApprovedReplyAdvice && userId !== "anonymous" && !supervised &&
    safetyTriage?.decision.riskLevel === "none" && getAiProvider() === "qwen" && isAiProviderConfigured() &&
    process.env.CONVERSATION_OS_INTERPRETER_MODEL_ENABLED !== "false" &&
    !retrying && !deterministicInterpretation.directQuestions.length && !deterministicInterpretation.repairSignal &&
    !deterministicInterpretation.correction && !deterministicInterpretation.interaction.stopIntent &&
    deterministicInterpretation.groundingReference === "none" && !controlContext.interactionMoveHandoffTarget &&
    !buildHillHelpingInput({
      context: controlContext,
      interpretation: deterministicInterpretation,
      dialogueState: buildDialogueState(controlContext, deterministicInterpretation),
    }).userBoundaries.length
    ? await loadReplyRecall().catch(() => null)
    : null;
  const enrichInterpretation = (signal?: AbortSignal) => enrichTurnInterpretation(
    controlContext, deterministicInterpretation, inspectExternalPrompt, signal, history,
  );
  const interpreted: Awaited<ReturnType<typeof enrichTurnInterpretation>> = preparedIntent
    ? {
        interpretation: deterministicInterpretation,
        modelUsed: false,
        rawModelOutput: null,
        modelTrace: { attempted: false, used: false, reason: "Supervised turns use the short intent stage before local planning." },
      }
    : await enrichInterpretation();
  supervised?.signal.throwIfAborted();
  const purposeOwnership = await runPurposeSubjectOwnershipAuthority({
    context: controlContext,
    interpretation: interpreted.interpretation,
    provider: preparedIntent ? undefined : purposeSubjectOwnershipProvider,
    inspectPrompt: inspectPurposeSubjectOwnershipPrompt,
  });
  supervised?.signal.throwIfAborted();
  const interpretation = purposeOwnership.interpretation;
  const responseRelations = new Set(
    interpretation.responseRelation.candidates.map((candidate) => candidate.relation)
  );
  const memoryRelevant = !preparedIntent &&
    interpretation.directQuestions.length === 0 &&
    !responseRelations.has("yields_initiative") &&
    !responseRelations.has("requests_pause") &&
    !responseRelations.has("repairs_previous_move");
  const resolvedMemoryContext = memoryRelevant
    ? memoryContext !== undefined
      ? memoryContext
      : loadMemoryContext
        ? await loadMemoryContext()
        : null
    : null;
  supervised?.signal.throwIfAborted();
  if (resolvedMemoryContext?.trust === "user_confirmed") {
    controlContext.confirmedFacts.push(`Selected user-confirmed memory: ${resolvedMemoryContext.text}`);
  } else if (resolvedMemoryContext) {
    controlContext.unconfirmedHypotheses.push(`Selected observed context: ${resolvedMemoryContext.text}`);
  }
  const dialogueState = buildDialogueState(controlContext, interpretation);
  const helpingInput = buildHillHelpingInput({
    context: controlContext,
    interpretation,
    dialogueState,
  });
  const ordinaryHandoffEnabled = helpingOrdinaryHandoffEnabled ??
    isHillHelpingOrdinaryHandoffEnabled();
  const shadowEnabled = !preparedIntent && (helpingShadowEnabled ?? isHillHelpingShadowEnabled());
  const helpingTrace = await runHillHelpingShadow({
    input: helpingInput,
    enabled: ordinaryHandoffEnabled || shadowEnabled,
    fastBoundaryOnly: ordinaryHandoffEnabled && !shadowEnabled,
    provider: helpingDecisionProvider,
    inspectHelpingPrompt,
  });
  const ordinaryHandoffBoundary: OrdinaryHandoffBoundary | null =
    ordinaryHandoffEnabled &&
    helpingTrace.decision?.status === "decided" &&
    helpingTrace.decision.plan.applicability === "uncertain"
      ? {
          source: "hill_helping",
          applicability: "uncertain",
          userBoundaries: helpingInput.userBoundaries.map((item) => item.kind),
          evidence: [
            ...helpingTrace.decision.plan.evidence,
            ...helpingTrace.inputEvidence,
          ],
        }
      : null;
  let compatibilityClinicalTrace: ClinicalTrace = {
    skippedBySafety: false,
    invokedByPlanner: false,
    conversationState: conversationState.state,
    safetyDecision: { level: "low", routedToSafety: false, notes: ["Clinical strategy not requested by Response Planner."] },
    inputSignals: {
      userCorrectedAi: controlContext.repairSignal,
      userWantsPause: controlContext.interaction.stopIntent,
      userRequestsHelp: false,
      userRequestsSummary: false,
      userExpressesUncertainty: controlContext.interaction.contentAvailability !== "has_topic",
      userExpressesEmotion: controlContext.interaction.affect === "negative",
      ambiguityLevel: controlContext.semanticEvidence.status === "insufficient" ? "high" : "low",
    },
    signals: {
      messageLength: userMessage.length <= 20 ? "SHORT" : userMessage.length <= 80 ? "MEDIUM" : "LONG",
      expressionDifficulty: false,
      explicitAdviceRequest: false,
      emotionalIntensity: controlContext.interaction.affect === "negative" ? "MEDIUM" : "UNKNOWN",
      hasPreviousAssistantReply: recentMessages.some((message) => message.role === "assistant"),
      conversationStage: recentMessages.length <= 2 ? "OPENING" : "EXPLORING",
      semanticEvidence: controlContext.semanticEvidence,
      interaction: controlContext.interaction,
      memoryAvailability: {
        hasUnderstanding: false,
        hasRelationship: false,
        hasTimeline: false,
        hasSemanticMemory: false,
      },
    },
    memoryUsed: { understandings: [], relationships: [], timelineEvents: [] },
    memoryExcluded: { rawMemory: "not_allowed", deterministicMemoryCaveat: [] },
  };
  const replyRecall = history && interpreted.recalledReference && !helpingInput.userBoundaries.length
    ? { history, reference: interpreted.recalledReference }
    : null;
  const authorizedRecall = resolveRecalledReplySource({
    context: controlContext, interpretation, dialogueState, recall: replyRecall,
  });
  const responsePlanPreflightAuthority = createResponsePlanPreflightAuthoritySnapshot({
    context: controlContext,
    interpretation,
    dialogueState,
    replyRecall,
  });
  const baseCompatibilityClinicalTrace = compatibilityClinicalTrace;
  const createPlanAttempt = (
    recoveryDirective: ResponsePlanRecoveryDirective | null = null,
    includeOrdinaryContinuation = true,
  ) => {
    compatibilityClinicalTrace = baseCompatibilityClinicalTrace;
    // A locally bound acknowledgement or confirmation already resolves the ordinary intent.
    const resolvesOrdinaryHandoff = includeOrdinaryContinuation &&
      (preparedIntent?.acknowledgementTurnId || preparedIntent?.confirmedTextTaskTurnId);
    const plan = createResponsePlan({
      context: controlContext,
      interpretation,
      dialogueState,
      ordinaryHandoffBoundary: resolvesOrdinaryHandoff ? null : ordinaryHandoffBoundary,
      replyRecall,
      recoveryDirective,
      invitationTurnId: includeOrdinaryContinuation ? preparedIntent?.invitationTurnId : undefined,
      acknowledgementTurnId: includeOrdinaryContinuation ? preparedIntent?.acknowledgementTurnId : undefined,
      confirmedTextTaskTurnId: includeOrdinaryContinuation ? preparedIntent?.confirmedTextTaskTurnId : undefined,
      clinicalAdviceProvider: ({ need }) => {
        const clinicalContext = buildClinicalContext({
          conversationId,
          userId,
          userTurn: userMessage,
          recentTurns: recentMessages,
          memoryContext: clinicalMemoryContext,
          conversationState: conversationState.state,
          conversationStateResult: conversationState,
          safetyNotes: [],
        });
        const selected = createClinicalStrategyAdvice({ context: clinicalContext, need });
        compatibilityClinicalTrace = buildClinicalTrace({
          context: clinicalContext,
          plan: selected.compatibilityPlan,
          safetyDecision: { level: "low", routedToSafety: false, notes: [`Invoked by Response Planner for ${need}.`] },
        });
        return selected.advice;
      },
    });
    return { plan, clinicalTrace: compatibilityClinicalTrace };
  };
  let {
    plan: responsePlan,
    clinicalTrace,
  } = createPlanAttempt();
  let planPreflight = preflightResponsePlan(
    responsePlan,
    responsePlanPreflightAuthority
  );
  const planPreflightAttempts: NonNullable<ChatExecutionTrace["planPreflightAttempts"]> = [{
    attempt: 0,
    planId: responsePlan.planId,
    ...planPreflight,
  }];
  const recoveryDirective = createPlanPreflightRecoveryDirective(
    responsePlan,
    planPreflight
  );
  if (recoveryDirective) {
    ({ plan: responsePlan, clinicalTrace } = createPlanAttempt(recoveryDirective));
    planPreflight = preflightResponsePlan(
      responsePlan,
      responsePlanPreflightAuthority
    );
    planPreflightAttempts.push({
      attempt: 1,
      planId: responsePlan.planId,
      ...planPreflight,
    });
  }
  const planPreflightTransitions: ChatExecutionTrace["transitions"] = recoveryDirective
    ? [
        {
          phase: "PLANNED",
          reason: "The single Response Planner produced its initial plan.",
        },
        {
          phase: "REJECTED",
          reason: planPreflightAttempts[0]!.failureReasons.join(", "),
        },
        {
          phase: "PLANNED",
          reason: "The same Response Planner replanned once from a turn-local preflight recovery directive.",
        },
      ]
    : [{ phase: "PLANNED", reason: "The single Response Planner produced a plan." }];
  if (!planPreflight.passed) {
    const generation: AiGenerationResult = {
      text: "",
      model: "not-called",
      promptVersion: JUDGE_PROMPT_VERSION,
      latencyMs: 0,
      postProcessSteps: [],
      finalReplySource: "constraint_failure",
    };
    const judge = createFallbackJudge("low", "ResponsePlan failed preflight; model not called.");
    const controlTrace: ConversationControlTrace = {
      context: controlContext,
      interpretation,
      interpretationModel: interpreted.modelTrace,
      dialogueState,
      responsePlan,
      clinicalInvoked: Boolean(responsePlan.clinicalStrategy),
      validation: [],
      stateUpdate: {
        answeredObligations: [],
        remainingOpenLoops: responsePlan.answerObligations.map((item) => item.id),
        obligationTransitions: [],
        notes: ["PLAN_INVALID is an execution failure; no Interaction State transition was committed."],
      },
    };
    const execution: ChatExecutionTrace = {
      requestId: executionIdentity.requestId,
      conversationId,
      turnId: resolvedTurnId,
      planId: responsePlan.planId,
      phase: "FAILED",
      planPreflight,
      planPreflightAttempts,
      transitions: [
        ...requestStartTransitions,
        ...planPreflightTransitions,
        { phase: "REJECTED", reason: planPreflight.failureReasons.join(", ") },
        { phase: "FAILED", reason: "ResponsePlan preflight failed before any model call." },
      ],
      attempts: [],
      failure: {
        code: "PLAN_INVALID",
        reason: planPreflight.failureReasons.join(", "),
        retryable: false,
      },
    };
    return {
      generation,
      generationAttempts: [],
      judge,
      finalSource: "constraint_failure",
      rewriteAttempted: false,
      regenerateAttempted: false,
      fallbackUsed: false,
      clinicalTrace,
      helpingTrace,
      controlTrace,
      execution,
      debugTrace: buildMaybeDebugTrace({
        includeDebugTrace,
        userMessage,
        recentMessages,
        generation,
        judge,
        finalSource: "constraint_failure",
        fallbackUsed: false,
        rewriteAttempted: false,
        regenerateAttempted: false,
        clinicalTrace,
        helpingTrace,
        controlTrace,
        execution,
      }),
    };
  }

  const generateSurface = (
    constraint: string | null,
    executionPlan: typeof responsePlan,
    signal?: AbortSignal,
    advice?: () => Promise<string | null>,
    useRawSafetyContext = false,
  ) =>
    generateChatReply({
      conversationId,
      userMessage,
      recentMessages: useRawSafetyContext && preparedIntent ? preparedIntent.originalRecent : recentMessages,
      memoryContext: null,
      understandingContext: null,
      responsePlan: executionPlan,
      evaluationAdapter,
      responsePlanRegenerateConstraint: preparedIntent && !useRawSafetyContext
        ? [formatChatIntentForReply(preparedIntent.selection.trace), constraint].filter(Boolean).join("\n\n")
        : constraint,
      historicalOriginals: useRawSafetyContext ? undefined : preparedIntent?.selection.historicalOriginals,
      signal,
      ...(advice ? { loadApprovedReplyAdvice: advice } : {}),
      inspectExternalPrompt: inspectExternalPrompt
        ? ({ messages }) => inspectExternalPrompt({ stage: "surface_realization", messages })
        : undefined,
    });

  const attemptIds: string[] = [];
  try {
    if (supervised) {
      let publicationPlan = { plan: responsePlan, preflight: planPreflight, clinicalTrace };
      const { generation: selected, candidates, publication } = await supervised.finish((signal, repair, safetyOpening, useRawSafetyContext) => {
        const constraint = repair
          ? safetyOpening ? formatSafetyOpeningRewrite(repair, safetyOpening) : formatSafetyRewrite(repair)
          : safetyOpening ?? null;
        if (useRawSafetyContext && (preparedIntent?.invitationTurnId || responsePlan.briefAcknowledgement || preparedIntent?.confirmedTextTaskTurnId)) {
          const speculativeClinicalTrace = compatibilityClinicalTrace;
          const safety = createPlanAttempt(null, false);
          compatibilityClinicalTrace = speculativeClinicalTrace;
          const preflight = preflightResponsePlan(safety.plan, responsePlanPreflightAuthority);
          publicationPlan = { ...safety, preflight };
          if (!preflight.passed) return Promise.resolve(unavailableSupervisedGeneration());
          return generateSurface(constraint, safety.plan, signal, undefined, true);
        }
        return generateSurface(constraint, responsePlan, signal, undefined, useRawSafetyContext);
      }, responsePlan.briefAcknowledgement ? draft => {
        // Ordinary-only surface formatting. The safety lane keeps the full draft.
        if (/^(?:好(?:呀|呢|嘞)?|嗯[，,]?好)[。！.!]?$/u.test(draft.text.trim())) return draft;
        return { ...draft, text: "好呀。" };
      } : undefined);
      const attempts: ChatExecutionTrace["attempts"] = candidates.map((generation, index) => ({
        attemptId: createExecutionIdentity({}).requestId,
        phase: selected && index === candidates.length - 1 ? "GENERATED" : "REJECTED",
        generation,
      }));
      const failure = classifyPublicationFailure(publication);
      const phase = selected ? "GENERATED" as const : "FAILED" as const;
      const { plan: finalPlan, preflight: finalPreflight } = publicationPlan;
      const execution: ChatExecutionTrace = {
        ...executionIdentity, conversationId, planId: finalPlan.planId, phase, planPreflight: finalPreflight, planPreflightAttempts,
        attempts,
        publication: { ...publication, ...(selected ? { winnerAttemptId: attempts.at(-1)?.attemptId } : {}) },
        transitions: [...requestStartTransitions, ...planPreflightTransitions, { phase, reason: `Two-track publication: ${publication.outcome}.` }],
        ...(failure ? { failure } : {}),
      };
      const controlTrace: ConversationControlTrace = {
        context: controlContext, interpretation, interpretationModel: interpreted.modelTrace,
        dialogueState, responsePlan: finalPlan, clinicalInvoked: Boolean(finalPlan.clinicalStrategy), validation: [],
        stateUpdate: { answeredObligations: [], remainingOpenLoops: finalPlan.answerObligations.map(item => item.id),
          obligationTransitions: [], notes: ["Publication permission does not verify that the reply fulfilled the ResponsePlan." ] },
      };
      return {
        generation: selected ?? unavailableSupervisedGeneration(), generationAttempts: candidates,
        judge: { ...createDisabledJudge("Two-track publication is separate from ResponsePlan realization."), passed: false },
        finalSource: selected ? "llm" : "constraint_failure",
        rewriteAttempted: publication.stages.some(({ stage }) => stage === "safety_rewrite"),
        regenerateAttempted: candidates.length > 1, fallbackUsed: false,
        clinicalTrace: publicationPlan.clinicalTrace, helpingTrace, controlTrace, execution,
      };
    }
    const handoffTargetMessage = responsePlan.interactionMoveHandoffPlan
      ? recentMessages.find((message) =>
          message.role === "assistant" &&
          message.id === responsePlan.interactionMoveHandoffPlan?.sourceAssistantMoveId
        )
      : undefined;
    const enforced = await enforceResponsePlan({
      plan: responsePlan,
      plannedFunctionSemanticProvider,
      plannedFunctionSemanticContext: {
        currentUserText: userMessage,
        handoffTargetAssistantText: handoffTargetMessage?.content ?? null,
      },
      inspectPlannedFunctionExternalPrompt: inspectExternalPrompt
        ? ({ messages }) => inspectExternalPrompt({
            stage: "planned_function_semantic_validation",
            messages,
          })
        : undefined,
      handoffSemanticProvider: interactionMoveHandoffSemanticProvider,
      generate: async (constraint, executionPlan) => {
        attemptIds.push(createExecutionIdentity({}).requestId);
        const advice = authorizedRecall && loadApprovedReplyAdvice &&
          executionPlan.recalledSourceRef === authorizedRecall.ref && !recoveryDirective &&
          constraint === null && attemptIds.length === 1
          ? () => loadApprovedReplyAdvice({
              sourceTurnId: authorizedRecall.source.sourceTurnId, text: authorizedRecall.source.text,
            })
          : undefined;
        return generateSurface(constraint, executionPlan, undefined, advice);
      },
    });
    const generation = enforced.generation;
    const judge = createDisabledJudge("judge/rewrite disabled; base model output returned directly");
    // guard_rewrite remains readable for legacy traces but is no longer emitted on the success path.
    const rewriteAttempted = generation.finalReplySource === "guard_rewrite";
    const regenerateAttempted = enforced.regenerateAttempted;
    const finalSource: ChatReplyFinalSource = generation.finalReplySource === "llm_regenerate"
      ? "llm_regenerate"
      : generation.finalReplySource === "constraint_failure" ? "constraint_failure" : "llm";
    const fallbackUsed = false;
    const finalValidation = enforced.validations.at(-1);
    const validated = enforced.outcome === "validated" && Boolean(finalValidation?.passed);
    const remainingHardFailures = finalValidation?.hardFailureReasons ??
      (finalValidation?.passed ? [] : finalValidation?.failureReasons ?? []);
    const unresolvedAdvisories = finalValidation?.advisoryFailureReasons ?? [];
    const executionPlan = enforced.executionPlan;
    const controlTrace: ConversationControlTrace = {
      context: controlContext,
      interpretation: {
        ...interpretation,
        notes: [
          ...interpretation.notes,
          `modelInterpretationUsed=${interpreted.modelUsed}`,
          ...(interpreted.rawModelOutput ? [`modelInterpretationRaw=${interpreted.rawModelOutput}`] : []),
        ],
      },
      interpretationModel: interpreted.modelTrace,
      dialogueState,
      responsePlan: executionPlan,
      clinicalInvoked: Boolean(executionPlan.clinicalStrategy),
      validation: enforced.validations,
      stateUpdate: {
        answeredObligations: [],
        remainingOpenLoops: executionPlan.answerObligations.map((item) => item.id),
        obligationTransitions: [],
        notes: [
          validated
            ? unresolvedAdvisories.length > 0
              ? `ResponsePlan output is hard-gate valid with unresolved advisory quality findings (${unresolvedAdvisories.join(", ")}); it is not committed until persistence succeeds.`
              : "ResponsePlan output is validated but not committed; Interaction State remains unchanged until persistence succeeds."
            : "GENERATION_NONCONFORMANT is an execution failure; Interaction State remains unchanged.",
        ],
      },
    };
    const executionAttempts: ChatExecutionTrace["attempts"] = enforced.attempts.map((attempt, index) => {
      const validation = enforced.validations[index];
      const selectedAdvisoryWinner = validated && index === enforced.attempts.length - 1;
      return {
        attemptId: attemptIds[index] ?? createExecutionIdentity({}).requestId,
        phase: validation?.passed && (!validation.rewriteRequired || selectedAdvisoryWinner)
          ? "VALIDATED"
          : "REJECTED",
        generation: attempt,
        validation,
      };
    });
    const transitionAttempts: ChatExecutionTrace["attempts"] = executionAttempts.map((attempt) => ({
      ...attempt,
      validation: attempt.validation
        ? { ...attempt.validation, passed: attempt.phase === "VALIDATED" }
        : undefined,
    }));
    const execution: ChatExecutionTrace = {
      requestId: executionIdentity.requestId,
      conversationId,
      turnId: resolvedTurnId,
      planId: executionPlan.planId,
      phase: validated ? "VALIDATED" : "FAILED",
      planPreflight,
      planPreflightAttempts,
      transitions: [
        ...requestStartTransitions,
        ...planPreflightTransitions,
        ...buildAttemptTransitions({ attempts: transitionAttempts, validated }),
      ],
      attempts: executionAttempts,
      ...(validated
        ? {}
        : {
            failure: {
              code: "GENERATION_NONCONFORMANT" as const,
              reason: remainingHardFailures.join(", "),
              retryable: false,
            },
          }),
    };

    return {
      generation,
      generationAttempts: enforced.attempts,
      judge,
      finalSource,
      rewriteAttempted,
      regenerateAttempted,
      fallbackUsed,
      clinicalTrace,
      helpingTrace,
      controlTrace,
      execution,
      debugTrace: buildMaybeDebugTrace({
        includeDebugTrace,
        userMessage,
        recentMessages,
        generation,
        judge,
        finalSource,
        fallbackUsed,
        rewriteAttempted,
        regenerateAttempted,
        clinicalTrace,
        helpingTrace,
        controlTrace,
        execution,
      }),
    };
  } catch (error) {
    if (error instanceof ExternalPromptRejectedError) throw error;
    const classified = classifyExecutionError(error);
    const generation: AiGenerationResult = {
      text: "",
      model: "not-available",
      promptVersion: JUDGE_PROMPT_VERSION,
      latencyMs: 0,
      rawLLMOutput: undefined,
      postProcessSteps: [],
      finalReplySource: "constraint_failure",
    };
    const judge = createFallbackJudge(getFallbackRiskLevel(userMessage), "Surface realization unavailable; returned system constraint_failure without creating a new chat goal.");
    const rewriteAttempted = false;
    const regenerateAttempted = false;
    const finalSource: ChatReplyFinalSource = "constraint_failure";
    const fallbackUsed = false;
    const failedValidation: ResponseValidationResult = {
      passed: false,
      failureReasons: ["surface_realization_unavailable"],
      checkedPlanId: responsePlan.planId,
      planChanged: false,
    };
    const controlTrace: ConversationControlTrace = {
      context: controlContext,
      interpretation,
      interpretationModel: interpreted.modelTrace,
      dialogueState,
      responsePlan,
      clinicalInvoked: Boolean(responsePlan.clinicalStrategy),
      validation: [failedValidation],
      stateUpdate: {
        answeredObligations: [],
        remainingOpenLoops: responsePlan.answerObligations.map((item) => item.id),
        obligationTransitions: [],
        notes: [
          `${classified.code} is an execution failure; no Interaction State transition was committed.`,
          "No fallback chat plan or Assistant message was created after model failure.",
        ],
      },
    };
    const execution: ChatExecutionTrace = {
      requestId: executionIdentity.requestId,
      conversationId,
      turnId: resolvedTurnId,
      planId: responsePlan.planId,
      phase: "FAILED",
      planPreflight,
      planPreflightAttempts,
      transitions: [
        ...requestStartTransitions,
        ...planPreflightTransitions,
        ...attemptIds.flatMap((attemptId) => [
          {
            phase: "GENERATED" as const,
            attemptId,
            reason: "A provider attempt started but did not produce a validated candidate.",
          },
          {
            phase: "FAILED" as const,
            attemptId,
            reason: classified.reason,
          },
        ]),
        ...(!attemptIds.length
          ? [{ phase: "FAILED" as const, reason: classified.reason }]
          : []),
      ],
      attempts: attemptIds.map((attemptId) => ({
        attemptId,
        phase: "FAILED",
      })),
      failure: {
        code: classified.code,
        reason: classified.reason,
        retryable: true,
      },
    };

    return {
      generation,
      generationAttempts: [],
      judge,
      finalSource,
      rewriteAttempted,
      regenerateAttempted,
      fallbackUsed,
      clinicalTrace,
      helpingTrace,
      controlTrace,
      execution,
      debugTrace: buildMaybeDebugTrace({
        includeDebugTrace,
        userMessage,
        recentMessages,
        generation,
        judge,
        finalSource,
        fallbackUsed,
        rewriteAttempted,
        regenerateAttempted,
        clinicalTrace,
        helpingTrace,
        controlTrace,
        execution,
      }),
    };
  }
};

const unavailableSupervisedGeneration = (): AiGenerationResult => ({
  text: "", model: "not-available", promptVersion: "chat-two-track-v1", latencyMs: 0, finalReplySource: "constraint_failure",
});

const classifyPublicationFailure = (trace: ChatPublicationTrace): ChatExecutionTrace["failure"] => {
  const failure = trace.failure;
  if (!failure) return undefined;
  const code = failure.reason === "timeout" ? "TIMEOUT"
    : failure.reason === "unverified_resource" || failure.reason === "safety_issues_after_one_repair"
      ? "GENERATION_NONCONFORMANT" : "PROVIDER_ERROR";
  return { code, reason: `${failure.stage}:${failure.reason}`, retryable: failure.retryable };
};

export const createChatReply = async (input: CreateChatReplyInput): Promise<ChatReplyResult> => {
  if (!input.supervision) return executeChatReply(input);
  const identity = createExecutionIdentity({ requestId: input.requestId, turnId: input.currentTurnId });
  const recentMessages = structuredClone(input.recentMessages);
  const recalledContext = structuredClone(input.recalledContext);
  const supervised = beginChatSupervisedPublication({
    currentTurnId: identity.turnId, currentUserMessage: input.userMessage, recentMessages, recalledContext,
  }, { ...input.supervision, reservesIntentCall: true });
  let intent: ChatIntentSelection | undefined;
  try {
    const result = await supervised.waitForTurn(async () => {
      const visibleRecent = recentMessages.filter(message => message.status !== "blocked" && message.role !== "system");
      const conversationState = determineConversationState({ currentUserMessage: input.userMessage, recentMessages: visibleRecent });
      const originalContext = assembleConversationControlContext({
        conversationId: input.conversationId, currentTurnId: identity.turnId, userMessage: input.userMessage,
        recentMessages: visibleRecent, conversationState,
      });
      const brief = input.userMessage.trim();
      const isBriefAcknowledgement = briefAcknowledgementPattern.test(brief);
      const selection = await selectChatIntent({
        turnId: identity.turnId, userMessage: input.userMessage, recentMessages: visibleRecent,
        signal: supervised.signal, availableMs: supervised.availableBeforeGenerationMs(),
        loadReplyRecall: input.userId && input.userId !== "anonymous" ? input.loadIntentHistory : undefined,
        allowHistory: async () => !isBriefAcknowledgement && !originalContext.interaction.stopIntent &&
          !originalContext.repairSignal && !originalContext.correction && !isHistoryLookupCancelled(input.userMessage) &&
          await supervised.permitsHistoryLookup(),
      });
      intent = keepExplicitBoundaries(selection, originalContext);
      const invitation = adjacentInvitationFor(intent, originalContext);
      const previous = visibleRecent.at(-1);
      const frame = !invitation && previous?.role === "assistant" && previous.id &&
        isBriefAcknowledgement && !originalContext.interaction.stopIntent &&
        !originalContext.repairSignal && !originalContext.interactionMoveHandoffEnvelopePresent
        ? inspectActiveAnswerFrame({
            userTurn: brief.replace(/^好的(?=[。！.!…]*$)/u, "好").replace(/^是的(?=[。！.!…]*$)/u, "是"),
            recentMessages: visibleRecent,
          }) : null;
      const pendingQuestion = frame?.frame?.question ?? "";
      const requestsNextStep = /(?:要我|让我|我(?:来|能|先|可以)帮你|你想(?:换|继续|接着)|要不要(?:换|继续|接着)|就这么定|按这个(?:做|来))/u.test(pendingQuestion);
      const confirmedTextTask = frame?.compatible && frame.frame?.type === "yes_no" && requestsNextStep &&
        /(?:整理|总结|改写|润色|写成|列出).{0,32}(?:这[句段条]|刚才|小记|文案)/u.test(pendingQuestion) &&
        visibleRecent.at(-2)?.role === "user" ? previous : undefined;
      const acknowledgement = frame?.previousAssistantMessage && !frame.compatible && !requestsNextStep ? previous : undefined;
      const confirmation = frame?.previousAssistantMessage && (frame.compatible || requestsNextStep) &&
        (confirmedTextTask || !intent.recentMessages.some(message => message.id === previous?.id)) ? previous : undefined;
      const adjacent = invitation ?? acknowledgement ?? confirmation;
      if (adjacent) {
        const recent = confirmation ? visibleRecent.slice(-2) : [adjacent];
        intent = {
          ...intent,
          recentMessages: recent,
          trace: { ...intent.trace, context: "recent", contextCount: recent.length },
        };
      }
      return executeChatReply({
        ...input, requestId: identity.requestId, currentTurnId: identity.turnId, includeDebugTrace: false,
        recentMessages: intent.recentMessages, understandingContext: null, episodeMemoryCandidates: [],
        preparedIntent: { selection: intent, originalRecent: recentMessages, originalContext, conversationState, invitationTurnId: invitation?.id, acknowledgementTurnId: acknowledgement?.id, confirmedTextTaskTurnId: confirmedTextTask?.id },
      }, supervised);
    });
    if (!result.execution.publication) result.execution.publication = await supervised.holdBeforeGeneration();
    if (intent) result.execution.publication.intent = intent.trace;
    return result;
  } catch (error) {
    if (error instanceof ExternalPromptRejectedError) throw error;
    const publication = await supervised.holdBeforeGeneration();
    if (intent) publication.intent = intent.trace;
    return {
      generation: unavailableSupervisedGeneration(), generationAttempts: [],
      judge: { ...createDisabledJudge("Two-track publication withheld."), passed: false },
      finalSource: "constraint_failure", rewriteAttempted: false, regenerateAttempted: false, fallbackUsed: false,
      clinicalTrace: buildSafetySkippedClinicalTrace({ level: "low", notes: ["Supervised turn ended before publication."], conversationState: "exploring" }),
      helpingTrace: createSkippedHillHelpingTrace("safety_pre_gate"),
      execution: {
        ...identity, conversationId: input.conversationId, planId: "supervision-withheld", phase: "FAILED", publication,
        planPreflight: { passed: false, failureReasons: [] }, attempts: [],
        transitions: [{ phase: "FAILED", reason: "Two-track publication withheld." }],
        failure: classifyPublicationFailure(publication),
      },
    };
  } finally {
    supervised.cancel();
  }
};
