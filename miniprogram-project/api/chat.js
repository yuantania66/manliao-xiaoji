const { request } = require("../utils/request");
const { guestRequest, createGuestTurnId } = require("../utils/guest-session");

const CHAT_REPLY_WAIT_MS = 22000;

const listSessions = () => request({ url: "/api/chat/sessions?pageSize=20" });

const createSession = () =>
  request({
    url: "/api/chat/sessions",
    method: "POST",
    data: { title: "慢慢说" }
  });

const listMessages = (sessionId, { historyOnly = false, turnId = "", before = "" } = {}) =>
  request({
    url: `/api/chat/sessions/${sessionId}/messages?pageSize=50${historyOnly ? "&historyOnly=1" : ""}${turnId ? `&turnId=${encodeURIComponent(turnId)}` : ""}${before ? `&before=${encodeURIComponent(before)}` : ""}`
  });

const sendMessage = (sessionId, content, turnId, timeout = CHAT_REPLY_WAIT_MS) =>
  request({
    url: `/api/chat/sessions/${sessionId}/messages`,
    method: "POST",
    timeout,
    data: { content, turnId }
  });

const sendGuestMessage = ({ content, turnId, recentMessages, retryOfAttempt, authority, isCurrent,
  deadline = Date.now() + CHAT_REPLY_WAIT_MS }) =>
  guestRequest("/api/chat/guest", { content, turnId, recentMessages, retryOfAttempt }, authority, isCurrent, deadline);

const getGuestGreeting = ({ kind = "initial", recentMessages = [], recentGreetings = [],
  turnId = createGuestTurnId(), retryOfAttempt, authority, isCurrent } = {}) =>
  guestRequest("/api/chat/guest/greeting", { kind, recentMessages, recentGreetings, turnId, retryOfAttempt }, authority, isCurrent);

const searchMessages = (query) =>
  request({
    url: `/api/chat/search?q=${encodeURIComponent(query)}`
  });

module.exports = {
  CHAT_REPLY_WAIT_MS,
  listSessions,
  createSession,
  listMessages,
  sendMessage,
  sendGuestMessage,
  getGuestGreeting,
  searchMessages
};
