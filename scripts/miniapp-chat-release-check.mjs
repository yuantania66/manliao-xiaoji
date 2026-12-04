import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
let storedMessages = [];
let greetingCalls = 0;
let greetingImpl = () => Promise.resolve({
  assistantMessage: {
    id: "guest-greeting-1",
    role: "assistant",
    content: "今天想随便聊聊，还是从此刻在意的事说起？",
    createdAt: "2026-08-27T00:00:00.000Z",
    promptVersion: "chat-proactive-greeting-v5",
    interactionMoveEnvelope: { schemaVersion: "assistant_interaction_move_v1" }
  }
});

const storage = new Map();
const chatNotices = [];
const app = { globalData: {} };
global.getApp = () => app;
global.wx = {
  getStorageSync: (key) => storage.get(key),
  setStorageSync: (key, value) => storage.set(key, value),
  removeStorageSync: (key) => storage.delete(key),
  getAccountInfoSync: () => ({ miniProgram: { envVersion: "release" } }),
  showToast: () => undefined,
  showModal: (notice) => chatNotices.push(notice)
};

const localData = require("../miniprogram-project/utils/local-data.js");
const readStoredGuestMessages = localData.readChatMessages;
localData.readChatMessages = () => storedMessages.map((message) => ({ ...message }));
localData.writeChatMessages = (messages) => {
  storedMessages = messages.map((message) => ({ ...message }));
};
localData.nowIso = () => "2026-08-27T00:00:00.000Z";

const auth = require("../miniprogram-project/utils/auth.js");
const { isCurrentGuestAuthority } = require("../miniprogram-project/utils/guest-session.js");
auth.enterGuest();
const legacyGuestChatKey = "xinqingMiniGuestChatMessages";
storage.set(legacyGuestChatKey, [
  { id: "u_mini-guest-legacy", role: "user", text: "原话" },
  { id: "system-status:u_mini-guest-legacy", role: "system", text: "临时提示" },
  { id: "system-status:mini-guest-legacy", role: "system", text: "正式补救回复", supportFromAssistant: true }
]);
assert.deepEqual(readStoredGuestMessages().map(({ text }) => text), ["原话", "正式补救回复"]);
assert.equal(storage.get(legacyGuestChatKey).length, 3);
storage.delete(legacyGuestChatKey);
const layout = require("../miniprogram-project/utils/layout.js");
layout.getSafeLayout = () => ({
  pageTop: 0,
  backTop: 0,
  titleTop: 0,
  actionTop: 0,
  actionRight: 0,
  panelTop: 0,
  bottomSafe: 0
});
const api = require("../miniprogram-project/api/chat.js");
const realGuestSend = api.sendGuestMessage;
let listSessionsImpl = async () => ({ items: [] });
let createSessionImpl = async () => ({ id: "session-created" });
let listMessagesImpl = async () => ({ items: [] });
let sendMessageImpl = async () => { throw new Error("not configured"); };
let sendGuestMessageImpl = async () => { throw new Error("not configured"); };
api.listSessions = (...args) => listSessionsImpl(...args);
api.createSession = (...args) => createSessionImpl(...args);
api.listMessages = (...args) => listMessagesImpl(...args);
api.sendMessage = (...args) => sendMessageImpl(...args);
api.sendGuestMessage = (...args) => sendGuestMessageImpl(...args);
api.getGuestGreeting = ({ authority, isCurrent, ...input }) => {
  greetingCalls += 1;
  assert.deepEqual(input, {
    kind: "initial",
    recentMessages: [],
    recentGreetings: []
  });
  assert.equal(isCurrentGuestAuthority(authority), true);
  assert.equal(isCurrent(), true);
  return greetingImpl();
};

let definition;
global.Page = (value) => { definition = value; };
const chatPath = require.resolve("../miniprogram-project/pages/chat/chat.js");
delete require.cache[chatPath];
require(chatPath);

