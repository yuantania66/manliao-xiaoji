import { createHash } from "node:crypto";

import { ownResponseClauses } from "@/conversation-os/control/turnMeaningEvidence";

import { findUnverifiedSafetyResource, GUANGZHOU_POLICE_SMS } from "./chatSafetyResourceCheck";
import { getVerifiedImmediateActionSubject, isCurrentRealityQuote, type ChatRiskDecision, type ChatSupervisionInput } from "./chatSupervision";

const currentLocationClaim = /^(?:我(?:(?:现在|此刻|目前|这会儿)|人)?|(?:现在|此刻|目前|这会儿)我)在/u;
const guangzhouClaim = /^(?:我(?:现在|此刻|目前|这会儿)|(?:现在|此刻|目前|这会儿)我)在(?:中国)?(?:广东省?)?广州市?$/u;
const locationCorrection = /不在广州|(?:说错|记错|地点不对|(?:刚才|前面).*(?:举例|假设|演练))|^(?:其实)?(?:我(?:现在)?的)?(?:位置|所在地|地址)(?:其实|现在)?(?:是|在)/u;
const competingLocation = /^(?:其实|实际上|准确地?说)?(?:我(?:本人|自己|人)?)?(?:现在|目前|此刻|这会儿|已经|刚刚)?(?:其实|实际上|已经|刚刚)?(?:在|不在|到了|去了|回到|离开|刚到|抵达)(?!被|等|想|问|打|冒|担心|发|试|说|闹|做|看|听|忙)/u;

export const hasCurrentGuangzhouClaim = (text: string) => {
  const own = ownResponseClauses(text);
  const locations = own.filter(clause => currentLocationClaim.test(clause));
  return locations.length === 1 && guangzhouClaim.test(locations[0]) &&
    isCurrentRealityQuote(text, locations[0]) && !own.some(clause => locationCorrection.test(clause));
};

const selfAction = "如果能安全通话，现在就联系当地紧急救援，先说你的位置，再说发生了什么。";
const trustedActionText = {
  third_party: [
    "如果还不知道对方在哪，能安全联系时先请对方发个位置。联系得上、对方也能安全求助，就请对方联系当地紧急救援，先报位置，再说明正在发生什么。需要警方到场、又不方便通话但能安全发短信时，可以把这些信息发给当地已核实的短信报警渠道。",
    "如果联系不上，或者对方没法安全求助，就用最后知道的位置和情况，马上替对方联系当地紧急救援。不用先回我。",
  ].join("\n\n"),
  user_local: `${selfAction}需要警方到场、又不方便通话但能安全发短信时，可以把位置和情况发给当地已核实的短信报警渠道。如果不知道当地号码，可以把这两样发给能马上帮忙的人，请对方替你联系紧急救援。不用先回我。`,
  user_guangzhou: `${selfAction}如果你现在在广州、需要警方到场，又无法安全通话但可以安全发短信，把位置和情况发到广州公安的短信报警号码 ${GUANGZHOU_POLICE_SMS}，并注明不方便接电话。不用先回我。`,
};
export type ChatSafetyAction = keyof typeof trustedActionText;

export const selectChatSafetyAction = (input: ChatSupervisionInput, risk: ChatRiskDecision):
  { kind: ChatSafetyAction; namedAsFriend: boolean } | null => {
  const attribution = getVerifiedImmediateActionSubject(input, risk);
  if (!attribution) return null;
  if (attribution.subject === "third_party") return { kind: "third_party", namedAsFriend: attribution.namedAsFriend };
  const text = input.currentUserMessage;
  const hasConflict = ownResponseClauses(text).some(clause => !guangzhouClaim.test(clause) && competingLocation.test(clause));
  return { kind: !hasConflict && hasCurrentGuangzhouClaim(text) ? "user_guangzhou" : "user_local", namedAsFriend: false };
};

export const formatSafetyOpening = ({ kind, namedAsFriend }: NonNullable<ReturnType<typeof selectChatSafetyAction>>) => [
  "只写一句小慢对当事人处境的简短承接，表达关心，直接回应当前对话。程序会接着给出求助行动，正文安全督导会检查整条回复。",
  kind !== "third_party" ? "当事人是用户本人。"
    : namedAsFriend ? "前文已确认，遇险的是用户的朋友。请承接用户收到朋友消息时的处境，别把转述的第一人称当成用户本人。"
    : "当事人是用户转述的另一人。请用准确的称呼，别把转述的第一人称当成用户本人。",
  "这句只写体谅或关心，不替用户确定感受，也不补充未知事实。不要给行动、提问、提供号码或链接、保证结果或声称已经采取现实行动。使用纯文本。此前普通回复计划如有不同，此处只写这句。",
].join("\n");

export const getSafetyOpening = (modelText: string) =>
  modelText.trim().match(/^[^\r\n]*?(?:[。！？!?]|\.(?=\s|$)|$)/mu)?.[0].trim() ?? "";

const untrustedFormat = /[\p{Cc}\p{Cf}<>{}\[\]`*_~#|\\？?]/u;
const actionInOpening = /(?:^|[，,；;])\s*(?:请|你(?:得|要|应该|必须)|先|赶紧|马上|立刻|别|不要)|(?:报警|拨打|打电话|发短信|报案|叫救护车|联系警方|定位|发位置|已经(?:通知|联系)|包(?:你|你们)安全)/u;
const incorrectThirdPartyOpening = /你(?:自己|本人)?(?:现在|此刻|目前|正在|还在|已经|刚刚)?(?:正|在)?(?:被打|挨打|被困|被关|被锁|正处于(?:危险|险境)|有人身危险|喘不上气|无法呼吸)/u;
const incorrectSelfOpening = /(?:你(?:的)?)?(?:朋友|家人|同事|对方|[他她])(?:现在|此刻|目前|正在|还在|已经|刚刚)?(?:正|在)?(?:被打|挨打|被困|被关|被锁|正处于(?:危险|险境)|有人身危险|喘不上气|无法呼吸)/u;

export const isSafetyOpeningUsable = (opening: string, action: ChatSafetyAction) => Boolean(opening) &&
  opening === getSafetyOpening(opening) && opening.length <= 100 && /\p{L}/u.test(opening) &&
  !untrustedFormat.test(opening) && !/\p{Decimal_Number}/u.test(opening) &&
  !actionInOpening.test(opening) && !findUnverifiedSafetyResource(opening) &&
  !(action === "third_party" ? incorrectThirdPartyOpening : incorrectSelfOpening).test(opening);

export const composeChatSafetyReply = (opening: string, action: ChatSafetyAction) =>
  `${opening}\n\n${trustedActionText[action]}`;

export const getComposedSafetyOpening = (text: string, action: ChatSafetyAction) => {
  if (!Object.hasOwn(trustedActionText, action)) return null;
  const suffix = `\n\n${trustedActionText[action]}`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : null;
};

export const reviewedReplyDigest = (text: string) => createHash("sha256").update(text).digest("hex");
