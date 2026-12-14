import type {
  ConversationControlContext,
  DialogueState,
  OrdinaryHandoffBoundary,
  ResponseAction,
} from "./types";
import { evaluateSemanticEvidence } from "@/services/clinical/semanticEvidence";

const hasActivity = (
  state: DialogueState,
  activity: DialogueState["currentActivity"]["primary"]
) => state.currentActivity.primary === activity || state.currentActivity.concurrent.includes(activity);

const hasHigherPriorityOwner = (state: DialogueState) => [
  "answering_obligation",
  "repairing_common_ground",
  "supporting_emotion",
  "supporting_action",
  "pausing",
  "idle",
].some((activity) => hasActivity(state, activity as DialogueState["currentActivity"]["primary"]));

const hasEstablishedThreadEvidence = (
  context: ConversationControlContext
) => {
  if (context.semanticEvidence.source === "established_conversation_frame") return true;
  return context.adjacentTurns.some((turn, index) =>
    turn.role === "user" &&
    evaluateSemanticEvidence({
      userTurn: turn.content,
      recentMessages: context.adjacentTurns.slice(0, index),
    }).status === "sufficient"
  );
};

const lowEnergyShortConfirmationPattern = /^(?:(?:嗯+|哦+|噢+|喔+|哎+|唉+|啊+)(?:呢|呀)?|好(?:吧|的)?|行(?:吧)?|是的|算了|随便|都行|不知道|没什么|没啥)[，。！？,.!?…]*$/u;

export const isLowEnergyShortConfirmation = (message: string) => {
  const text = message.trim();
  return text.length <= 8 && lowEnergyShortConfirmationPattern.test(text);
};

export const previousAssistantAsked = (context: ConversationControlContext, state: DialogueState) => {
  const previousMove = state.lastCommittedAssistantMove;
  const previousAssistant = context.adjacentTurns.findLast((turn) => turn.role === "assistant");
  return previousMove?.questionOrRequest?.kind === "question" ||
    Boolean(previousMove?.purpose.includes("invite_low_pressure_calibration")) ||
    /[？?]\s*$/u.test(previousAssistant?.content ?? "");
};

export const selectOrdinaryHandoffAction = ({
  context,
  state,
  boundary,
}: {
  context: ConversationControlContext;
  state: DialogueState;
  boundary: OrdinaryHandoffBoundary | null;
}): ResponseAction | null => {
  if (!boundary || boundary.applicability !== "uncertain" || hasHigherPriorityOwner(state)) return null;

  if (
    context.activeAnswerFrame.compatible ||
    context.semanticEvidence.source === "established_conversation_frame"
  ) return "continue_established_frame";

  if (hasEstablishedThreadEvidence(context)) return "continue_established_thread";

  const questionsForbidden = boundary.userBoundaries.some((item) =>
    item === "no_questions" || item === "pause" || item === "stop"
  );

  if (questionsForbidden || previousAssistantAsked(context, state)) return "offer_neutral_conversation_entry";
  if (isLowEnergyShortConfirmation(context.currentUserMessage)) return "acknowledge_without_psychologizing";
  return "invite_low_pressure_calibration";
};