const createPage = () => {
  const page = {
    ...definition,
    data: { ...definition.data },
    guestGreetingPending: false,
    guestGreetingRequestId: 0
  };
  page.setData = (next, callback) => {
    Object.assign(page.data, next);
    if (callback) callback();
  };
  page.scrollToInitialTarget = () => {};
  page.scrollTo = () => {};
  page.refocusInput = () => {};
  page.animateAssistantMessage = (message) => {
    page.data.messages = page.prepareMessagesForView(page.data.messages.map((item) =>
      item.id === message.id ? { ...item, text: message.text } : item
    ));
    page.data.isSending = false;
    page.data.isTyping = false;
  };
  return page;
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

const page = createPage();
page.loadLocalMessages();
page.loadLocalMessages();
assert.equal(greetingCalls, 1);
await tick();
await tick();
assert.equal(storedMessages.length, 1);
assert.equal(storedMessages[0].promptVersion, "chat-proactive-greeting-v5");
assert.deepEqual(storedMessages[0].interactionMoveEnvelope, {
  schemaVersion: "assistant_interaction_move_v1"
});
assert.equal(page.data.showDefaultWelcome, false);
assert.equal(page.data.openingInvitation, "可以从一点点开始。");
assert.equal(page.data.messages[0].showOpeningInvitation, true);
assert.equal(page.data.messages[0].text, storedMessages[0].text);
assert.ok(!storedMessages[0].text.includes(page.data.openingInvitation));
const alreadyInvited = { ...storedMessages[0], text: "嗨！可以从一点点开始！" };
assert.equal(page.prepareMessagesForView([alreadyInvited])[0].showOpeningInvitation, false);
page.onUnload();
const reopenedGreetingPage = createPage();
reopenedGreetingPage.loadMessages();
assert.deepEqual(reopenedGreetingPage.data.messages.map(({ id }) => id), ["guest-greeting-1"]);
assert.equal(reopenedGreetingPage.data.showDefaultWelcome, false);
assert.equal(reopenedGreetingPage.data.messages[0].showOpeningInvitation, true);
reopenedGreetingPage.data.targetDate = "2026-08-27";
assert.equal(reopenedGreetingPage.prepareMessagesForView(reopenedGreetingPage.data.messages)[0].showOpeningInvitation, false);
assert.equal(greetingCalls, 1);

storedMessages = [];
for (const options of [{ messageId: "deleted-guest-message" }, { date: "2026-08-25" }, { sessionId: "guest-session" }]) {
  const historyPage = createPage();
  historyPage.onLoad(options);
  historyPage.loadLocalMessages();
  await tick();
  assert.equal(greetingCalls, 1, "Guest history must not request or save an opening greeting");
  assert.equal(historyPage.data.showDefaultWelcome, false);
  assert.deepEqual(storedMessages, []);
  if (options.messageId || options.date) assert.match(historyPage.data.historyNotice, /没有找到.+聊天记录/u);
}
let resolveGreeting;
greetingImpl = () => new Promise((resolve) => { resolveGreeting = resolve; });
const racingPage = createPage();
racingPage.loadLocalMessages();
assert.equal(greetingCalls, 2);
storedMessages = [{
  id: "u-race",
  role: "user",
  text: "你好",
  createdAt: "2026-08-27T00:00:01.000Z"
}];
resolveGreeting({
  assistantMessage: {
    id: "late-greeting",
    content: "迟到的问候",
    createdAt: "2026-08-27T00:00:02.000Z"
  }
});
await tick();
await tick();
assert.deepEqual(storedMessages.map((message) => message.id), ["u-race"]);

storedMessages = [];
greetingImpl = () => Promise.reject(new Error("synthetic provider failure"));
const degradedPage = createPage();
degradedPage.loadLocalMessages();
await tick();
await tick();
assert.deepEqual(storedMessages, []);
assert.equal(degradedPage.guestGreetingPending, false);
assert.equal(degradedPage.data.isGreetingLoading, false);
assert.equal(degradedPage.data.replyStatusText, "");
assert.equal(degradedPage.data.isEmpty, true);
assert.equal(degradedPage.data.showDefaultWelcome, true);
assert.deepEqual(chatNotices, []);

greetingImpl = async () => ({ assistantMessage: { id: "blank-welcome", content: " " } });
const blankGreetingPage = createPage();
blankGreetingPage.loadLocalMessages();
assert.equal(blankGreetingPage.data.showDefaultWelcome, false);
await tick();
assert.equal(blankGreetingPage.data.showDefaultWelcome, true);
assert.deepEqual(storedMessages, []);

greetingImpl = () => new Promise((resolve) => { resolveGreeting = resolve; });
sendGuestMessageImpl = async ({ recentMessages }) => {
  assert.deepEqual(recentMessages, [], "Default welcome must not be included in the model input");
  return { assistantMessage: { id: "first-reply", content: "我听见了。" } };
};
const optionalGreetingPage = createPage();
optionalGreetingPage.loadMessages();
assert.equal(optionalGreetingPage.guestGreetingPending, true);
assert.equal(optionalGreetingPage.data.isGreetingLoading, false);
assert.equal(optionalGreetingPage.data.showDefaultWelcome, false);
optionalGreetingPage.sendMessage({ detail: { value: "先说一句" } });
resolveGreeting({ assistantMessage: { id: "too-late", content: "迟到的欢迎语" } });
await tick();
assert.equal(optionalGreetingPage.guestGreetingPending, false);
assert.equal(optionalGreetingPage.data.isEmpty, false);
assert.equal(optionalGreetingPage.data.showDefaultWelcome, false);
assert.deepEqual(storedMessages.map(({ text }) => text), ["先说一句", "我听见了。"]);
assert.deepEqual(chatNotices, []);

storedMessages = [];
sendGuestMessageImpl = async () => ({
  status: "failed",
  systemStatus: { message: "回复服务暂时不可用，请重试。" }
});
const guestFailurePage = createPage();
guestFailurePage.sendLocalMessage("嗯？");
await tick();
await tick();
assert.deepEqual(storedMessages.map((message) => message.role), ["user"]);
assert.equal(guestFailurePage.data.replyStatusText, "");
assert.equal(guestFailurePage.data.isSending, false);
assert.deepEqual(chatNotices.splice(0), [{
  title: "回复提示", content: "回复服务暂时不可用，请重试。", showCancel: false, confirmText: "知道了"
}]);
sendGuestMessageImpl = async () => { throw new Error("synthetic transport failure"); };
guestFailurePage.sendLocalMessage("这句话已经保留");
await tick();
assert.deepEqual(storedMessages.map((message) => message.text), ["嗯？", "这句话已经保留"]);
assert.deepEqual(chatNotices.splice(0), [{
  title: "这次回复没能生成", content: "你刚才发的话还在，可以稍后再试。", showCancel: false, confirmText: "知道了"
}]);
const guestReloadPage = createPage();
guestReloadPage.loadLocalMessages();
assert.equal(guestReloadPage.data.showDefaultWelcome, false);
assert.deepEqual(
  guestReloadPage.data.messages.map((message) => message.id),
  storedMessages.map((message) => message.id)
);
assert.deepEqual(chatNotices, []);

const terminalSupportContent = "对不起，让你等了，这次我没能回上。";
const supportSavedAt = new Date(2026, 7, 27, 2, 0).toISOString();
let guestSupportSends = 0;
sendGuestMessageImpl = async ({ turnId, recentMessages }) => {
  guestSupportSends += 1;
  assert(recentMessages.every((message) => message.role !== "system" && message.content !== terminalSupportContent));
  return {
    status: "failed",
    systemStatus: { message: terminalSupportContent, retryable: false },
    systemMessage: { id: `system-status:${turnId}`, role: "system", content: terminalSupportContent, createdAt: supportSavedAt, supportFromAssistant: true }
  };
};
guestReloadPage.sendLocalMessage("第一句合成消息");
await tick();
const firstGuestSupport = guestReloadPage.data.messages.find((message) => message.supportFromAssistant);
assert.equal(firstGuestSupport?.role, "system", "Support presentation must not become an assistant role");
assert.equal(firstGuestSupport?.createdAt, supportSavedAt);
assert.equal(firstGuestSupport?.text, terminalSupportContent);
assert.equal(guestReloadPage.data.isSending, false);
assert.deepEqual(chatNotices, []);
const guestSupportReopen = createPage();
guestSupportReopen.loadLocalMessages();
assert.equal(guestSupportReopen.data.messages.filter((message) => message.id === firstGuestSupport.id && message.supportFromAssistant).length, 1);
guestSupportReopen.sendLocalMessage("后续合成消息");
await tick();
assert.equal(guestSupportSends, 2, "Reopening does not submit another turn");

const guestRecoveredAt = new Date(2026, 7, 27, 2, 0).toISOString();
sendGuestMessageImpl = async () => ({
  status: "committed",
  assistantMessage: {
    id: "guest-recovered-reply", role: "assistant", content: "我听到了。",
    createdAt: guestRecoveredAt, recoveryApology: true
  }
});
guestSupportReopen.sendLocalMessage("请接着聊。");
await tick();
const recoveredGuest = guestSupportReopen.data.messages.find((message) => message.id === "guest-recovered-reply");
assert.equal(recoveredGuest?.showRecoveryApology, true);
assert.equal(recoveredGuest?.createdAt, guestRecoveredAt);
assert.equal(recoveredGuest?.text, "我听到了。");
const guestRecoveryReopen = createPage();
guestRecoveryReopen.loadLocalMessages();
assert.equal(guestRecoveryReopen.data.messages.find((message) => message.id === "guest-recovered-reply")?.showRecoveryApology, true);

auth.saveAuth({ token: "fixture-auth", user: { id: "fixture-user" }, expiresAt: "2999-01-01T00:00:00.000Z" });
let createdSessions = 0;
const initialHistoryReads = [];
listSessionsImpl = async () => ({ items: [] });
createSessionImpl = async () => {
  createdSessions += 1;
  return { id: "session-new" };
};
listMessagesImpl = async (sessionId, options) => {
  assert.equal(sessionId, "session-new");
  initialHistoryReads.push(options);
  return {
    items: [{
      id: "auth-greeting",
      role: "assistant",
      content: "嗨，今天过得怎么样？",
      promptVersion: "chat-proactive-greeting-v5",
      createdAt: "2026-08-27T00:00:00.000Z"
    }]
  };
};
const authLoadPage = createPage();
authLoadPage.loadMessages();
authLoadPage.loadMessages();
assert.equal(authLoadPage.data.isGreetingLoading, true);
await tick();
await tick();
assert.equal(createdSessions, 1);
assert.deepEqual(initialHistoryReads, [{ historyOnly: true }, undefined]);
assert.deepEqual(authLoadPage.data.messages.map((item) => item.id), ["auth-greeting"]);
assert.equal(authLoadPage.data.messages[0].showOpeningInvitation, true);
assert.equal(authLoadPage.data.isGreetingLoading, false);

const returnGreeting = {
  id: "auth-return-greeting",
  role: "assistant",
  content: "欢迎回来。",
  interactionMoveEnvelope: { origin: { kind: "proactive_greeting" } },
  createdAt: "2026-08-28T00:00:01.000Z"
};
const paginatedPage = createPage();
paginatedPage.showRemoteMessages({ items: [returnGreeting], hasMore: true }, () => true);
assert.equal(paginatedPage.data.messages[0].showOpeningInvitation, false);
paginatedPage.showRemoteMessages({
  items: [
    { id: "earlier-user-message", role: "user", content: "之前的原话", createdAt: "2026-08-27T00:00:00.000Z" },
    returnGreeting
  ],
  hasMore: false
}, () => true);
assert.deepEqual(paginatedPage.data.messages.map((item) => item.showOpeningInvitation), [false, false]);

let rejectDueGreeting;
listMessagesImpl = async (_sessionId, options) => options?.historyOnly
  ? { items: [] }
  : new Promise((_, reject) => { rejectDueGreeting = reject; });
const authDefaultPage = createPage();
authDefaultPage.loadMessages();
assert.equal(authDefaultPage.data.isGreetingLoading, true);
await tick();
assert.equal(typeof rejectDueGreeting, "function");
assert.equal(authDefaultPage.data.isEmpty, true);
rejectDueGreeting(new Error("synthetic optional greeting failure"));
await tick();
assert.equal(authDefaultPage.data.isGreetingLoading, false);
assert.deepEqual(authDefaultPage.data.messages, []);
assert.equal(authDefaultPage.data.replyStatusText, "");
assert.equal(authDefaultPage.data.showDefaultWelcome, true);
assert.deepEqual(chatNotices, []);

const previousMessage = {
  id: "previous-return-user", role: "user", content: "之前聊过的话。",
  createdAt: "2026-08-26T00:00:00.000Z"
};
const returnNotice = "嗨，又见面了。上次的话想接着聊吗？换个话题也行。";
const returnFailure = {
  code: "PROACTIVE_GREETING_FAILED",
  greetingKind: "return",
  message: "欢迎语暂时没生成，可以直接发消息或重新生成。"
};
let requestsForReturn = 0;
listMessagesImpl = async (_sessionId, options) => {
  if (options?.historyOnly) return { items: [previousMessage] };
  requestsForReturn += 1;
  return { items: [previousMessage], greetingStatus: returnFailure };
};
const returnFallbackPage = createPage();
returnFallbackPage.loadMessages();
await tick();
await tick();
assert.equal(returnFallbackPage.data.showDefaultWelcome, false);
assert.deepEqual(returnFallbackPage.data.messages.map((message) => message.text), [previousMessage.content, returnNotice]);
assert.equal(requestsForReturn, 1);
const historyFromCalendar = createPage();
historyFromCalendar.data.targetDate = "2026-08-26";
historyFromCalendar.loadMessages();
await tick();
await tick();
assert.deepEqual(historyFromCalendar.data.messages.map((message) => message.text), [previousMessage.content]);
assert.equal(requestsForReturn, 1, "A history entry must not request or display a return greeting");
assert.deepEqual(chatNotices, []);

const oldMessage = { ...previousMessage, createdAt: new Date(2026, 7, 25, 12).toISOString() };
const newest = Array.from({ length: 50 }, (_, index) => ({
  id: `newest-${index}`,
  role: "user",
  content: "本页的聊天内容",
  createdAt: new Date(2026, 7, 27, 12, index).toISOString()
}));
const firstHistoryPage = { items: newest, total: 51, hasMore: true, nextCursor: newest[0].id };
const requestedHistory = [];
listMessagesImpl = async (sessionId, options) => {
  assert.equal(sessionId, "existing-history");
  assert.equal(options?.historyOnly, true);
  requestedHistory.push(options.before);
  return options.before ? { items: [oldMessage], hasMore: false } : firstHistoryPage;
};

for (const options of [{ messageId: oldMessage.id, query: "聊过" }, { date: "2026-08-25" }]) {
  const targetPage = createPage();
  const scrollTargets = [];
  targetPage.scrollToInitialTarget = (target) => scrollTargets.push(target);
  targetPage.onLoad({ sessionId: "existing-history", ...options });
  targetPage.loadMessages();
  await tick();
  assert.deepEqual(requestedHistory.splice(0), [undefined, newest[0].id]);
  assert.equal(targetPage.data.messages.length, 51);
  assert.equal(targetPage.data.historyNotice, "");
  assert.deepEqual(scrollTargets, [`msg-${oldMessage.id}`]);
  if (options.messageId) {
    const target = targetPage.data.messages.find(({ id }) => id === oldMessage.id);
    assert.equal(target.isSelectedTarget, true);
    assert.ok(target.parts.some(({ text, highlight }) => text === "聊过" && highlight));
  }
}

const missingHistoryPage = createPage();
missingHistoryPage.scrollToInitialTarget = () => assert.fail("The missing target must not jump to another message");
missingHistoryPage.onLoad({ sessionId: "existing-history", messageId: "deleted-message" });
missingHistoryPage.loadMessages();
await tick();
assert.deepEqual(requestedHistory.splice(0), [undefined, newest[0].id]);
assert.equal(missingHistoryPage.data.messages.length, 51);
assert.equal(missingHistoryPage.data.historyNotice, "没有找到这条聊天记录。");
assert.equal(missingHistoryPage.data.showDefaultWelcome, false);

listMessagesImpl = async (_id, options) => {
  assert.equal(options?.before, undefined, "A blank cursor cannot start another request");
  return { ...firstHistoryPage, nextCursor: "   " };
};
const blankCursorHistoryPage = createPage();
blankCursorHistoryPage.onLoad({ sessionId: "existing-history", messageId: "some-older-message" });
blankCursorHistoryPage.loadMessages();
await tick();
assert.equal(blankCursorHistoryPage.data.messages.length, 50);
assert.match(blankCursorHistoryPage.data.historyNotice, /可以返回后再试/u);

listMessagesImpl = async (_id, options) => {
  if (options?.before) throw new Error("synthetic older page transport failure");
  return firstHistoryPage;
};
const interruptedHistoryPage = createPage();
interruptedHistoryPage.onLoad({ sessionId: "existing-history", messageId: "some-older-message" });
interruptedHistoryPage.loadMessages();
await tick();
assert.equal(interruptedHistoryPage.data.messages.length, 50);
assert.match(interruptedHistoryPage.data.historyNotice, /可以返回后再试/u);

let finishOlderPage;
let olderRequests = 0;
listMessagesImpl = async (_id, options) => {
  if (!options?.before) return { ...firstHistoryPage, total: 52 };
  olderRequests += 1;
  return new Promise((resolve) => { finishOlderPage = resolve; });
};
const closedHistoryPage = createPage();
closedHistoryPage.onLoad({ sessionId: "existing-history", messageId: "some-older-message" });
closedHistoryPage.loadMessages();
await tick();
closedHistoryPage.onHide();
finishOlderPage({ items: [oldMessage], hasMore: true, nextCursor: oldMessage.id });
await tick();
assert.equal(olderRequests, 1);
assert.deepEqual(closedHistoryPage.data.messages, []);
assert.equal(closedHistoryPage.data.historyNotice, "");

let resolveFailedSend;
let capturedTurnId = "";
sendMessageImpl = (sessionId, content, turnId) => {
  assert.equal(sessionId, "session-auth");
  assert.equal(content, "你好");
  capturedTurnId = turnId;
  return new Promise((resolve) => { resolveFailedSend = resolve; });
};
const failedSendPage = createPage();
failedSendPage.data.sessionId = "session-auth";
failedSendPage.sendRemoteMessage("你好");
assert.equal(failedSendPage.data.messages.length, 1);
assert.equal(failedSendPage.data.messages[0].role, "user");
assert.equal(failedSendPage.data.messages[0].text, "你好");
assert.equal(failedSendPage.data.isTyping, true);
await tick();
assert.match(capturedTurnId, /^mini-auth-/);
const failedUserMessage = {
  id: capturedTurnId,
  role: "user",
  content: "你好",
  createdAt: "2026-08-27T00:00:01.000Z"
};
const failedSystemMessage = {
  id: `system-status:${capturedTurnId}`,
  role: "system",
  content: "回复服务暂时不可用，请重试。",
  createdAt: "2026-08-27T00:00:02.000Z"
};
resolveFailedSend({
  status: "failed",
  userMessage: failedUserMessage,
  systemStatus: { message: "回复服务暂时不可用，请重试。" },
  systemMessage: failedSystemMessage
});
await tick();
await tick();
assert.deepEqual(failedSendPage.data.messages.map((item) => item.id), [
  failedUserMessage.id,
  failedSystemMessage.id
]);
assert.equal(failedSendPage.data.messages[1].role, "system");
assert.equal(failedSendPage.data.messages[1].supportFromAssistant, undefined);
assert.equal(failedSendPage.data.isTyping, false);
assert.equal(failedSendPage.data.replyStatusText, "");

listSessionsImpl = async () => ({ items: [{ id: "session-auth" }] });
listMessagesImpl = async () => ({ items: [failedUserMessage, failedSystemMessage] });
const failedReloadPage = createPage();
failedReloadPage.loadMessages();
await tick();
await tick();
assert.deepEqual(
  failedReloadPage.data.messages.map((item) => [item.id, item.role, item.text]),
  failedSendPage.data.messages.map((item) => [item.id, item.role, item.text])
);

let loadedSupportTurn;
sendMessageImpl = async (_sessionId, content, turnId) => {
  loadedSupportTurn = {
    turnId,
    status: "failed",
    userMessage: { id: turnId, role: "user", content, createdAt: new Date(2026, 7, 27, 1, 59).toISOString() },
    systemMessage: { id: `system-status:${turnId}`, role: "system", content: terminalSupportContent, createdAt: supportSavedAt, supportFromAssistant: true }
  };
  return loadedSupportTurn;
};
const assistantSupportPage = createPage();
assistantSupportPage.data.sessionId = "session-auth";
assistantSupportPage.sendRemoteMessage("合成的原始话轮");
await tick();
assert.equal(assistantSupportPage.data.hasPendingTurn, false);
assert.equal(assistantSupportPage.data.isSending, false);
assert.equal(assistantSupportPage.data.replyStatusText, "");
assert.equal(assistantSupportPage.data.messages[0].text, "合成的原始话轮");
assert.equal(assistantSupportPage.data.messages[1].role, "system");
assert.equal(assistantSupportPage.data.messages[1].supportFromAssistant, true);
assert.equal(assistantSupportPage.data.messages[1].createdAt, supportSavedAt);

sendMessageImpl = async (sessionId, content, turnId) => ({
  status: "committed",
  userMessage: {
    id: turnId,
    content,
    createdAt: "2026-08-27T00:00:02.000Z"
  },
  assistantMessage: {
    id: "server-assistant-2",
    content: "想随便聊聊，还是从此刻在意的事说起？",
    createdAt: "2026-08-27T00:00:03.000Z"
  }
});
const committedPage = createPage();
committedPage.data.sessionId = "session-auth";
committedPage.sendRemoteMessage("你好");
await tick();
await tick();
assert.equal(committedPage.data.messages.filter((item) => item.role === "user").length, 1);
assert.equal(committedPage.data.messages.filter((item) => item.role === "assistant").length, 1);
assert.equal(committedPage.data.messages.some((item) => item.showRecoveryApology), false);
assert.equal(committedPage.data.replyStatusText, "");

const firstSentAt = new Date(2026, 7, 27, 1, 59).toISOString();
const retryCompletedAt = new Date(2026, 7, 27, 2, 0).toISOString();
const savedAssistantReply = {
  id: "recovered-reply", role: "assistant", content: "收到。", recoveryApology: true, createdAt: retryCompletedAt
};
sendMessageImpl = async (_sessionId, content, turnId) => ({
  status: "committed",
  userMessage: { id: turnId, role: "user", content, createdAt: firstSentAt },
  assistantMessage: savedAssistantReply
});
const committedRecoveryPage = createPage();
committedRecoveryPage.data.sessionId = "session-auth";
committedRecoveryPage.sendRemoteMessage("测试");
await tick();
await tick();
assert.equal(committedRecoveryPage.data.hasPendingTurn, false);
assert.equal(committedRecoveryPage.data.messages.length, 2);
assert.equal(committedRecoveryPage.data.messages[1].showRecoveryApology, true);
assert.equal(committedRecoveryPage.data.messages[1].text, savedAssistantReply.content);
assert.equal(committedRecoveryPage.data.messages[1].createdAt, retryCompletedAt);

let unresolvedTurnId;
let unresolvedSendCount = 0;
sendMessageImpl = async (_sessionId, _content, turnId) => {
  unresolvedTurnId = turnId;
  unresolvedSendCount += 1;
  throw new Error("undefined is not an object (evaluating t.assistantMessage.id)");
};
const transportFailurePage = createPage();
transportFailurePage.data.sessionId = "session-auth";
transportFailurePage.sendRemoteMessage("测试");
await tick();
await tick();
transportFailurePage.stopPendingPolling();
assert.doesNotMatch(transportFailurePage.data.replyStatusText, /undefined|assistantMessage/);
assert.equal(transportFailurePage.data.statusText, "");
assert.match(transportFailurePage.data.replyStatusText, /发送状态暂时无法确认/);
assert.equal(transportFailurePage.data.hasPendingTurn, true);

// Simulate the terminal GET envelope to validate the client without calling a server.
let recoveryReads = 0;
const settledTurn = {
  turnId: unresolvedTurnId, status: "committed",
  userMessage: { id: unresolvedTurnId, role: "user", content: "测试", createdAt: firstSentAt },
  assistantMessage: savedAssistantReply
};
listMessagesImpl = async (sessionId, options) => {
  assert.equal(sessionId, "session-auth");
  assert.deepEqual(options, { historyOnly: true, turnId: unresolvedTurnId });
  recoveryReads += 1;
  return { items: [], turnResult: settledTurn };
};
const applyRecoveredData = transportFailurePage.setData;
transportFailurePage.setData = (value, callback) => applyRecoveredData(value, callback && (() => setImmediate(callback)));
const recoveredScrollTargets = [];
transportFailurePage.scrollToInitialTarget = (target) => recoveredScrollTargets.push(target);
await Promise.all([transportFailurePage.reconcilePendingTurn(), transportFailurePage.reconcilePendingTurn()]);
await transportFailurePage.reconcilePendingTurn();
await tick();
assert.equal(recoveryReads, 1, "Repeated recovery must not fetch or apologize again");
assert.equal(unresolvedSendCount, 1, "The recovery path must not resend the user's message");
assert.equal(transportFailurePage.data.hasPendingTurn, false);
assert.deepEqual(transportFailurePage.data.messages.map(({ id }) => id), [unresolvedTurnId, "recovered-reply"]);
assert.equal(transportFailurePage.data.messages[1].showRecoveryApology, true);
assert.equal(transportFailurePage.data.messages[1].text, "收到。", "The original committed reply remains canonical");
assert.deepEqual(recoveredScrollTargets, ["chat-bottom"], "Pending clearance must not suppress scrolling to the recovered reply");
const { readPendingChatTurn } = require("../miniprogram-project/utils/chat-pending.js");
const owner = "authenticated:fixture-user";
assert.equal(readPendingChatTurn(owner), null);

const originalDate = Date;
const chatOpenedAt = new originalDate(2026, 7, 27, 4, 0).getTime();
const historyItems = [settledTurn.userMessage, savedAssistantReply, {
  ...savedAssistantReply, id: "safety-reply", content: "安全回复。", recoveryApology: false
}, {
  id: "unmarked-reply", role: "assistant", content: "普通历史消息。", createdAt: retryCompletedAt
}, loadedSupportTurn.systemMessage];
try {
  global.Date = class extends originalDate {
    constructor(...args) { super(...(args.length ? args : [chatOpenedAt])); }
    static now() { return chatOpenedAt; }
  };
  listMessagesImpl = async () => ({ items: historyItems });
  const browseHistoryPage = createPage();
  browseHistoryPage.loadMessages();
  await tick();
  await tick();
  assert.equal(browseHistoryPage.data.hasPendingTurn, false);
  assert.deepEqual(browseHistoryPage.data.messages.map(({ id }) => id), historyItems.map(({ id }) => id));
  const recovery = browseHistoryPage.data.messages.find(({ id }) => id === savedAssistantReply.id);
  assert.equal(recovery.showRecoveryApology, true, "A saved recovery is rendered with no client pending turn");
  assert.equal(recovery.timeLabel, "02:00", "Opening at 04:00 shows the server's 02:00 reply time even a minute after the user message");
  assert.equal(recovery.createdAt, retryCompletedAt);
  assert.equal(recovery.text, savedAssistantReply.content);
  const displayedSupport = browseHistoryPage.data.messages.filter((message) => message.supportFromAssistant);
  assert.deepEqual(displayedSupport.map(({ id }) => id), [loadedSupportTurn.systemMessage.id]);
  assert.equal(displayedSupport[0].timeLabel, "02:00", "Terminal support keeps the server's time when reopened at 04:00");
  assert.deepEqual(browseHistoryPage.data.messages.filter((item) => item.showRecoveryApology).map(({ id }) => id), [savedAssistantReply.id]);
  assert.deepEqual(browseHistoryPage.data.messages.filter(({ id }) => id === "safety-reply" || id === "unmarked-reply").map(({ timeLabel }) => timeLabel), ["", ""]);
  assert.equal(unresolvedSendCount, 1, "Opening saved history did not send another POST");
} finally {
  global.Date = originalDate;
}

const startInterruptedSend = async (page) => {
  let turnId;
  sendMessageImpl = async (_sessionId, _content, sentTurnId) => {
    turnId = sentTurnId;
    throw new Error("fixture network interruption");
  };
  page.data.sessionId = "session-auth";
  page.sendRemoteMessage("测试");
  await tick();
  page.stopPendingPolling();
  return { items: [], turnResult: {
    ...settledTurn, turnId, userMessage: { ...settledTurn.userMessage, id: turnId }
  } };
};

const interruptedSupportPage = createPage();
const interruptedSupportResult = await startInterruptedSend(interruptedSupportPage);
const supportResult = {
  status: "failed", turnId: interruptedSupportResult.turnResult.turnId,
  userMessage: interruptedSupportResult.turnResult.userMessage,
  systemMessage: {
    ...loadedSupportTurn.systemMessage,
    id: `system-status:${interruptedSupportResult.turnResult.turnId}`,
  },
};
let supportReadbacks = 0;
listMessagesImpl = async () => {
  supportReadbacks += 1;
  return { items: [supportResult.systemMessage], turnResult: supportResult };
};
await Promise.all([interruptedSupportPage.reconcilePendingTurn(), interruptedSupportPage.reconcilePendingTurn()]);
assert.equal(supportReadbacks, 1);
assert.equal(interruptedSupportPage.data.hasPendingTurn, false);
assert.equal(interruptedSupportPage.data.messages.filter((item) => item.id === supportResult.systemMessage.id && item.supportFromAssistant).length, 1);

const offscreenPage = createPage();
const offscreenResult = await startInterruptedSend(offscreenPage);
offscreenPage.data.sessionId = "different-session";
const offscreenMessages = [{ id: "different-session-reply", role: "assistant", text: "另一个会话" }];
offscreenPage.data.messages = offscreenMessages;
listMessagesImpl = async (sessionId) => {
  assert.equal(sessionId, "session-auth");
  return offscreenResult;
};
await offscreenPage.reconcilePendingTurn();
assert.deepEqual(offscreenPage.data.messages, offscreenMessages);
assert.equal(offscreenPage.data.hasPendingTurn, false);

const staleAccountPage = createPage();
const staleAccountResult = await startInterruptedSend(staleAccountPage);
let resolveStaleRead;
listMessagesImpl = () => new Promise((resolve) => { resolveStaleRead = resolve; });
const staleRead = staleAccountPage.reconcilePendingTurn();
auth.saveAuth({ token: "fixture-different-auth", user: { id: "different-user" }, expiresAt: "2999-01-01T00:00:00.000Z" });
resolveStaleRead(staleAccountResult);
await staleRead;
assert.equal(staleAccountPage.data.messages.some((item) => item.role === "assistant" || item.showRecoveryApology), false);

const originalSetTimeout = global.setTimeout;
const originalClearTimeout = global.clearTimeout;
const apiConfig = require("../miniprogram-project/config/api.js");
const originalPinnedPreview = apiConfig.isPinnedStagingPreview;
const originalAccountInfo = wx.getAccountInfoSync;
const originalRequest = wx.request;
const waitTimers = new Map();
let now = chatOpenedAt;
let timerId = 0;
const advance = async (duration) => {
  now += duration;
  for (const [id, timer] of waitTimers) {
    if (timer.at > now) continue;
    waitTimers.delete(id);
    timer.callback();
  }
  await tick();
};

try {
  global.Date = class extends originalDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  global.setTimeout = (callback, delay) => {
    waitTimers.set(++timerId, { callback, at: now + delay });
    return timerId;
  };
  global.clearTimeout = (id) => waitTimers.delete(id);

  let resolveSessionList;
  listSessionsImpl = () => new Promise((resolve) => { resolveSessionList = resolve; });
  let deadlineSends = 0;
  let deadlineTurnId;
  let resolveLateSend;
  sendMessageImpl = (_session, _content, turnId, timeout) => {
    deadlineSends += 1;
    deadlineTurnId = turnId;
    assert.equal(timeout, 18000, "Session lookup consumes the same send window");
    return new Promise((resolve) => { resolveLateSend = resolve; });
  };
  const deadlinePage = createPage();
  deadlinePage.sendRemoteMessage("合成的超时消息");
  await advance(0);
  await advance(4000);
  resolveSessionList({ items: [{ id: "deadline-session" }] });
  await tick();
  await advance(17999);
  assert.equal(deadlinePage.data.isSending, true);
  await advance(1);
  assert.equal(deadlinePage.data.isSending, false);
  assert.equal(deadlinePage.data.isTyping, false);
  assert.equal(deadlinePage.data.hasPendingTurn, true);
  assert.match(deadlinePage.data.replyStatusText, /发送状态暂时无法确认/);
  assert.deepEqual(deadlinePage.data.messages.map(({ role }) => role), ["user"]);
  resolveLateSend({ status: "failed", userMessage: { id: deadlineTurnId }, systemStatus: { message: "过期的回包" } });
  await tick();
  assert.equal(deadlinePage.data.hasPendingTurn, true, "A late POST cannot clear the pending turn");
  listMessagesImpl = async (sessionId, options) => {
    assert.equal(sessionId, "deadline-session");
    assert.deepEqual(options, { historyOnly: true, turnId: deadlineTurnId });
    return { items: [], turnResult: {
      ...settledTurn, turnId: deadlineTurnId,
      userMessage: { ...settledTurn.userMessage, id: deadlineTurnId }
    } };
  };
  await deadlinePage.reconcilePendingTurn();
  assert.equal(deadlinePage.data.hasPendingTurn, false);
  assert.equal(deadlinePage.data.messages.at(-1).createdAt, retryCompletedAt);
  assert.equal(deadlineSends, 1, "Recovering the result only reads the exact turn");

  const bootstrapTimeoutPage = createPage();
  bootstrapTimeoutPage.sendRemoteMessage("超时前还没发出去");
  await advance(0);
  await advance(22000);
  assert.equal(bootstrapTimeoutPage.data.isSending, false);
  assert.equal(bootstrapTimeoutPage.data.hasPendingTurn, false);
  assert.equal(bootstrapTimeoutPage.data.input, "超时前还没发出去");
  resolveSessionList({ items: [{ id: "late-session" }] });
  await tick();
  assert.equal(deadlineSends, 1, "A late session lookup cannot start another POST");

  const nearDeadlinePage = createPage();
  nearDeadlinePage.animateAssistantMessage = definition.animateAssistantMessage;
  nearDeadlinePage.data.sessionId = "near-deadline";
  let resolveNearDeadline;
  let nearDeadlineTurnId;
  sendMessageImpl = (_session, _content, turnId) => {
    nearDeadlineTurnId = turnId;
    return new Promise((resolve) => { resolveNearDeadline = resolve; });
  };
  nearDeadlinePage.sendRemoteMessage("测试");
  await advance(0);
  await advance(21990);
  const completedText = "这是一条已经完整返回的合成回复。".repeat(4);
  resolveNearDeadline({ status: "committed", userMessage: { id: nearDeadlineTurnId, content: "测试", createdAt: firstSentAt },
    assistantMessage: { ...savedAssistantReply, content: completedText } });
  await tick();
  assert.equal(nearDeadlinePage.data.isSending, false, "Typing cannot extend the wait for an already committed reply");
  assert.equal(nearDeadlinePage.data.messages.at(-1).text, completedText);

  const guestRequests = [];
  apiConfig.isPinnedStagingPreview = false; // Test the guest transport with no preview-only access guard.
  wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: "develop" } });
  wx.request = (request) => guestRequests.push(request);
  auth.enterGuest();
  storedMessages = [];
  sendGuestMessageImpl = realGuestSend;
  storage.set(apiConfig.API_ENV_KEY, "unconfigured-preview");
  const unconfiguredPage = createPage();
  unconfiguredPage.sendLocalMessage("离线预览也要保留原话");
  await advance(0);
  assert.equal(guestRequests.length, 0);
  assert.equal(unconfiguredPage.data.isSending, false);
  assert.deepEqual(storedMessages.map(({ text }) => text), ["离线预览也要保留原话"]);
  assert.deepEqual(chatNotices.splice(0), [{
    title: "聊天服务未连接", content: "这条消息没有发给小慢。连接聊天服务后可以再试。",
    showCancel: false, confirmText: "知道了"
  }]);
  storage.delete(apiConfig.API_ENV_KEY);
  storedMessages = [];
  const guestTimeoutPage = createPage();
  guestTimeoutPage.sendLocalMessage("等待游客会话");
  await advance(0);
  assert.equal(guestRequests.length, 1);
  assert.match(guestRequests[0].url, /\/api\/chat\/guest\/session$/);
  assert.equal(guestRequests[0].timeout, 15000, "Guest session transport keeps its existing timeout");
  await advance(10000);
  guestRequests[0].success({ statusCode: 200, data: { ok: true, data: {
    ownerId: "fixture-guest-owner", conversationId: "fixture-guest-conversation", credential: "synthetic", expiresAt: "2999-01-01T00:00:00.000Z"
  } } });
  await tick();
  assert.equal(guestRequests.length, 2);
  assert.match(guestRequests[1].url, /\/api\/chat\/guest$/);
  assert.equal(guestRequests[1].timeout, 12000, "Guest POST uses the remaining time after bootstrap");
  await advance(12000);
  assert.equal(guestTimeoutPage.data.isSending, false);
  assert.equal(guestTimeoutPage.data.isTyping, false);
  assert.match(guestTimeoutPage.data.replyStatusText, /你刚才写的话还在，发送结果暂时无法确认/);
  assert.deepEqual(storedMessages.map(({ role }) => role), ["user"], "Transport timeout is not terminal support");
  guestRequests[1].fail();
  await tick();
  assert.equal(guestRequests.length, 2, "An ambiguous guest send is not replayed");
} finally {
  global.Date = originalDate;
  global.setTimeout = originalSetTimeout;
  global.clearTimeout = originalClearTimeout;
  apiConfig.isPinnedStagingPreview = originalPinnedPreview;
  wx.getAccountInfoSync = originalAccountInfo;
  wx.request = originalRequest;
}

