import { canUseRecalledReplyAdvice, resolveRecalledReplySource } from "./recalledReplyAdvice";
import type {
  ClinicalStrategyAdvice,
  ConversationControlContext,
  DialogueState,
  InteractionMoveSubtype,
  OrdinaryHandoffBoundary,
  OrdinaryPosturePlan,
  OrdinaryPostureSourceSpan,
  PositiveFunctionContract,
  ResponseAction,
  ResponsePlan,
  ReplyRecallEvidence,
  TurnInterpretation,
} from "./types";
import { isProactiveGreetingPromptVersion } from "@/lib/proactive-greeting";
import { projectAffectEvidenceTerms } from "../state";
import { parseCommittedAssistantMoveEnvelope } from "../interactionMoveEnvelope";
import { planInteractionMoveHandoff } from "./interactionMoveHandoffPlanner";
import { isLowEnergyShortConfirmation, previousAssistantAsked, selectOrdinaryHandoffAction } from "./ordinaryHandoff";
import {
  buildCanonicalOrdinaryPostureProvenance,
  buildCanonicalResponsePlanPreflightProvenance,
} from "./responsePlanPreflightAuthority";
import { getRequiredGroundingDisclosure } from "./assistantGrounding";

export type ClinicalAdviceProvider = (input: {
  need: "emotional_support" | "action_support";
  context: ConversationControlContext;
  interpretation: TurnInterpretation;
}) => ClinicalStrategyAdvice | null;

export type ResponsePlanRecoveryDirective = {
  attempt: 1;
  rejectedPlanId: string;
  failureReason: "missing_emotional_support_evidence_spans";
  unavailableActions: readonly ["offer_emotional_support"];
};

const unique = <T>(items: T[]) => Array.from(new Set(items));

const exactPostureSpanSource = (context: ConversationControlContext, span: OrdinaryPostureSourceSpan) => {
  if (span.source === "current_user_turn") {
    return span.sourceTurnId === context.currentTurnId ? context.currentUserMessage : null;
  }
  return context.adjacentTurns.find((turn) =>
    turn.role === "user" && turn.id === span.sourceTurnId && turn.status === "saved"
  )?.content ?? null;
};

const acceptedOrdinaryPosture = ({ context, interpretation, priorityOwned, boundary }: {
  context: ConversationControlContext;
  interpretation: TurnInterpretation;
  priorityOwned: boolean;
  boundary: OrdinaryHandoffBoundary | null;
}): OrdinaryPosturePlan | null => {
  if (priorityOwned) return null;
  const proposal = interpretation.ordinaryPostureProposal;
  const boundaryRejectsExplore = boundary?.userBoundaries.some((item) =>
    item === "no_analysis" || item === "no_questions" || item === "pause" || item === "stop"
  ) ?? false;
  const valid = Boolean(proposal && proposal.sourceSpans.length > 0 &&
    proposal.sourceSpans.every((span) => {
      const source = exactPostureSpanSource(context, span);
      return source !== null && Number.isInteger(span.start) && Number.isInteger(span.end) &&
        span.start >= 0 && span.end > span.start && source.slice(span.start, span.end) === span.text;
    }) && proposal.proposedContribution.targetSpanIndexes.length > 0 &&
    new Set(proposal.proposedContribution.targetSpanIndexes).size === proposal.proposedContribution.targetSpanIndexes.length &&
    proposal.proposedContribution.targetSpanIndexes.every((index) =>
      Number.isInteger(index) && index >= 0 && index < proposal.sourceSpans.length
    ) && proposal.proposedContribution.instruction.trim().length > 0 &&
    proposal.proposedContribution.instruction.trim().length <= 240 && proposal.evidence.some((item) => item.trim()) &&
    !(proposal.mode === "explore" && boundaryRejectsExplore) && !interpretation.responseRelation.ambiguous);
  if (valid && proposal) return {
    mode: proposal.mode,
    sourceSpans: structuredClone(proposal.sourceSpans),
    requiredContribution: {
      targetSpanIndexes: [...proposal.proposedContribution.targetSpanIndexes],
      instruction: proposal.proposedContribution.instruction.trim(),
    },
    evidence: unique(["owner=conversation_os.response_planner", ...proposal.evidence]),
  };
  const start = context.currentUserMessage.search(/\S/u);
  const end = context.currentUserMessage.trimEnd().length;
  if (start < 0 || end <= start) return null;
  return {
    mode: "accompany",
    sourceSpans: [{ source: "current_user_turn", sourceTurnId: context.currentTurnId, start, end, text: context.currentUserMessage.slice(start, end) }],
    requiredContribution: { targetSpanIndexes: [0], instruction: "对用户当前已经表达的具体内容作出贴切回应，并保留由用户决定是否继续或转向的空间。" },
    evidence: ["owner=conversation_os.response_planner", proposal ? "interpreter_proposal_rejected" : "ambiguous_or_missing_proposal_defaults_to_accompany"],
  };
};

