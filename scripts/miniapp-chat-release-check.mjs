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
    promptVersion: "proactive-greeting-v1",
    interactionMoveEnvelope: { schemaVersion: "assistant_interaction_move_v1" }
  }
});

const storage = new Map();
const app = { globalData: {} };
global.getApp = () => app;
global.wx = {
  getStorageSync: (key) => storage.get(key),
  setStorageSync: (key, value) => storage.set(key, value),
  removeStorageSync: (key) => storage.delete(key),
  getAccountInfoSync: () => ({ miniProgram: { envVersion: "release" } }),
  showToast: () => undefined
};

const localData = require("../miniprogram-project/utils/local-data.js");
localData.readChatMessages = () => storedMessages.map((message) => ({ ...message }));
localData.writeChatMessages = (messages) => {
  storedMessages = messages.map((message) => ({ ...message }));
};
localData.nowIso = () => "2026-08-27T00:00:00.000Z";

const auth = require("../miniprogram-project/utils/auth.js");
const { isCurrentGuestAuthority } = require("../miniprogram-project/utils/guest-session.js");
auth.enterGuest();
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
assert.equal(storedMessages[0].promptVersion, "proactive-greeting-v1");
assert.deepEqual(storedMessages[0].interactionMoveEnvelope, {
  schemaVersion: "assistant_interaction_move_v1"
});
page.loadLocalMessages();
assert.equal(greetingCalls, 1);

storedMessages = [];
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
assert.match(degradedPage.data.replyStatusText, /可以直接发消息/);

storedMessages = [];
sendGuestMessageImpl = async () => ({
  status: "failed",
  systemStatus: { message: "回复服务暂时不可用，请重试。" }
});
const guestFailurePage = createPage();
guestFailurePage.sendLocalMessage("嗯？");
await tick();
await tick();
assert.deepEqual(storedMessages.map((message) => message.role), ["user", "system"]);
assert.match(storedMessages[1].text, /回复服务暂时不可用/);
const guestReloadPage = createPage();
guestReloadPage.loadLocalMessages();
assert.deepEqual(
  guestReloadPage.data.messages.map((message) => message.id),
  storedMessages.map((message) => message.id)
);

const terminalSupportContent = "合成承接话术。";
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
const guestSupportReopen = createPage();
guestSupportReopen.loadLocalMessages();
assert.equal(guestSupportReopen.data.messages.filter((message) => message.id === firstGuestSupport.id && message.supportFromAssistant).length, 1);
guestSupportReopen.sendLocalMessage("后续合成消息");
await tick();
assert.equal(guestSupportSends, 2, "Reopening does not submit another turn");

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
      content: "欢迎回来",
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
assert.equal(authLoadPage.data.isGreetingLoading, false);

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
assert.match(chatWxml, /wx:if="\{\{replyStatusText\}\}"/);
assert.match(chatWxml, /<view class="message-bubble">\s*<view wx:if="\{\{item\.showRecoveryApology && item\.text\}\}">对不起，刚才回晚了。<\/view>\s*<text wx:for="\{\{item\.parts\}\}"/);
assert.match(chatWxml, /item\.role === 'system' && !item\.supportFromAssistant \? 'message-system' : 'message-ai'/);

console.log("Miniapp chat release checks passed.");