const chatWxml = readFileSync("miniprogram-project/pages/chat/chat.wxml", "utf8");
assert.match(chatWxml, /show-scrollbar="\{\{messages\.length > 0\}\}"/);
assert.match(chatWxml, /wx:if="\{\{isGreetingLoading\}\}"/);
assert.match(chatWxml, /wx:elif="\{\{showDefaultWelcome && !targetSessionId && !targetMessageId && !targetDate\}\}" class="message-row message-ai default-welcome">\s*<view class="welcome-sender">小慢<\/view>\s*<view class="message-bubble">\s*<text>嗨，我是小慢，是个 AI。想聊点什么？咱们可以随便聊两句。<\/text>\s*<\/view>/u);
assert.match(chatWxml, /<view wx:if="\{\{item\.showOpeningInvitation\}\}">\{\{openingInvitation\}\}<\/view>/u);
assert.doesNotMatch(chatWxml, /class="empty-copy"/);
assert.match(chatWxml, /wx:if="\{\{replyStatusText\}\}"/);
assert.match(chatWxml, /<view class="message-bubble">\s*<view wx:if="\{\{item\.showRecoveryApology && item\.text\}\}">对不起，刚才回晚了。<\/view>\s*<text wx:for="\{\{item\.parts\}\}"/);
assert.match(chatWxml, /item\.role === 'system' && !item\.supportFromAssistant \? 'message-system' : 'message-ai'/);