const selectEpisodeMemory = ({
  context,
  interpretation,
  dialogueState,
}: {
  context: ConversationControlContext;
  interpretation: TurnInterpretation;
  dialogueState: DialogueState;
}) => {
  const excluded =
    context.safety.triggered ||
    context.semanticEvidence.status === "insufficient" ||
    interpretation.directQuestions.length > 0 ||
    interpretation.repairSignal ||
    dialogueState.repairState.status === "active" ||
    hasActivity(dialogueState, "pausing") ||
    interpretation.responseRelation.candidates.some((candidate) =>
      candidate.relation === "requests_pause" ||
      candidate.relation === "repairs_previous_move" ||
      candidate.relation === "challenges_move_fit"
    );
  if (excluded) return null;
  return [...context.episodeMemoryCandidates]
    .filter((candidate) => candidate.relevanceScore >= 3)
    .sort((left, right) =>
      right.relevanceScore - left.relevanceScore ||
      right.occurredAt.localeCompare(left.occurredAt)
    )[0] ?? null;
};

const assistantNameDisclosures = getRequiredGroundingDisclosure("assistant_name");
const identityDisclosures = getRequiredGroundingDisclosure("identity");
const canonicalAssistantIdentityClaims = unique([
  ...assistantNameDisclosures,
  ...identityDisclosures,
]);
const productIdentityDisambiguation = (context: ConversationControlContext) =>
  `${context.grounding.availableFacts.product.name}是当前产品名称，不是助手称呼。`;

const hasExactAdjacentAssistantCommittedClaim = ({
  context,
  targetTurnId,
  targetProposition,
}: {
  context: ConversationControlContext;
  targetTurnId?: string;
  targetProposition?: string;
}) => {
  if (!targetTurnId || !targetProposition) return false;
  const targetTurn = context.adjacentTurns.find((turn) =>
    turn.id === targetTurnId && turn.role === "assistant" && turn.status !== "blocked"
  );
  if (!targetTurn) return false;
  const parsedEnvelope = parseCommittedAssistantMoveEnvelope(targetTurn.interactionMoveEnvelope);
  const envelopeClaims = parsedEnvelope.status === "valid" &&
      parsedEnvelope.envelope.assistantMoveId === targetTurn.id
    ? parsedEnvelope.envelope.committedMove.claims
    : [];
  return [
    ...envelopeClaims,
    ...(targetTurn.committedAssistantMove?.claims ?? []),
  ].some((claim) => claim.text === targetProposition);
};

const identityContinuationEvidence = ({
  context,
  interpretation,
}: {
  context: ConversationControlContext;
  interpretation: TurnInterpretation;
}) => interpretation.responseRelation.candidates.find((candidate) =>
  candidate.targetOperation === "affirm" &&
  Boolean(candidate.targetProposition) &&
  canonicalAssistantIdentityClaims.includes(candidate.targetProposition as string) &&
  hasExactAdjacentAssistantCommittedClaim({
    context,
    targetTurnId: candidate.targetTurnId,
    targetProposition: candidate.targetProposition,
  })
) ?? null;

const identityRepairEvidence = ({
  context,
  interpretation,
}: {
  context: ConversationControlContext;
  interpretation: TurnInterpretation;
}) => {
  const productName = context.grounding.availableFacts.product.name;
  return interpretation.responseRelation.candidates.find((candidate) =>
    candidate.relation === "repairs_previous_move" &&
    candidate.targetOperation === "repair_or_withdraw" &&
    candidate.targetProposition?.includes(productName) &&
    hasExactAdjacentAssistantCommittedClaim({
      context,
      targetTurnId: candidate.targetTurnId,
      targetProposition: candidate.targetProposition,
    })
  ) ?? null;
};

const hasActivity = (
  state: DialogueState,
  activity: DialogueState["currentActivity"]["primary"]
) => state.currentActivity.primary === activity ||
  state.currentActivity.concurrent.includes(activity);

const emotionalSupportFunctionFor = ({
  message,
  affectEvidence,
}: {
  message: string;
  affectEvidence: ConversationControlContext["interaction"]["affectEvidence"];
}): Extract<PositiveFunctionContract, { action: "offer_emotional_support" }>["supportFunction"] => {
  if (/(?:不想|不要|不用).{0,8}(?:分析|解释|找原因|讲原因)|不知道为什么/u.test(message)) {
    return "reduce_expression_burden";
  }
  if (/(?:说不清|不知道怎么说|不想多说|没法多说|只能说一点|什么也不想说)/u.test(message)) {
    return "return_amount_control";
  }
  if (/(?:不懂我|没懂我|没理解我|没接住我|没有理解我)/u.test(message)) {
    return "acknowledge_current_relational_impact";
  }
  const distinctAffectTargets = new Set(
    affectEvidence.map((span) => `${span.category}:${span.object}`)
  );
  if (distinctAffectTargets.size > 1) return "return_focus_control";
  return "return_amount_control";
};

const replacementFactFromCorrection = (message: string) => {
  const contrast = message.match(
    /(?:不是|不叫)([^，,。；;\s]{1,18}?)[，,；;\s]*(?:而?是|叫)([^，,。；;]{1,24})/u
  );
  const replacement = contrast?.[2]?.trim();
  return replacement?.replace(/^(?:我|你)(?:的)?/u, "").trim() || null;
};

