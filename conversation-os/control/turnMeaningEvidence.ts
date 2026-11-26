import { isProactiveGreetingPromptVersion } from "@/lib/proactive-greeting";

import { parseCommittedAssistantMoveEnvelope } from "../interactionMoveEnvelope";
import type { ConversationControlContext } from "./types";

const QUESTION_ALLOW = /^(?:(?:(?:现在|接下来|那)\s*)?(?:你|您)?(?:现在)?(?:可以|能|尽管|随便|继续)(?:再|继续)?(?:问|提问|追问)(?:我)?(?:问题)?(?:了|吧|啊|呀)?|(?:你|您)(?:来)?问(?:我)?吧)$/u;
const QUESTION_FORBID = /^(?:(?:请)?(?:现在|暂时|目前|这会儿)?(?:你|您)?(?:现在|暂时|目前|这会儿)?(?:先)?(?:不要|别|不用|不必)(?:再|继续)?(?:向我)?(?:问|提问|追问)(?:我)?(?:(?:任何|什么)?问题)?(?:了|吧|啊|呀)?|我(?:不想|不愿意)(?:再)?(?:被(?:你|您)?(?:问|提问|追问)|回答(?:你|您)?(?:的问题|问题))(?:了|吧|啊|呀)?|我(?:不想|不愿意|不希望)(?:你|您)(?:再|继续)?(?:问|提问|追问)(?:我)?(?:(?:任何|什么)?问题)?(?:了|吧|啊|呀)?)$/u;

const CLOSING_PATTERN =
  /今天先聊到这里|先聊到这里|先不说了|不想说了|不说了|不聊了|我先不聊了|让我(?:安静|静静)(?:一会儿|一下|会)?|暂停|先这样|就这样吧|稍后再聊|回头再说|下次再说|今天就到这|先到这|到这里吧|结束吧/;

const EXPRESSION_DIFFICULTY = /不知道(说什么|想说什么|怎么说|怎么讲|从哪说|从哪里说|从哪开始|从哪里开始|该不该说|要不要说)|不知(从哪说|从哪里说|从哪开始|从哪里开始)|说不出来|讲不出来|开不了口|不知道怎么开口|想说但说不出来|想说又不想说|卡住了|(?:我也|我)?说不清.*(?:感受|感觉|心里|难受)|想继续说.*(?:但是|但|又).*(?:不太想|又不想)说|(?:不想|没法|无法).{0,4}(?:组织|整理)(?:语言|话)|(?:脑子|脑袋)一片空白.*(?:什么也)?不想说/u;
const UNCERTAIN_OPENING = /(?:不知道|不知|不确定)(?:该|要)?(?:怎么|如何)开口/gu;
const OWN_EXPRESSION_PREFIX = /^(?:(?:此刻|现在|眼下|最近|今天|这会儿))?(?:我(?:自己|本人)?)?(?:(?:此刻|现在|眼下|最近|今天|这会儿|有点|有些|也|还是|还|真的|真|确实|一直|就是|不太|挺|很))*\s*(?:这(?:些)?话|话|心里的话|感受|情绪|心事)?\s*$/u;
const EXPRESSION_CONTINUATION = /^(?:(?:现在|此刻|这会儿))?(?:我(?:自己|本人)?(?:现在|还是|还|也)?(?:想|愿意)(?:再|继续|接着)(?:说|讲|聊)(?:下去|一点|几句|一会儿)?|(?:请|可以|能不能)?(?:你)?帮我(?:继续(?:说|讲)(?:下去)?|找(?:个|一个)开头))(?:了|吧|吗|啊|呀)?$/u;
const EXPRESSION_DECLINED = /(?:不(?:太)?(?:想|愿意|打算)|没有(?:想|打算))(?:(?:再|继续|接着))?(?:说|讲|聊)(?:下去)?(?:了|吧|啊|呀)?$|不确定(?:还)?要不要(?:继续|接着)?(?:说|讲|聊)|不是真的|只是(?:举例|假设)|(?:就当|算)我没说/u;
const ADVICE_REQUEST = /给我.*建议|给点建议|一些建议|有.*建议|需要.*建议|帮我.*(想|看看|处理|解决|判断|决定|理一下|捋一下)|怎么办|怎么做|该怎么|我该|能不能.*建议|可以.*建议|接下来.*(做|办)|下一步|(?:怎么|如何)开口|该不该/u;
const SUMMARY_REQUEST = /梳理|总结|复盘|整理一下|理一下|捋一下/u;
const DECLINES_ACTION = /^(?:请)?(?:你|您)?(?:不要|别|不用|不必)|^我(?:不想|不需要|不要|不愿意|不希望)/u;

export const isExplicitAdviceRequest = (text: string) =>
  ADVICE_REQUEST.test(text.replace(UNCERTAIN_OPENING, ""));