// Exercise the real page handlers and HTTP adapter. Native replies are delivered
// in an explicit order, so no clock or network timing is needed for these races.
const mountPage = (name) => {
  const source = require.resolve(`../miniprogram-project/pages/${name}/${name}.js`);
  delete require.cache[source];
  require(source);
  return {
    ...definition,
    data: structuredClone(definition.data),
    setData(patch, callback) {
      Object.assign(this.data, patch);
      callback?.();
    }
  };
};
const pageRequests = [];
const pageToasts = [];
const pageNavigations = [];
const respond = (request, data) => request.success({ statusCode: 200, data: { ok: true, data } });
const fail = (request, statusCode = 503) => request.success({ statusCode, data: {} });
const searchPath = "/api/chat/search";
const calendarPath = "/api/calendar";
const feedbackPath = "/api/feedback";
const nextRequest = (path) => {
  const request = pageRequests.shift();
  assert.ok(request, `Expected request for ${path}`);
  assert.equal(new URL(request.url).pathname, path);
  return request;
};
const signIn = (id, token = `token-${id}`) => auth.saveAuth({
  token,
  user: { id },
  expiresAt: "2999-01-01T00:00:00.000Z"
});
const input = (page, value) => page.onInput({ detail: { value } });
const tap = (page, handler, dataset) => page[handler]({ currentTarget: { dataset } });
const searchHit = (id, sessionId = `session-${id}`) => ({
  items: [{ id, sessionId, content: id, createdAt: "2026-08-27T00:00:00.000Z" }]
});
const dateIn = (request) => `${new URL(request.url).searchParams.get("month")}-02`;
const calendarHit = (date, sessionId) => ({ days: [{ date, chatMessageCount: 1, chatSessionIds: [sessionId] }] });
const activeDates = (page) => page.data.cells.filter(({ active }) => active).map(({ date, sessionId }) => [date, sessionId]);
const mountSearch = () => {
  const search = mountPage("chat-search");
  search.onLoad();
  search.onShow?.();
  return search;
};
const mountCalendar = () => {
  const calendar = mountPage("chat-calendar");
  calendar.onShow();
  return calendar;
};
const oldPageMethods = { request: wx.request, navigateTo: wx.navigateTo, redirectTo: wx.redirectTo, showToast: wx.showToast };
const raceFailures = [];
const scenario = async (name, check) => {
  signIn("race-a");
  pageRequests.length = 0;
  pageToasts.length = 0;
  pageNavigations.length = 0;
  try {
    await check();
  } catch (error) {
    raceFailures.push(new Error(name, { cause: error }));
  }
};
wx.request = (request) => {
  if (request.method === "DELETE" && request.url.endsWith("/api/chat/guest/session")) {
    respond(request, {});
  } else {
    pageRequests.push(request);
  }
};
wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: "release" } });
wx.showToast = (options) => pageToasts.push(options.title);
wx.navigateTo = (options) => pageNavigations.push(options.url);
wx.redirectTo = (options) => pageNavigations.push(options.url);