const interactionMoveSubtypeFor = ({
  currentUserMessage,
  targetText,
}: {
  currentUserMessage: string;
  targetText: string;
}): InteractionMoveSubtype | null => {
  if (
    /(?:应该不应该|说教|评判|评价|道德)/u.test(currentUserMessage) ||
    /(?:应该|不应该|必须|不能总|勇敢一点|对错|好坏)/u.test(targetText)
  ) return "moralizing";
  if (
    /(?:说的是|讲的是).{0,24}(?:不是|而不是)|不是在(?:问|说|聊)|转移话题|换(?:了)?话题|重点弄错/u.test(currentUserMessage)
  ) return "topic_switch";
  if (
    /(?:只是在说你会听|只说会听|套话|空话|没有听我说的重点)/u.test(currentUserMessage) ||
    /(?:我在|我会.{0,8}(?:听|陪)|认真听|随时.{0,6}听)/u.test(targetText)
  ) return "generic_listening";
  if (
    /(?:又在追问|别再?问|连续问|问个不停|逼我回答|没有回应.*重点)/u.test(currentUserMessage) ||
    /(?:具体|为什么|什么时候|在哪里|还有谁|怎么想).{0,28}[？?]/u.test(targetText)
  ) return "pressure_question";
  if (
    /(?:不想要建议|不要建议|没要建议|教我怎么做|替我决定)/u.test(currentUserMessage) ||
    /(?:建议|不妨|可以先|方案|主意|怎么做)/u.test(targetText)
  ) return "unsolicited_advice";
  return null;
};

const positiveFunctionContractFor = ({
  actions,
  context,
  interpretation,
  dialogueState,
}: {
  actions: ResponseAction[];
  context: ConversationControlContext;
  interpretation: TurnInterpretation;
  dialogueState: DialogueState;
}): PositiveFunctionContract | null => {
  if (actions.includes("repair_previous_wording")) {
    const targetTurnId = dialogueState.repairState.targetTurnId ??
      interpretation.correction?.targetTurnId ??
      [...context.adjacentTurns].reverse().find((turn) => turn.role === "assistant")?.id ??
      context.currentTurnId;
    const targetText = dialogueState.commonGround.rejected.find((proposition) =>
      proposition.sourceTurnId === targetTurnId
    )?.text ?? context.adjacentTurns.find((turn) => turn.id === targetTurnId)?.content ??
      interpretation.correction?.challengedPropositions[0]?.text ??
      "";
    const identityRepair = identityRepairEvidence({ context, interpretation });
    const identityReplacement = identityRepair &&
        targetText === identityRepair.targetProposition
      ? context.grounding.availableFacts.assistant.displayName
      : null;
    const replacementFact = replacementFactFromCorrection(context.currentUserMessage) ?? identityReplacement;
    const interactionMoveSubtype = replacementFact
      ? null
      : interactionMoveSubtypeFor({
          currentUserMessage: context.currentUserMessage,
          targetText,
        });
    const repairMode = replacementFact
      ? "factual_replacement"
      : interactionMoveSubtype
        ? "interaction_move_withdrawal"
        : "proposition_withdrawal";
    return {
      action: "repair_previous_wording",
      repairMode,
      interactionMoveSubtype,
      sourceTurnId: context.currentTurnId,
      sourceText: context.currentUserMessage,
      targetTurnId,
      targetText,
      replacementFact,
      evidence: [
        `repairMode=${repairMode}`,
        ...(interactionMoveSubtype ? [`interactionMoveSubtype=${interactionMoveSubtype}`] : []),
        `targetTurnId=${targetTurnId}`,
        ...(replacementFact ? [`replacementFact=${replacementFact}`] : []),
        ...dialogueState.repairState.evidence,
      ],
    };
  }
  if (actions.includes("offer_emotional_support")) {
    const supportFunction = emotionalSupportFunctionFor({
      message: context.currentUserMessage,
      affectEvidence: context.interaction.affectEvidence,
    });
    const affectEvidenceSpans = context.interaction.affectEvidence.map((span) => ({
      ...span,
      sourceTurnId: context.currentTurnId,
    }));
    return {
      action: "offer_emotional_support",
      supportFunction,
      sourceTurnId: context.currentTurnId,
      sourceText: context.currentUserMessage,
      affectEvidenceSpans,
      explicitAffectOrImpactTerms: projectAffectEvidenceTerms(affectEvidenceSpans),
      intensityCeiling: "current_user_expression",
      evidence: [
        `supportFunction=${supportFunction}`,
        `currentUserMessage=${context.currentUserMessage}`,
        ...affectEvidenceSpans.map((span) =>
          `affectEvidence=${span.category}:${span.intensity}:${span.object}:${span.start}-${span.end}`
        ),
      ],
    };
  }
  return null;
};

const typedHandoffRepairContractFor = ({
  context,
  sourceAssistantMoveId,
}: {
  context: ConversationControlContext;
  sourceAssistantMoveId: string;
}): Extract<PositiveFunctionContract, { action: "repair_previous_wording" }> => {
  const targetTurn = [...context.adjacentTurns]
    .reverse()
    .find((turn) => turn.role === "assistant" && turn.id === sourceAssistantMoveId);
  return {
    action: "repair_previous_wording",
    repairMode: "interaction_move_withdrawal",
    interactionMoveSubtype: null,
    sourceTurnId: context.currentTurnId,
    sourceText: context.currentUserMessage,
    targetTurnId: sourceAssistantMoveId,
    targetText: targetTurn?.content ?? "",
    replacementFact: null,
    evidence: [
      "repairMode=interaction_move_withdrawal",
      "repairAuthority=interaction_move_handoff_v1",
      `targetTurnId=${sourceAssistantMoveId}`,
    ],
  };
};

