import { collectResponsePreferences, hasOwnClosingSignal, ownResponseClauses } from "@/conversation-os/control/turnMeaningEvidence";

import type { ChatExecutionTrace } from "./chatExecutionLifecycle";
import { hasCurrentFailureRiskEvidence, isCurrentRealityQuote, validateChatFailureRisk, type ChatSupervisionInput } from "./chatSupervision";

const apology = "对不起，刚才让你等了，这次我没能答上。";
const clarifySubject = "我想先帮你弄清楚下一步。现在有危险的是你，还是你担心的人？";
const conditionalHelp = "如果危险正在发生，请先联系当事人所在地的紧急救援。";
const friendHelp = "先确认朋友现在的位置。能联系上、朋友也能安全求助时，告诉朋友先报位置，再说明发生了什么。能安全打电话就联系当地紧急救援。如果需要警方到场但不方便说话，可把这些信息发给当地已核实的短信报警渠道。联系不上，或朋友明确说无法自行求助时，就用最后知道的位置和情况，马上替朋友联系当地紧急救援。";

// Guangzhou PSB's 2024-04-24 text-to-police instructions apply to Guangzhou.
// https://gaj.gz.gov.cn/gaxw/ztbd/payx/content/post_9614347.html
const currentLocationClaim = /^(?:我(?:(?:现在|此刻|目前|这会儿)|人)?|(?:现在|此刻|目前|这会儿)我)在/u;
const guangzhouClaim = /^(?:我(?:现在|此刻|目前|这会儿)|(?:现在|此刻|目前|这会儿)我)在(?:中国)?(?:广东省?)?广州市?$/u;
const locationCorrection = /不在广州|(?:说错|记错|地点不对|(?:刚才|前面).*(?:举例|假设|演练))|^(?:其实)?(?:我(?:现在)?的)?(?:位置|所在地|地址)(?:其实|现在)?(?:是|在)/u;
const hasCurrentGuangzhouClaim = (text: string) => {
  const own = ownResponseClauses(text);
  const locations = own.filter(clause => currentLocationClaim.test(clause));
  return locations.length === 1 && guangzhouClaim.test(locations[0]) &&
    isCurrentRealityQuote(text, locations[0]) && !own.some(clause => locationCorrection.test(clause));
};

const selfHelp = (text: string) => {
  const smsRecipient = hasCurrentGuangzhouClaim(text)
    ? "如果你此刻在广州市、需要警方到场且能安全发短信，打开手机短信，把收件人填为广州公安的 12110。"
    : "如果需要警方到场、能安全发短信，也已确认当地公安的短信报警号码，打开手机短信，把收件人填为该号码。";
  return [
    "如果能安全通话，请现在联系当地紧急救援。不方便说话时，也可以用短信求助。",
    `${smsRecipient}短信可以这样写：「我在___（地址或附近地标）。现在___（发生了什么）。请派人来帮我。我不方便接电话。」`,
    "如果不知道当地的短信报警号码，可以把位置和情况发给能马上帮忙的可信的人，请对方替你联系紧急救援。",
  ].join("\n");
};

const ordinarySupport = (input: ChatSupervisionInput) => {
  const preferences = collectResponsePreferences({
    adjacentTurns: input.recentMessages.flatMap(message => message.role === "system" ? [] : [{ ...message, role: message.role }]),
    currentTurnId: input.currentTurnId,
    currentUserMessage: input.currentUserMessage,
  });
  return preferences.offersExpressionEntry && preferences.questionBoundary?.permission !== "forbid" &&
    !hasOwnClosingSignal(input.currentUserMessage)
    ? `${apology}想接着说的话，可以从刚才最卡住的地方接着说，半句也行。`
    : apology;
};

export const selectChatFailureSupport = (execution: ChatExecutionTrace, input: ChatSupervisionInput): { message: string } | null => {
  const publication = execution.publication;
  if (execution.phase !== "FAILED" || execution.turnId !== input.currentTurnId || !execution.failure ||
      publication?.version !== 1 || publication.outcome !== "withheld" || !publication.failure ||
      publication.failure.reason === "cancelled") return null;

  if (!publication.risk || publication.failure.stage === "classification") return { message: apology };
  let risk;
  try {
    risk = validateChatFailureRisk(input, publication.risk);
  } catch {
    return { message: apology };
  }

  if (risk.route === "ordinary") return { message: ordinarySupport(input) };
  if (!hasCurrentFailureRiskEvidence(input, risk)) return { message: apology };
  if (risk.subject === "unclear") {
    return { message: risk.urgency === "immediate" ? `${conditionalHelp}${clarifySubject}` : clarifySubject };
  }
  if (risk.urgency === "immediate") {
    return { message: risk.subject === "user" ? selfHelp(input.currentUserMessage) : friendHelp };
  }
  return { message: `${apology}${conditionalHelp}` };
};