try {
  await scenario("C05 search keeps the newest request after changing a query and changing it back", async () => {
    const search = mountSearch();
    input(search, "第一词");
    const first = nextRequest(searchPath);
    input(search, "第二词");
    const second = nextRequest(searchPath);
    input(search, "第一词");
    const newest = nextRequest(searchPath);
    respond(newest, searchHit("newest"));
    await tick();
    respond(first, searchHit("stale"));
    fail(second);
    await tick();
    assert.equal(search.data.query, "第一词");
    assert.deepEqual(search.data.results.map(({ id }) => id), ["newest"]);
    assert.deepEqual(pageToasts, []);

    input(search, "清空前");
    const beforeClear = nextRequest(searchPath);
    input(search, "");
    respond(beforeClear, searchHit("cleared"));
    await tick();
    assert.equal(search.data.query, "");
    assert.deepEqual(search.data.results, []);
  });

  await scenario("C05 search binds results and taps to the rendered identity and query", async () => {
    const search = mountSearch();
    input(search, "同一条");
    respond(nextRequest(searchPath), searchHit("same-id", "session-a"));
    await tick();
    const oldTap = { id: "same-id", sessionId: "session-a", generation: search.data.resultGeneration };
    input(search, "还在等待");
    const waiting = nextRequest(searchPath);
    tap(search, "openResult", oldTap);
    assert.deepEqual(pageNavigations, [], "Starting another query invalidates the previous result link");
    signIn("race-b");
    search.onShow?.();
    input(search, "同一条");
    respond(nextRequest(searchPath), searchHit("same-id", "session-b"));
    await tick();
    const currentTap = { id: "same-id", sessionId: "session-b", generation: search.data.resultGeneration };
    fail(waiting, 401);
    await tick();
    assert.equal(auth.getAuth()?.user.id, "race-b");
    assert.equal(search.data.results[0].sessionId, "session-b");
    assert.deepEqual(pageToasts, []);
    tap(search, "openResult", oldTap);
    assert.deepEqual(pageNavigations, []);
    tap(search, "openResult", currentTap);
    assert.match(pageNavigations.at(-1), /sessionId=session-b.*messageId=same-id/u);

    input(search, "令牌更新");
    const beforeRefresh = nextRequest(searchPath);
    signIn("race-b", "renewed");
    respond(beforeRefresh, searchHit("expired-session"));
    await tick();
    assert.equal(search.data.results.some(({ id }) => id === "expired-session"), false);
  });

  await scenario("C05 calendar keeps the latest month after returning to the same date range", async () => {
    const calendar = mountCalendar();
    const old = nextRequest(calendarPath);
    calendar.nextMonth();
    const middle = nextRequest(calendarPath);
    calendar.prevMonth();
    const recent = nextRequest(calendarPath);
    const selected = dateIn(recent);
    respond(recent, calendarHit(selected, "newest"));
    await tick();
    respond(old, calendarHit(selected, "stale"));
    fail(middle);
    await tick();
    assert.deepEqual(activeDates(calendar), [[selected, "newest"]]);
    assert.deepEqual(pageToasts, []);
    const [year, month] = selected.split("-");
    assert.equal(calendar.data.monthTitle, `${year} 年 ${Number(month)} 月`);
  });

  await scenario("C05 calendar refuses an old tap and a late reply across login changes", async () => {
    const calendar = mountCalendar();
    const initial = nextRequest(calendarPath);
    const date = dateIn(initial);
    respond(initial, calendarHit(date, "session-a"));
    await tick();
    const oldTap = { date, sessionId: "session-a", generation: calendar.data.calendarGeneration };
    calendar.nextMonth();
    const waiting = nextRequest(calendarPath);
    calendar.openDate?.({ currentTarget: { dataset: oldTap } });
    assert.deepEqual(pageNavigations, []);
    signIn("race-b");
    calendar.onShow();
    respond(nextRequest(calendarPath), calendarHit(date, "session-b"));
    await tick();
    respond(waiting, calendarHit(dateIn(waiting), "late-session-a"));
    await tick();
    assert.deepEqual(activeDates(calendar), [[date, "session-b"]]);
    tap(calendar, "openDate", oldTap);
    assert.deepEqual(pageNavigations, []);
    tap(calendar, "openDate", { date, generation: calendar.data.calendarGeneration });
    assert.match(pageNavigations.at(-1), /date=.*&sessionId=session-b/u);

    calendar.nextMonth();
    const beforeRefresh = nextRequest(calendarPath);
    signIn("race-b", "renewed");
    respond(beforeRefresh, calendarHit(dateIn(beforeRefresh), "expired-session"));
    await tick();
    assert.deepEqual(activeDates(calendar), []);
  });

  await scenario("N05 note calendar keeps newer mood data and rejects old date clicks", async () => {
    const calendar = mountPage("note-calendar");
    calendar.onShow();
    const initial = nextRequest(calendarPath);
    const date = dateIn(initial);
    const notesForDay = (name, icon) => ({ days: [{ date, noteCount: 1, moods: [{ name, icon }] }] });
    const mood = () => calendar.data.cells.find((cell) => cell.date === date)?.moodLabel;
    respond(initial, notesForDay("晴朗", "sunny"));
    await tick();
    assert.equal(mood(), "晴朗");
    const oldTap = { date, generation: calendar.data.calendarGeneration };

    calendar.onShow();
    const older = nextRequest(calendarPath);
    calendar.onShow();
    const latest = nextRequest(calendarPath);
    respond(latest, notesForDay("小雨", "rain"));
    await tick();
    respond(older, notesForDay("晴朗", "sunny"));
    await tick();
    assert.equal(mood(), "小雨");

    calendar.onShow();
    const waiting = nextRequest(calendarPath);
    signIn("race-b");
    calendar.onShow();
    respond(nextRequest(calendarPath), notesForDay("多云", "cloudy"));
    await tick();
    fail(waiting, 401);
    await tick();
    assert.equal(auth.getAuth()?.user.id, "race-b");
    assert.equal(mood(), "多云");
    assert.deepEqual(pageToasts, []);
    tap(calendar, "openDate", oldTap);
    assert.deepEqual(pageNavigations, []);
    tap(calendar, "openDate", { date, generation: calendar.data.calendarGeneration });
    assert.equal(pageNavigations.at(-1), `/pages/note-history/note-history?date=${date}`);
  });

  for (const leave of ["onHide", "onUnload"]) {
    await scenario(`C05 ${leave} discards replies for both pages`, async () => {
      const search = mountSearch();
      input(search, "离页前");
      const searchRequest = nextRequest(searchPath);
      const calendar = mountCalendar();
      const calendarRequest = nextRequest(calendarPath);
      const noteCalendar = mountPage("note-calendar");
      noteCalendar.onShow();
      const noteRequest = nextRequest(calendarPath);
      search[leave]?.();
      calendar[leave]?.();
      noteCalendar[leave]?.();
      const searchState = structuredClone(search.data);
      const calendarState = structuredClone(calendar.data);
      const noteState = structuredClone(noteCalendar.data);
      respond(searchRequest, searchHit("late-hidden"));
      fail(calendarRequest);
      fail(noteRequest);
      await tick();
      assert.deepEqual(search.data, searchState);
      assert.deepEqual(calendar.data, calendarState);
      assert.deepEqual(noteCalendar.data, noteState);
      assert.deepEqual(pageToasts, []);
    });
  }

  await scenario("C05 the current 401 ends the login and explains why", async () => {
    const search = mountSearch();
    input(search, "过期");
    fail(nextRequest(searchPath), 401);
    await tick();
    assert.equal(auth.getAuth(), null);
    assert.match(search.data.statusText, /登录状态已过期|请先登录/u);
    assert.deepEqual(search.data.results, []);

    signIn("calendar-expired");
    const calendar = mountCalendar();
    fail(nextRequest(calendarPath), 401);
    await tick();
    assert.equal(auth.getAuth(), null);
    assert.match(calendar.data.statusText, /登录状态已过期|请先登录/u);
    assert.deepEqual(activeDates(calendar), []);
  });

  await scenario("C05 guest search and calendar keep local history and navigation", async () => {
    auth.enterGuest();
    const now = new Date();
    storedMessages = [{ id: "guest-hit", role: "user", text: "已保存的游客记录", createdAt: now.toISOString() }];
    const search = mountSearch();
    input(search, "游客记录");
    assert.deepEqual(search.data.results.map(({ id }) => id), ["guest-hit"]);
    tap(search, "openResult", { id: "guest-hit", generation: search.data.resultGeneration });
    assert.match(pageNavigations.at(-1), /messageId=guest-hit/u);
    const calendar = mountCalendar();
    const date = localData.dateKey(now);
    assert.deepEqual(activeDates(calendar), [[date, ""]]);
    tap(calendar, "openDate", { date, generation: calendar.data.calendarGeneration });
    assert.match(pageNavigations.at(-1), new RegExp(`date=${date}`));
    localData.writeNotes([{ id: "guest-note", dateKey: date, createdAt: now.toISOString(), mood: { name: "晴朗", icon: "sunny" } }]);
    const noteCalendar = mountPage("note-calendar");
    noteCalendar.onShow();
    assert.equal(noteCalendar.data.cells.find((cell) => cell.date === date)?.moodLabel, "晴朗");
    tap(noteCalendar, "openDate", { date, generation: noteCalendar.data.calendarGeneration });
    assert.equal(pageNavigations.at(-1), `/pages/note-history/note-history?date=${date}`);
    assert.deepEqual(pageRequests, [], "Guest history stays on the device");
  });

  for (const edit of ["new text", "same text retyped", "type only"]) {
    await scenario(`M04 feedback keeps the draft after ${edit}`, async () => {
      const feedback = mountPage("feedback");
      const submitted = "已提交的意见";
      input(feedback, submitted);
      feedback.submit();
      feedback.submit();
      const first = nextRequest(feedbackPath);
      assert.equal(first.data.content, submitted);
      assert.equal(first.data.type, "使用问题");
      assert.equal(pageRequests.length, 0);
      if (edit === "type only") {
        tap(feedback, "chooseType", { type: "其他" });
      } else {
        input(feedback, "等待期间编辑");
        if (edit === "same text retyped") input(feedback, submitted);
      }
      const draft = feedback.data.content;
      respond(first, {});
      await tick();
      assert.equal(feedback.data.content, draft);
      assert.equal(feedback.data.contentLength, draft.length);
      assert.equal(feedback.data.isSubmitting, false);
      assert.equal(feedback.data.type, edit === "type only" ? "其他" : "使用问题");
      assert.equal(pageRequests.length, 0, "Completing the old request must not publish the draft");
    });
  }

  await scenario("M04 a failed submission retains the draft and an unchanged retry clears it", async () => {
    const feedback = mountPage("feedback");
    input(feedback, "  ");
    feedback.submit();
    assert.deepEqual(pageRequests, []);
    input(feedback, "重试的意见");
    feedback.submit();
    nextRequest(feedbackPath).fail({ errMsg: "request:fail timeout" });
    await tick();
    assert.equal(feedback.data.content, "重试的意见");
    assert.equal(feedback.data.isSubmitting, false);
    assert.match(feedback.data.statusText, /网络|失败/u);
    feedback.submit();
    respond(nextRequest(feedbackPath), {});
    await tick();
    assert.equal(feedback.data.content, "");
    assert.equal(feedback.data.contentLength, 0);
    assert.equal(feedback.data.isSubmitting, false);
    assert.match(feedback.data.statusText, /已保存/u);
  });

  await scenario("M04 feedback that settles after unload cannot change the page or show a toast", async () => {
    const feedback = mountPage("feedback");
    input(feedback, "已提交的意见");
    feedback.submit();
    const request = nextRequest(feedbackPath);
    feedback.onUnload?.();
    const unloadedState = structuredClone(feedback.data);
    respond(request, {});
    await tick();
    assert.deepEqual(feedback.data, unloadedState);
    assert.deepEqual(pageToasts, []);
  });

  await scenario("the active links send the result or calendar generation to the page handler", () => {
    for (const [name, binding, handler] of [
      ["chat-search", "resultGeneration", "openResult"],
      ["chat-calendar", "calendarGeneration", "openDate"],
      ["note-calendar", "calendarGeneration", "openDate"]
    ]) {
      const markup = readFileSync(`miniprogram-project/pages/${name}/${name}.wxml`, "utf8");
      assert.ok(markup.split("\n").some((line) =>
        line.includes(`data-generation="{{${binding}}}"`) && line.includes(`bindtap="${handler}"`)), name);
    }
  });
} finally {
  Object.assign(wx, oldPageMethods);
  wx.getAccountInfoSync = originalAccountInfo;
}
if (raceFailures.length) throw new AggregateError(raceFailures, "Miniapp delayed response checks failed.");

console.log("Miniapp chat and feedback release checks passed.");