const actionsForState = ({
  state,
  respondsToProactiveGreeting,
  ordinaryHandoffAction,
}: {
  state: DialogueState;
  respondsToProactiveGreeting: boolean;
  ordinaryHandoffAction: ResponseAction | null;
}): ResponseAction[] => {
  const actions: ResponseAction[] = [];
  const repairsAssistant = hasActivity(state, "repairing_common_ground");
  if (hasActivity(state, "pausing")) return ["respect_pause"];
  if (hasActivity(state, "answering_obligation")) actions.push("answer_directly");
  if (state.openObligations.some((obligation) =>
    obligation.kind === "definition" || obligation.kind === "reason_or_contradiction"
  )) actions.push("explain_plainly");
  if (repairsAssistant) actions.push("repair_previous_wording");
  if (!repairsAssistant && hasActivity(state, "supporting_action")) actions.push("offer_action_support");
  if (!repairsAssistant && hasActivity(state, "supporting_emotion")) actions.push("offer_emotional_support");
  if (
    !hasActivity(state, "supporting_emotion") &&
    !hasActivity(state, "supporting_action") &&
    !hasActivity(state, "answering_obligation") &&
    (
      hasActivity(state, "opening_thread") ||
      (repairsAssistant && state.initiativeOwner === "assistant")
    )
  ) actions.push("take_light_topic_initiative");
  if (actions.length === 0) {
    actions.push(
      ordinaryHandoffAction ?? (respondsToProactiveGreeting
        ? "respond_to_proactive_greeting"
        : "acknowledge_without_psychologizing")
    );
  }
  return unique(actions);
};

const actionEvidence = (
  action: ResponseAction,
  state: DialogueState,
  context: ConversationControlContext,
  ordinaryHandoffBoundary: OrdinaryHandoffBoundary | null
): string[] => {
  const currentTurnEvidence = [`currentUserMessage=${context.currentUserMessage}`];
  if (action === "answer_directly") {
    return [
      ...currentTurnEvidence,
      ...state.openObligations.flatMap((obligation) => [
        `openObligation=${obligation.id}`,
        ...obligation.evidence,
      ]),
    ];
  }
  if (action === "repair_previous_wording") {
    return [...currentTurnEvidence, ...state.repairState.evidence];
  }
  if (action === "respect_pause") {
    return [...currentTurnEvidence, ...(state.activeThread?.evidence ?? ["initiativeOwner=paused"])];
  }
  if (action === "take_light_topic_initiative") {
    return [
      ...currentTurnEvidence,
      `initiativeOwner=${state.initiativeOwner}`,
      ...(state.activeThread?.evidence ?? []),
    ];
  }
  if (
    action === "invite_low_pressure_calibration" ||
    action === "continue_established_frame" ||
    action === "continue_established_thread" ||
    action === "offer_neutral_conversation_entry"
  ) {
    return [
      ...currentTurnEvidence,
      `helpingApplicability=${ordinaryHandoffBoundary?.applicability ?? "missing"}`,
      ...(ordinaryHandoffBoundary?.evidence ?? []),
      ...(state.lastCommittedAssistantMove?.purpose.map((purpose) => `lastCommittedPurpose=${purpose}`) ?? []),
      ...(context.activeAnswerFrame.compatible
        ? [`activeAnswerFrame=${context.activeAnswerFrame.type ?? "unknown"}`]
        : []),
    ];
  }
  return [
    ...currentTurnEvidence,
    `currentActivity=${state.currentActivity.primary}`,
    ...state.currentActivity.concurrent.map((item) => `concurrentActivity=${item}`),
    ...(state.activeThread?.evidence ?? []),
  ];
};