// Keep exact source clauses and reject directives inside quotes, reports, or conditionals.
export const ownResponseClauses = (text: string): string[] => {
  const masked = text.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|'[^']*(?:'|$)|`[^`]*(?:`|$)/gu, quote => " ".repeat(quote.length));
  const clauses: string[] = [];
  let reportScope: "sentence" | "message" | null = null;
  for (const match of masked.matchAll(/[^，,。！？!?；;：:]+[，,。！？!?；;：:]?/gu)) {
    const raw = match[0].replace(/[，,。！？!?；;：:]$/u, "");
    const content = raw.trim();
    const own = content.replace(/^(?:至于|但是|不过|可是|但|而)(?=我)/u, "");
    if (/^(?:至于我|(?:但是|不过|可是|但|而)我(?:自己|本人))/u.test(content)) reportScope = null;

    const namedReport = /[，,：:]$/u.test(match[0]) &&
      /^(?!我)[\p{L}\p{N}·]{1,12}(?:说|问|写道|告诉我|转述)$/u.test(own);
    const reportedSpeech = /^(?:(?:他|她|它)(?:们)?|对方|有人|别人|(?:我(?:的)?)?(?:朋友|同事|家人|父母|妈妈|爸爸))(?:(?:刚才|刚刚|之前|昨天|今天|也|曾经)|(?:对|跟|向)我){0,2}(?:说|问|写道|告诉|转述)/u.test(own);
    const hypotheticalOrPast = /^(?:如果|假如|假设|要是|比如|例如|(?:我(?:自己|本人)?)?(?:当时|那时|以前|之前|昨天))|^我(?:刚才|刚刚|曾经)(?:说|问|写道|告诉)/u.test(own);
    if (namedReport || reportedSpeech) {
      const next = text.slice(match.index + match[0].length).trimStart();
      const quotedReport = /[，,：:]$/u.test(match[0]) && /^[“「『‘"'`]/u.test(next);
      if (!quotedReport) {
        // An unquoted introduction with a colon can cover multiple sentences.
        if (/[：:]$/u.test(match[0])) reportScope = "message";
        else if (!reportScope) reportScope = "sentence";
      }
    } else if (hypotheticalOrPast) {
      if (!reportScope) reportScope = "sentence";
    } else if (!reportScope && own) {
      const start = match.index + raw.length - raw.trimStart().length + content.length - own.length;
      if (text.slice(start, match.index + raw.length).trimEnd() === own) clauses.push(own);
    }
    if (reportScope === "sentence" && /[。！？!?；;]$/u.test(match[0])) reportScope = null;
  }
  return clauses;
};

export const hasOwnClosingSignal = (text: string) =>
  ownResponseClauses(text).some(clause => CLOSING_PATTERN.test(clause));

// An unanchored match is only a cue to reject a model-inferred pause. It never grants a boundary.
const QUESTION_FORBID_CUE = new RegExp(QUESTION_FORBID.source.slice(1, -1), "u");

export const containsNonCurrentBoundaryCue = (text: string) => {
  const closingCue = CLOSING_PATTERN.test(text);
  if (!closingCue && !QUESTION_FORBID_CUE.test(text)) return false;
  const own = ownResponseClauses(text);
  return !own.some(clause => CLOSING_PATTERN.test(clause)) &&
    (closingCue || !own.some(clause => QUESTION_FORBID.test(clause)));
};

const showsOwnExpressionDifficulty = (clause: string) => {
  const match = EXPRESSION_DIFFICULTY.exec(clause) ?? clause.matchAll(UNCERTAIN_OPENING).next().value;
  return Boolean(match && OWN_EXPRESSION_PREFIX.test(clause.slice(0, match.index)));
};

export const collectResponsePreferences = ({
  adjacentTurns,
  currentTurnId,
  currentUserMessage,
}: Pick<ConversationControlContext, "adjacentTurns" | "currentTurnId" | "currentUserMessage">): NonNullable<ConversationControlContext["responsePreferences"]> => {
  const lastGreeting = adjacentTurns.findLastIndex(turn => {
    if (turn.role !== "assistant") return false;
    const envelope = parseCommittedAssistantMoveEnvelope(turn.interactionMoveEnvelope);
    return isProactiveGreetingPromptVersion(turn.promptVersion) ||
      (envelope.status === "valid" && envelope.envelope.origin.kind === "proactive_greeting");
  });
  const userTurns = adjacentTurns.slice(lastGreeting + 1).filter(turn => turn.role === "user" && turn.status !== "blocked");
  const currentClauses = ownResponseClauses(currentUserMessage);
  const sources = [
    ...userTurns.map(turn => ({ id: turn.id, clauses: ownResponseClauses(turn.content) })),
    { id: currentTurnId, clauses: currentClauses },
  ];

  let questionBoundary: NonNullable<ConversationControlContext["responsePreferences"]>["questionBoundary"] = null;
  for (const source of sources) {
    if (!source.id) continue;
    for (const text of source.clauses) {
      const permission = QUESTION_ALLOW.test(text) ? "allow" : QUESTION_FORBID.test(text) ? "forbid" : null;
      if (permission) questionBoundary = { permission, sourceTurnId: source.id, text };
    }
  }

  const offersExpressionEntry = currentClauses.some(showsOwnExpressionDifficulty) &&
    currentClauses.some(clause => EXPRESSION_CONTINUATION.test(clause)) &&
    !currentClauses.some(clause => EXPRESSION_DECLINED.test(clause) ||
      (!DECLINES_ACTION.test(clause) && (isExplicitAdviceRequest(clause) || SUMMARY_REQUEST.test(clause))));
  return { questionBoundary, offersExpressionEntry };
};