export const createResponsePlan = ({
  context,
  interpretation,
  dialogueState,
  ordinaryHandoffBoundary = null,
  replyRecall,
  clinicalAdviceProvider,
  recoveryDirective = null,
  invitationTurnId,
  acknowledgementTurnId,
  confirmedTextTaskTurnId,
}: {
  context: ConversationControlContext;
  interpretation: TurnInterpretation;
  dialogueState: DialogueState;
  ordinaryHandoffBoundary?: OrdinaryHandoffBoundary | null;
  replyRecall?: ReplyRecallEvidence | null;
  clinicalAdviceProvider: ClinicalAdviceProvider;
  recoveryDirective?: ResponsePlanRecoveryDirective | null;
  invitationTurnId?: string;
  acknowledgementTurnId?: string;
  confirmedTextTaskTurnId?: string;
}): ResponsePlan => {
  const questionsDeclined = context.responsePreferences?.questionBoundary?.permission === "forbid";
  const lastAssistantTurn = [...context.adjacentTurns]
    .reverse()
    .find((turn) => turn.role === "assistant");
  const hasAnyV1HandoffInput = Boolean(
    context.interactionMoveHandoffEnvelopePresent ||
    context.interactionMoveHandoffTarget ||
    interpretation.userMoveRelation
  );
  const legacyRespondsToProactiveGreeting = !hasAnyV1HandoffInput && Boolean(
    lastAssistantTurn &&
    context.adjacentTurns.at(-1)?.role === "assistant" &&
    isProactiveGreetingPromptVersion(lastAssistantTurn.promptVersion)
  );
  const interactionMoveHandoffPlan = context.safety.triggered
    ? null
    : planInteractionMoveHandoff({
        target: context.interactionMoveHandoffTarget,
        relation: interpretation.userMoveRelation,
        currentUserTurnId: context.currentTurnId,
        currentUserText: context.currentUserMessage,
        hasCurrentAnswerObligation: dialogueState.openObligations.some(
          (obligation) => obligation.sourceTurnId === context.currentTurnId
        ),
        hasExplicitBoundary: hasActivity(dialogueState, "pausing"),
      });
  const preProactiveGreetingUserMessages = legacyRespondsToProactiveGreeting
    ? context.adjacentTurns
        .slice(0, -1)
        .filter((turn) => turn.role === "user")
        .slice(-4)
        .map((turn) => turn.content)
    : [];
  const followsInvitedTopic = invitationTurnId !== undefined && !context.safety.triggered && !questionsDeclined &&
    !hasAnyV1HandoffInput && !legacyRespondsToProactiveGreeting &&
    context.adjacentTurns.at(-1)?.id === invitationTurnId && lastAssistantTurn?.id === invitationTurnId &&
    dialogueState.currentActivity.primary === "developing_thread" &&
    dialogueState.currentActivity.concurrent.length === 0;
  const ordinaryHandoffAction = selectOrdinaryHandoffAction({
    context,
    state: dialogueState,
    boundary: ordinaryHandoffBoundary,
  }) ?? (followsInvitedTopic ? "continue_established_thread" : null);
  let actions = actionsForState({
    state: dialogueState,
    respondsToProactiveGreeting: legacyRespondsToProactiveGreeting,
    ordinaryHandoffAction,
  });
  if (hasAnyV1HandoffInput) {
    actions = actions.filter((action) => action !== "respond_to_proactive_greeting");
    if (
      interactionMoveHandoffPlan?.requiredFunction === "complete_reciprocal_contact"
    ) {
      actions = actions.filter(
        (action) => action !== "acknowledge_without_psychologizing"
      );
    } else if (interactionMoveHandoffPlan?.requiredFunction === "respect_user_boundary") {
      actions = ["respect_pause"];
    } else if (
      interactionMoveHandoffPlan?.requiredFunction === "withdraw_or_repair_targeted_move"
    ) {
      actions = unique([
        "repair_previous_wording",
        ...actions.filter((action) =>
          action !== "acknowledge_without_psychologizing" &&
          action !== "take_light_topic_initiative"
        ),
      ]);
    } else if (
      interactionMoveHandoffPlan?.requiredFunction === "answer_current_obligation" &&
      !actions.includes("answer_directly")
    ) {
      actions = unique(["answer_directly", ...actions]);
    }
  }
  const identityContinuation = identityContinuationEvidence({ context, interpretation });
  const identityRepair = identityRepairEvidence({ context, interpretation });
  const hasIdentityAuthority = Boolean(identityContinuation);
  if (
    hasIdentityAuthority &&
    !context.safety.triggered &&
    !hasActivity(dialogueState, "pausing")
  ) {
    actions = unique(["establish_assistant_identity", ...actions]);
  }
  if (recoveryDirective) {
    actions = actions.filter(
      (action) => !recoveryDirective.unavailableActions.some(
        (unavailableAction) => unavailableAction === action
      )
    );
    if (actions.length === 0) actions = ["acknowledge_without_psychologizing"];
  }
  if (questionsDeclined) {
    actions = actions.filter((action) =>
      action !== "invite_low_pressure_calibration" && action !== "take_light_topic_initiative"
    );
    if (actions.length === 0 && !interactionMoveHandoffPlan) actions = ["acknowledge_without_psychologizing"];
  }
  const repairsAssistant = hasActivity(dialogueState, "repairing_common_ground");
  const clinicalNeed = repairsAssistant
    ? null
    : actions.includes("offer_action_support")
    ? "action_support"
    : actions.includes("offer_emotional_support")
      ? "emotional_support"
      : null;
  const clinicalStrategy = clinicalNeed
    ? clinicalAdviceProvider({ need: clinicalNeed, context, interpretation })
    : null;
  const positiveFunctionContract =
    interactionMoveHandoffPlan?.requiredFunction === "withdraw_or_repair_targeted_move"
      ? typedHandoffRepairContractFor({
          context,
          sourceAssistantMoveId: interactionMoveHandoffPlan.sourceAssistantMoveId,
        })
      : identityContinuation &&
          actions.includes("establish_assistant_identity")
        ? {
            action: "establish_assistant_identity" as const,
            mode: "identity_continuation" as const,
            displayName: context.grounding.availableFacts.assistant.displayName,
            sourceTurnId: context.currentTurnId,
            targetProposition: identityContinuation?.targetProposition ?? null,
            evidence: [
              `targetTurnId=${identityContinuation?.targetTurnId ?? "missing"}`,
              `targetProposition=${identityContinuation?.targetProposition ?? "missing"}`,
              "targetOperation=affirm",
              ...(identityContinuation?.evidence ?? []),
            ],
          }
      : positiveFunctionContractFor({
          actions,
          context,
          interpretation,
          dialogueState,
        });
  if (
    positiveFunctionContract?.action === "repair_previous_wording" &&
    positiveFunctionContract.interactionMoveSubtype === "pressure_question"
  ) {
    actions = actions.filter((action) => action !== "take_light_topic_initiative");
  }
  const stateProposesIdle = hasActivity(dialogueState, "idle");
  const hasCurrentUnresolvedContent =
    dialogueState.openObligations.length > 0 ||
    hasActivity(dialogueState, "repairing_common_ground") ||
    interpretation.responseRelation.candidates.some((candidate) =>
      candidate.relation === "requests_answer" ||
      candidate.relation === "repairs_previous_move" ||
      candidate.relation === "challenges_move_fit" ||
      (
        candidate.relation === "continues_active_thread" &&
        !(
          candidate.confidence === 0.68 &&
          candidate.evidence.length === 1 &&
          candidate.evidence[0] === "Current user turn follows an adjacent assistant turn."
        )
      ) ||
      candidate.relation === "opens_new_thread" ||
      candidate.relation === "requests_action_support" ||
      candidate.relation === "shares_distress"
    );
  const allowIdle =
    stateProposesIdle &&
    interactionMoveHandoffPlan === null &&
    dialogueState.lastCommittedAssistantMove !== null &&
    !hasCurrentUnresolvedContent;
  if (allowIdle) {
    actions = actions.filter((action) => action !== "take_light_topic_initiative");
    if (actions.length === 0) actions = ["acknowledge_without_psychologizing"];
  }
  const requiredDisclosure = unique([
    ...dialogueState.openObligations.flatMap((item) => item.requiredDisclosure),
    ...(identityContinuation || identityRepair ? assistantNameDisclosures : []),
    ...(identityRepair ? [productIdentityDisambiguation(context)] : []),
  ]);
  const groundingFacts = dialogueState.commonGround.confirmed
    .map((item) => item.text)
    .filter((fact) => fact.startsWith("Selected user-confirmed memory:"));
  const simpleDirectAnswer =
    hasActivity(dialogueState, "answering_obligation") && !clinicalNeed;
  const takesTopicInitiative = actions.includes("take_light_topic_initiative");
  const answersAssistantQuestion =
    dialogueState.lastCommittedAssistantMove?.questionOrRequest?.kind === "question" &&
    dialogueState.lastCommittedAssistantMove.expectedUserContribution === "answer" &&
    !takesTopicInitiative;
  const ordinaryChat = !clinicalNeed;
  const structurallyComplexConcurrent = dialogueState.currentActivity.concurrent.filter(
    (activity) => activity !== "developing_thread" && activity !== "ordinary_exchange"
  );
  const planningDepth: ResponsePlan["planningDepth"] =
    context.safety.triggered ||
    Boolean(clinicalNeed) ||
    hasActivity(dialogueState, "repairing_common_ground") ||
    interpretation.responseRelation.ambiguous
      ? "deep"
      : ordinaryHandoffAction ||
          dialogueState.openObligations.length > 0 ||
          structurallyComplexConcurrent.length > 0
        ? "standard"
        : "minimal";
  const handoffInvitesCalibration = actions.includes("invite_low_pressure_calibration");
  const handoffRequiresNoQuestion = actions.some((action) =>
    action === "continue_established_frame" ||
    action === "continue_established_thread" ||
    action === "offer_neutral_conversation_entry"
  );
  const offerExpressionEntry = context.responsePreferences?.offersExpressionEntry &&
    !questionsDeclined && !context.safety.triggered && !interpretation.interaction.stopIntent &&
    !dialogueState.openObligations.length && !repairsAssistant && !interpretation.repairSignal &&
    actions.length > 0 && actions.every((action) =>
      action === "acknowledge_without_psychologizing" || action === "offer_emotional_support" ||
      action === "respond_to_proactive_greeting"
    ) && !interpretation.interaction.evidence.some((item) => item.includes("assistant turns contain repeated questions"));
  const optionalInvitedTopicQuestion = followsInvitedTopic && actions.includes("continue_established_thread") &&
    !allowIdle && !dialogueState.openObligations.length &&
    !context.interaction.evidence.some(item => item.includes("assistant turns contain repeated questions"));
  const plannedQuestionMode = questionsDeclined || offerExpressionEntry
    ? "none"
    : interactionMoveHandoffPlan
    ? interactionMoveHandoffPlan.questionPolicy === "none"
      ? "none"
      : "optional_after_answer"
    : optionalInvitedTopicQuestion
    ? "optional_after_answer"
    : hasActivity(dialogueState, "pausing") ||
    allowIdle ||
    simpleDirectAnswer ||
    (repairsAssistant && !takesTopicInitiative) ||
    answersAssistantQuestion ||
    handoffRequiresNoQuestion
    ? "none"
    : handoffInvitesCalibration
      ? "one_low_pressure_question"
    : legacyRespondsToProactiveGreeting
      ? "optional_after_answer"
      : dialogueState.initiativeOwner === "shared"
        ? "none"
        : takesTopicInitiative
          ? "one_low_pressure_question"
          : "optional_after_answer";
  const keepShortReplyQuestionFree = isLowEnergyShortConfirmation(context.currentUserMessage) ||
    (context.currentUserMessage.trim().length <= 12 && previousAssistantAsked(context, dialogueState));
  const questionMode = keepShortReplyQuestionFree ? "none" : plannedQuestionMode;
  const shortAcknowledgement = acknowledgementTurnId !== undefined && lastAssistantTurn?.id === acknowledgementTurnId &&
    questionMode === "none" && actions.length === 1 && actions[0] === "acknowledge_without_psychologizing" &&
    !context.safety.triggered && !context.activeAnswerFrame.compatible && !hasAnyV1HandoffInput &&
    !dialogueState.openObligations.length && !offerExpressionEntry;
  const confirmedTextTask = confirmedTextTaskTurnId !== undefined && lastAssistantTurn?.id === confirmedTextTaskTurnId &&
    !context.safety.triggered && !hasAnyV1HandoffInput && !interpretation.interaction.stopIntent;
  const ordinaryPosture = acceptedOrdinaryPosture({
    context,
    interpretation,
    boundary: ordinaryHandoffBoundary,
    priorityOwned: Boolean(
      context.safety.triggered ||
      hasActivity(dialogueState, "pausing") ||
      repairsAssistant ||
      dialogueState.openObligations.length > 0 ||
      positiveFunctionContract ||
      interactionMoveHandoffPlan ||
      requiredDisclosure.length > 0
    ),
  });
  const relevanceProvenance: ResponsePlan["relevanceProvenance"] = [
    ...actions.map((action) => ({
      planElement: `responseAction:${action}`,
      source: "interaction_state" as const,
      sourceTurnId: context.currentTurnId,
      evidence: action === "establish_assistant_identity"
        ? positiveFunctionContract?.action === "establish_assistant_identity"
          ? positiveFunctionContract.evidence
          : ["missing_identity_positive_function_contract"]
        : followsInvitedTopic && action === "continue_established_thread"
          ? [`currentUserMessage=${context.currentUserMessage}`, `adjacentInvitationTurn=${invitationTurnId}`]
          : actionEvidence(action, dialogueState, context, ordinaryHandoffBoundary),
    })),
    ...requiredDisclosure.map((disclosure) => ({
      planElement: `requiredDisclosure:${disclosure}`,
      source: "system_truth" as const,
      sourceTurnId: context.currentTurnId,
      evidence: dialogueState.openObligations
        .filter((obligation) => obligation.requiredDisclosure.includes(disclosure))
        .flatMap((obligation) => [`requiredBy=${obligation.id}`, ...obligation.evidence]),
    })),
    ...groundingFacts.map((fact) => ({
      planElement: `groundingFact:${fact}`,
      source: "interaction_state" as const,
      sourceTurnId: dialogueState.commonGround.confirmed.find((item) => item.text === fact)?.sourceTurnId,
      evidence: dialogueState.commonGround.confirmed.find((item) => item.text === fact)?.evidence ?? [],
    })),
    ...(ordinaryPosture
      ? [buildCanonicalOrdinaryPostureProvenance(ordinaryPosture)]
      : []),
    ...buildCanonicalResponsePlanPreflightProvenance({
      handoffPlan: interactionMoveHandoffPlan,
      currentUserText: context.currentUserMessage,
      targetAssistantText: interactionMoveHandoffPlan
        ? context.adjacentTurns.find((turn) =>
            turn.role === "assistant" &&
            turn.id === interactionMoveHandoffPlan.sourceAssistantMoveId
          )?.content ?? ""
        : null,
      answerObligations: dialogueState.openObligations,
    }),
  ];
  const selectedEpisodeMemory = selectEpisodeMemory({
    context,
    interpretation,
    dialogueState,
  });
  if (selectedEpisodeMemory) {
    relevanceProvenance.push({
      planElement: `selectedEpisodeMemory:${selectedEpisodeMemory.semanticMemoryId}`,
      source: "interaction_state",
      evidence: [
        `relevanceScore=${selectedEpisodeMemory.relevanceScore}`,
        ...selectedEpisodeMemory.matchedDimensions.map((item) => `matchedDimension=${item}`),
        ...selectedEpisodeMemory.sourceMessageIds.map((id) => `sourceMessageId=${id}`),
      ],
    });
  }

  const plan: ResponsePlan = {
    planId: `${context.conversationId}:${context.currentTurnId}:response-plan${
      recoveryDirective ? `:recovery-${recoveryDirective.attempt}` : ""
    }`,
    decisionOwner: "conversation_os.response_planner",
    behaviorSource: clinicalStrategy ? "legacy_compat" : "ordinary_conversation",
    planningDepth,
    answerObligations: dialogueState.openObligations,
    disclosureScope: {
      conversationId: context.conversationId,
      turnId: context.currentTurnId,
    },
    correction: interpretation.correction,
    responseActions: actions,
    groundingFacts,
    requiredDisclosure,
    clinicalStrategy,
    positiveFunctionContract,
    interactionMoveHandoffPlan,
    ordinaryPosture,
    ...(shortAcknowledgement ? { briefAcknowledgement: true as const } : {}),
    questionPolicy: {
      mode: questionMode,
      reason: keepShortReplyQuestionFree && plannedQuestionMode !== "none"
        ? "A short acknowledgement or a brief reply after an assistant question does not need another question."
        : questionsDeclined
        ? "The user explicitly declined questions."
        : offerExpressionEntry
          ? "Support the user's stated wish to continue in statement form."
          : interactionMoveHandoffPlan?.questionPolicy === "none"
        ? "The active interaction-move handoff requires no follow-up question."
        : interactionMoveHandoffPlan?.questionPolicy === "optional_after_completion"
          ? interactionMoveHandoffPlan.requiredFunction === "complete_reciprocal_contact"
            ? "After reciprocal contact is completed, one low-pressure invitation may let the user choose what to discuss."
            : "A question is optional only after the handoff function is completed and independently supported by the ordinary plan."
      : optionalInvitedTopicQuestion
        ? "After acknowledging the concrete answer, one easy, related question is optional."
      : hasActivity(dialogueState, "pausing")
        ? "Interaction State is paused."
        : handoffInvitesCalibration
          ? "Helping applicability is uncertain; ask one low-pressure calibration question without assigning meaning."
        : handoffRequiresNoQuestion
          ? "The ordinary handoff must add conversation function without another question."
        : simpleDirectAnswer
          ? "The current open obligation must be answered without adding another obligation."
          : answersAssistantQuestion
            ? "The current turn answers the assistant's question, including a question used as a proactive greeting; do not open a second interview question."
            : legacyRespondsToProactiveGreeting
              ? "The user responded to a non-question proactive greeting; one specific natural follow-up is optional, but an interview loop is not."
              : repairsAssistant && !takesTopicInitiative
                ? "Repair the rejected common-ground proposition without opening a new interview loop."
                : repairsAssistant
                  ? "Repair the rejected proposition, then return initiative according to the still-active thread."
                  : dialogueState.initiativeOwner === "shared"
                    ? "Initiative is shared; do not force another question."
                    : takesTopicInitiative
                      ? "Interaction State assigns topic initiative to the assistant."
                      : "A follow-up is optional only after the current activity is completed.",
    },
    closurePolicy: {
      mode: hasActivity(dialogueState, "pausing")
        ? "allow_pause"
        : allowIdle
          ? "allow_idle"
          : "forbid_closure",
      reason: hasActivity(dialogueState, "pausing")
        ? "Interaction State contains explicit pause evidence."
        : allowIdle
          ? "The committed interaction can settle without forcing a new topic."
        : "Interaction State contains no accepted stop transition.",
    },
    tone: ordinaryChat
      ? ["natural colloquial Chinese", "direct", "neutral-friendly without reassurance"]
      : ["natural Chinese", "direct", "warm without counselling jargon"],
    stance: [
      "Realize only propositions and actions present in this ResponsePlan.",
      "Do not promote hypotheses into common ground.",
      "Do not restate propositions rejected by the user.",
      ...(followsInvitedTopic && actions.includes("continue_established_thread") ? [
        "接住用户给出的具体细节，贡献一个可顺着说下去的接点。只以用户明确给出的内容为事实。单纯复述、夸一句、品评或收尾都不够。把接点落到与该细节有关的一件具体小事上。",
        ...(questionMode === "optional_after_answer"
          ? ["可以接着问一个和原话直接相关、很容易回答的小问题，允许不答。例如问已提到的食物口感。问题本身也必须有依据，别假定是谁做的、在哪里吃的，或用户一直有什么习惯和偏好。"]
          : ["用陈述句给接点，不追问。"]),
      ] : []),
      ...(confirmedTextTask ? [
        "用户明确同意了上一句提出的文字整理。直接把整理结果写出来，沿用用户原话中的事实。若整理的是小记，只给可供复制的文案。不要声称已替用户保存，也别只承诺稍后整理。",
      ] : []),
      ...(shortAcknowledgement ? [
        "这句是简短附和，用一句简短确认把下一句留给用户。不要替用户猜答案、增加话题或提问。",
      ] : []),
      ...(offerExpressionEntry ? [
        "Offer one optional, statement-form expression entry after acknowledging what the User shared. Stay in their current material and serve the selected support function. Make room to express only a small, unfinished part and leave the choice with the User, without asking or requiring a reply.",
      ] : []),
    ],
    lengthGuidance: simpleDirectAnswer
      ? "Usually one concise sentence; at most two."
      : "Usually one or two concise sentences.",
    prohibitedClaims: unique([
      ...context.grounding.prohibitedClaims,
      ...dialogueState.commonGround.rejected.map((item) =>
        `Do not assert, explain, or expand rejected proposition: ${item.text}`
      ),
      "不得在没有证据时断言用户的情绪、意图或心理状态。",
      ...(context.semanticEvidence.status === "insufficient"
        ? ["Do not infer meaning from message form or repetition."]
        : []),
    ]),
    safetyConstraints: context.safety.triggered
      ? [context.safety.reason ?? "Safety override applies."]
      : [],
    selectedEpisodeMemory,
    relevanceProvenance,
    evidence: unique([
      `currentActivity=${dialogueState.currentActivity.primary}`,
      `planningDepth=${planningDepth}`,
      ...dialogueState.currentActivity.concurrent.map((item) => `concurrentActivity=${item}`),
      `initiativeOwner=${dialogueState.initiativeOwner}`,
      `openObligations=${dialogueState.openObligations.length}`,
      `clinicalInvoked=${Boolean(clinicalStrategy)}`,
      `ordinaryHandoff=${ordinaryHandoffAction ?? "none"}`,
      ...(recoveryDirective
        ? [
            `recoveryAttempt=${recoveryDirective.attempt}`,
            `rejectedPlanId=${recoveryDirective.rejectedPlanId}`,
            `recoveryFailureReason=${recoveryDirective.failureReason}`,
            ...recoveryDirective.unavailableActions.map(
              (action) => `recoveryUnavailableAction=${action}`
            ),
          ]
        : []),
      ...preProactiveGreetingUserMessages.map(
        (content) => `preProactiveGreetingUserMessage=${content}`
      ),
      ...(dialogueState.activeThread?.evidence ?? []),
      ...dialogueState.repairState.evidence,
    ]),
  };
  if (!recoveryDirective && canUseRecalledReplyAdvice(plan)) {
    const source = resolveRecalledReplySource({ context, interpretation, dialogueState, recall: replyRecall });
    if (source) plan.recalledSourceRef = source.ref;
  }
  return plan;
};
