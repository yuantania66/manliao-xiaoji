const localReplyTiming = require("../../utils/local-reply-timing");
const { isTrialDelivery } = require("../../config/delivery");
const { readPendingChatTurn, writePendingChatTurn, clearPendingChatTurn } = require("../../utils/chat-pending");
const { returnToPage } = require("../../utils/navigation");
const { readChatMessages, writeChatMessages, nowIso, dateKey } = require("../../utils/local-data");
const { getSafeLayout } = require("../../utils/layout");
const { getDataMode, captureAuthAuthority, isCurrentAuthAuthority } = require("../../utils/auth");
const { captureGuestAuthority, isCurrentGuestAuthority, createGuestTurnId } = require("../../utils/guest-session");
const {
  CHAT_REPLY_WAIT_MS,
  listSessions,
  createSession,
  listMessages,
  sendMessage: postMessage,
  sendGuestMessage: postGuestMessage,
  getGuestGreeting
} = require("../../api/chat");

const PENDING_POLL_LIMIT = 6;
const PENDING_POLL_INTERVAL_MS = 5000;
const ASSISTANT_TYPING_INTERVAL_MS = 115;
const chatWaitExpired = () => Object.assign(new Error("Chat reply wait expired"), { code: "CHAT_REPLY_WAIT_EXPIRED" });
const remainingChatWait = (deadline) => {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw chatWaitExpired();
  return remaining;
};
const waitForChatReply = (deadline, work) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(chatWaitExpired()), remainingChatWait(deadline));
  });
  const result = Promise.resolve().then(() => {
    remainingChatWait(deadline);
    return work();
  }).then((data) => {
    remainingChatWait(deadline);
    return data;
  });
  return Promise.race([result, timeout]).finally(() => clearTimeout(timer));
};
const pendingOwner = (authority) => authority && authority.identity ? `authenticated:${authority.identity.userId}` : "";
const hasServerMessageTime = (message) => typeof message.createdAt === "string" && Number.isFinite(Date.parse(message.createdAt));
const hasRecoveryApology = (message) => message.role === "assistant" && message.recoveryApology === true && hasServerMessageTime(message);
const hasAssistantSupport = (message) => message.role === "system" && message.supportFromAssistant === true && hasServerMessageTime(message);
const systemMessageForView = (message) => message && message.id && message.content
  ? {
      id: message.id, role: "system", text: message.content, createdAt: message.createdAt || nowIso(),
      ...(hasAssistantSupport(message) ? { supportFromAssistant: true } : {})
    }
  : null;
const hasHistoryTarget = ({ targetDate, targetMessageId }) => Boolean(targetDate || targetMessageId);
const isHistoryEntry = (data) => Boolean(data.targetSessionId || hasHistoryTarget(data));
const OPENING_INVITATION = "可以从一点点开始";
const isProactiveGreeting = (message) => message.role === "assistant" && (
  message.interactionMoveEnvelope?.origin?.kind === "proactive_greeting" ||
  /^chat-proactive-greeting-v\d+$/.test(message.promptVersion || "")
);

const remoteMessages = (data) => {
  const rows = [...(data.items || []),
    ...Object.values(data.turnResult || {}).filter((item) => item && item.id && item.content)
  ];
  const unique = sortByTime(Array.from(new Map(rows.map((item) => [item.id, item])).values()));
  return unique.map((item, index) => withTimeLabel({
    id: item.id, role: item.role, text: item.content, createdAt: item.createdAt,
    ...(index === 0 && !data.hasMore && isProactiveGreeting(item) ? { isOpeningGreeting: true } : {}),
    ...(hasRecoveryApology(item) ? { showRecoveryApology: true } : {}),
    ...(hasAssistantSupport(item) ? { supportFromAssistant: true } : {})
  }));
};

const TIME_DIVIDER_GAP = 3 * 60 * 1000;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const padTime = (value) => String(value).padStart(2, "0");

const formatClock = (date) => `${padTime(date.getHours())}:${padTime(date.getMinutes())}`;

const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

const isSameDay = (a, b) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

const isValidDate = (date) => date instanceof Date && !Number.isNaN(date.getTime());

const formatTimeDivider = (value) => {
  const date = new Date(value);
  if (!isValidDate(date)) return "";

  const now = new Date();
  const dayDiff = Math.floor((startOfDay(now) - startOfDay(date)) / (24 * 60 * 60 * 1000));
  const clock = formatClock(date);

  if (dayDiff === 0) return clock;
  if (dayDiff === 1) return `昨天 ${clock}`;
  if (dayDiff > 1 && dayDiff < 7) return `${WEEKDAYS[date.getDay()]} ${clock}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
};

const withTimeLabel = (message) => ({
  ...message,
  timeLabel: ""
});

const shouldShowTimeDivider = (message, previousMessage) => {
  const current = new Date(message.createdAt);
  if (!isValidDate(current)) return false;
  if (!previousMessage) return true;

  const previous = new Date(previousMessage.createdAt);
  if (!isValidDate(previous)) return true;
  if (!isSameDay(current, previous)) return true;
  return current.getTime() - previous.getTime() >= TIME_DIVIDER_GAP;
};

const applyTimeDividers = (messages) =>
  messages.map((message, index) => ({
    ...message,
    timeLabel: message.showRecoveryApology || hasAssistantSupport(message) || shouldShowTimeDivider(message, messages[index - 1])
      ? formatTimeDivider(message.createdAt)
      : ""
  }));

const splitTextByQuery = (text, query) => {
  if (!query) return [{ text, highlight: false }];

  const parts = [];
  let start = 0;
  let index = text.indexOf(query, start);
  while (index >= 0) {
    if (index > start) {
      parts.push({ text: text.slice(start, index), highlight: false });
    }
    parts.push({ text: text.slice(index, index + query.length), highlight: true });
    start = index + query.length;
    index = text.indexOf(query, start);
  }
  if (start < text.length) {
    parts.push({ text: text.slice(start), highlight: false });
  }
  return parts.length ? parts : [{ text, highlight: false }];
};

const sortByTime = (messages) =>
  messages.slice().sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

const safeDecode = (value = "") => {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    return value;
  }
};

const splitTypingChunks = (text = "") => {
  const chunks = [];
  let index = 0;
  const sizes = [3, 2, 4, 3];

  while (index < text.length) {
    let size = sizes[chunks.length % sizes.length];
    let next = Math.min(text.length, index + size);
    while (next < text.length && "，。！？、；：,.!?;:".includes(text[next])) {
      next += 1;
    }
    chunks.push(text.slice(index, next));
    index = next;
  }

  return chunks;
};

const createClientTurnId = () =>
  `mini-auth-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const safeReplyFailureText = (data) => {
  const message = data && data.systemStatus && data.systemStatus.message;
  return typeof message === "string" && message.trim()
    ? message.trim()
    : "这次回复没能生成，请稍后再试。";
};

const showChatNotice = (title, content) => {
  wx.showModal({ title, content, showCancel: false, confirmText: "知道了" });
};

const staleChatAuthority = () => new Error("聊天身份或会话已变化");

Page({
  data: {
    pageTop: 92,
    backTop: 54,
    titleOffset: 36,
    actionTop: 98,
    actionRight: 132,
    panelTop: 154,
    inputBottom: 42,
    input: "",
    inputFocus: false,
    messages: [],
    isEmpty: true,
    canSend: false,
    isSending: false,
    isTyping: false,
    scrollTarget: "chat-bottom",
    scrollTop: 0,
    currentScrollTop: 0,
    isMenuOpen: false,
    sessionId: "",
    dataMode: "none",
    statusText: "",
    replyStatusText: "",
    isGreetingLoading: false,
    showDefaultWelcome: false,
    openingInvitation: OPENING_INVITATION + "。",
    hasPendingTurn: false,
    isReconcilingTurn: false,
    historyNotice: "",
    targetSessionId: "",
    targetMessageId: "",
    targetDate: "",
    searchQuery: ""
  },

  pendingPollTimer: null,
  pendingPollAttempts: 0,
  pendingReadFlight: null,
  loadGeneration: 0,
  messageRevision: 0,
  typingTimers: [],
  bottomSafe: 23,
  guestGreetingPending: false,
  guestGreetingRequestId: 0,
  guestPageEpoch: 0,
  authPageEpoch: 0,
  authSessionEpoch: 0,
  authSessionIdentity: null,
  authSessionTarget: "",
  sessionBootstrapPromise: null,
  sessionBootstrapAuthority: null,

  onLoad(options = {}) {
    this.setData({
      targetSessionId: options.sessionId || "",
      targetMessageId: options.messageId || "",
      targetDate: options.date || "",
      searchQuery: options.query ? safeDecode(options.query) : ""
    });
  },

  onShow() {
    this._localReplyTiming = null;
    this.setData({ replyTimingLabel: "" });
    this.stopPendingPolling();
    this.pendingReadFlight = null;
    this.pendingPollAttempts = 0;
    this.authPageEpoch += 1;
    this.sessionBootstrapPromise = null;
    this.sessionBootstrapAuthority = null;
    this.guestPageEpoch += 1;
    this.guestGreetingRequestId += 1;
    this.guestGreetingPending = false;
    this.clearAssistantTypingTimers();
    this.setData({ isSending: false, isTyping: false });
    this.updateSafeLayout();
    this.loadMessages();
  },

  onHide() {
    this.onUnload();
  },

  onUnload() {
    this._localReplyTiming = null;
    this.stopPendingPolling();
    this.pendingReadFlight = null;
    this.authPageEpoch += 1;
    this.sessionBootstrapPromise = null;
    this.sessionBootstrapAuthority = null;
    this.guestPageEpoch += 1;
    this.clearAssistantTypingTimers();
    this.guestGreetingRequestId += 1;
    this.guestGreetingPending = false;
  },

  captureGuestPageAuthority() {
    return { pageEpoch: this.guestPageEpoch, session: captureGuestAuthority() };
  },

  isCurrentGuestPageAuthority(authority) {
    return authority.pageEpoch === this.guestPageEpoch && getDataMode() === "guest" &&
      isCurrentGuestAuthority(authority.session);
  },

  captureViewGuard() {
    if (getDataMode() === "authenticated") {
      const authority = this.captureAuthenticatedPageAuthority();
      return () => this.isCurrentAuthenticatedPageAuthority(authority);
    }
    const authority = this.captureGuestPageAuthority();
    return getDataMode() === "guest" ? () => this.isCurrentGuestPageAuthority(authority) : () => true;
  },

  captureAuthenticatedPageAuthority() {
    const identity = captureAuthAuthority();
    if (!identity) return null;
    if (this.authSessionIdentity && !isCurrentAuthAuthority(this.authSessionIdentity)) {
      this.authSessionEpoch += 1;
      this.sessionBootstrapPromise = null;
      this.sessionBootstrapAuthority = null;
      this.setData({ sessionId: "", targetSessionId: "" });
    }
    this.authSessionIdentity = identity;
    return { identity, pageEpoch: this.authPageEpoch, sessionEpoch: this.authSessionEpoch, sessionId: this.data.sessionId };
  },

  isCurrentAuthenticatedPageAuthority(authority, sessionId = authority && authority.sessionId) {
    return Boolean(authority && authority.pageEpoch === this.authPageEpoch &&
      authority.sessionEpoch === this.authSessionEpoch && isCurrentAuthAuthority(authority.identity) &&
      sessionId === this.data.sessionId);
  },

  bindAuthenticatedSession(authority, session) {
    if (!session || !session.id || (!this.isCurrentAuthenticatedPageAuthority(authority) &&
      !this.isCurrentAuthenticatedPageAuthority(authority, session.id))) throw staleChatAuthority();
    // Concurrent consumers of the same bootstrap adopt its result in one authority round.
    authority.sessionId = session.id;
    if (this.data.sessionId !== session.id) this.setData({ sessionId: session.id });
    return session;
  },

  updateSafeLayout() {
    const layout = getSafeLayout({ bottomPadding: 8 });
    this.bottomSafe = layout.bottomSafe;
    this.setData({
      pageTop: layout.pageTop,
      backTop: layout.backTop,
      titleOffset: Math.max(28, layout.titleTop - layout.pageTop),
      actionTop: layout.actionTop,
      actionRight: layout.actionRight,
      panelTop: layout.panelTop,
      inputBottom: layout.bottomSafe
    });
  },

  ensureAuthenticatedSession(authority = this.captureAuthenticatedPageAuthority()) {
    if (!this.isCurrentAuthenticatedPageAuthority(authority)) return Promise.reject(staleChatAuthority());
    if (this.data.sessionId) return Promise.resolve({ id: this.data.sessionId });
    if (this.sessionBootstrapPromise && !this.isCurrentAuthenticatedPageAuthority(this.sessionBootstrapAuthority)) {
      this.sessionBootstrapPromise = null;
      this.sessionBootstrapAuthority = null;
    }
    if (!this.sessionBootstrapPromise) {
      const flight = listSessions()
        .then((data) => {
          if (!this.isCurrentAuthenticatedPageAuthority(authority)) throw staleChatAuthority();
          return (data.items || [])[0] || createSession();
        })
        .then((session) => this.bindAuthenticatedSession(authority, session))
        .finally(() => {
          if (this.sessionBootstrapPromise === flight) {
            this.sessionBootstrapPromise = null;
            this.sessionBootstrapAuthority = null;
          }
        });
      this.sessionBootstrapAuthority = authority;
      this.sessionBootstrapPromise = flight;
    }
    return this.sessionBootstrapPromise.then((session) => this.bindAuthenticatedSession(authority, session));
  },

  onKeyboardHeightChange(event) {
    const isCurrent = this.captureViewGuard();
    const height = Math.max(0, Number(event.detail && event.detail.height) || 0);
    const inputBottom = height > 0 ? height + 8 : this.bottomSafe;
    this.setData({ inputBottom }, () => {
      if (isCurrent()) this.scrollTo("chat-bottom");
    });
  },

  loadMessages() {
    const dataMode = getDataMode();
    let authority = dataMode === "authenticated" ? this.captureAuthenticatedPageAuthority() : null;
    if (authority && this.authSessionTarget !== this.data.targetSessionId) {
      this.authSessionTarget = this.data.targetSessionId;
      this.authSessionEpoch += 1;
      this.sessionBootstrapPromise = null;
      this.sessionBootstrapAuthority = null;
      this.setData({ sessionId: "" });
      authority = this.captureAuthenticatedPageAuthority();
    }
    const generation = ++this.loadGeneration;
    const revision = this.messageRevision;
    const isCurrent = () => this.isCurrentAuthenticatedPageAuthority(authority) &&
      generation === this.loadGeneration && revision === this.messageRevision;
    this.stopPendingPolling();
    const pending = readPendingChatTurn(pendingOwner(authority));
    // A direct history link must not be silently redirected to a different pending session.
    const recoverHere = pending && (!isHistoryEntry(this.data) || this.data.targetSessionId === pending.sessionId);
    this.setData({ dataMode, statusText: "", historyNotice: "", replyStatusText: pending ? "发送状态暂时无法确认，请查询结果。" : "",
      messages: [], isEmpty: true, isGreetingLoading: dataMode === "authenticated",
      showDefaultWelcome: false,
      hasPendingTurn: Boolean(pending), isReconcilingTurn: false, scrollTarget: "", scrollTop: 0 });
    if (dataMode === "authenticated") {
      const loadSession = recoverHere ? Promise.resolve({ id: pending.sessionId }) : this.data.targetSessionId
        ? Promise.resolve({ id: this.data.targetSessionId }) : this.ensureAuthenticatedSession(authority);
      loadSession.then(async (session) => {
        if (!isCurrent()) throw staleChatAuthority();
        this.bindAuthenticatedSession(authority, session);
        if (recoverHere) return this.reconcilePendingTurn(authority);

        const firstPage = await listMessages(session.id, { historyOnly: true });
        if (!isCurrent()) return;
        const data = await this.readTargetHistory(session.id, firstPage, isCurrent);
        if (!isCurrent()) return;
        this.showRemoteMessages(data, isCurrent);

        // Only ordinary entries may generate a greeting.
        if (!pending && !isHistoryEntry(this.data)) this.loadDueGreeting(authority, generation, revision);
      }).catch((error) => {
        if (!isCurrent()) return;
        if (isHistoryEntry(this.data) && error?.statusCode === 404) {
          this.setData({ isGreetingLoading: false, historyNotice: "没有找到这段聊天记录。" });
          return;
        }
        this.setData({ isGreetingLoading: false, replyStatusText: "聊天暂时无法加载，请稍后重试。" });
      });
      return;
    }
    if (dataMode === "guest") { this.loadLocalMessages(); return; }
    this.setData({ sessionId: "", statusText: "请先登录，或在首页选择游客模式。" });
  },

  async readTargetHistory(sessionId, firstPage, isCurrent) {
    if (!hasHistoryTarget(this.data) || !firstPage.hasMore) return firstPage;
    const items = [...(firstPage.items || [])];
    // The first response's count bounds the scan. A repeated cursor is invalid even if it claims more records.
    let remaining = Number.isSafeInteger(firstPage.total) ? firstPage.total - items.length : 0;
    const cursors = new Set();
    let page = firstPage;
    while (isCurrent() && page.hasMore && remaining > 0 && !this.getInitialScrollTarget(items)) {
      const before = page.nextCursor;
      if (typeof before !== "string" || !before.trim() || cursors.has(before)) break;
      cursors.add(before);
      try {
        const older = await listMessages(sessionId, { historyOnly: true, before });
        if (!isCurrent()) return firstPage;
        if (!older.items?.length && older.hasMore) break;
        page = older;
        items.push(...(page.items || []));
        remaining -= page.items?.length || 0;
      } catch {
        // A failed older page does not invalidate records already loaded.
        break;
      }
    }
    return { ...firstPage, items, hasMore: page.hasMore };
  },

  showRemoteMessages(data, isCurrent, pending = null, includeReturnGreeting = false) {
    const messages = remoteMessages(data);
    const greeting = data.greetingStatus;
    if (includeReturnGreeting && greeting?.code === "PROACTIVE_GREETING_FAILED" && greeting.greetingKind === "return") {
      messages.push(withTimeLabel({
        id: `local-return-greeting-${this.data.sessionId}`, role: "assistant",
        text: "嗨，又见面了。上次的话想接着聊吗？换个话题也行。",
        createdAt: nowIso()
      }));
    }
    if (pending && !messages.some((item) => item.id === pending.turnId)) {
      messages.push(withTimeLabel({ id: `local-${pending.turnId}`, role: "user", text: pending.content, createdAt: pending.createdAt }));
    }
    const sorted = sortByTime(messages);
    const scrollTarget = this.getInitialScrollTarget(sorted);
    this.setData({ messages: this.prepareMessagesForView(sorted), isEmpty: !sorted.length,
      historyNotice: this.getHistoryNotice(scrollTarget, data.hasMore),
      isGreetingLoading: false, showDefaultWelcome: !sorted.length && !isHistoryEntry(this.data), scrollTarget: "" }, () => {
      if (isCurrent() && scrollTarget) this.scrollToInitialTarget(scrollTarget);
    });
  },

  loadDueGreeting(authority, generation, revision) {
    const isCurrent = () => this.isCurrentAuthenticatedPageAuthority(authority) &&
      generation === this.loadGeneration && revision === this.messageRevision &&
      !readPendingChatTurn(pendingOwner(authority));
    if (!isCurrent()) return;
    this.setData({ isGreetingLoading: this.data.messages.length === 0 });
    listMessages(authority.sessionId).then((data) => {
      if (isCurrent()) this.showRemoteMessages(data, isCurrent, null, true);
    }).catch(() => {
      if (isCurrent()) this.setData({ isGreetingLoading: false });
    });
  },

  stopPendingPolling() {
    if (this.pendingPollTimer) clearTimeout(this.pendingPollTimer);
    this.pendingPollTimer = null;
  },

  schedulePendingPolling(authority) {
    this.stopPendingPolling();
    if (!this.isCurrentAuthenticatedPageAuthority(authority) || this.pendingPollAttempts >= PENDING_POLL_LIMIT) return;
    this.pendingPollTimer = setTimeout(() => {
      this.pendingPollTimer = null;
      if (!this.isCurrentAuthenticatedPageAuthority(authority)) return;
      this.pendingPollAttempts += 1;
      this.reconcilePendingTurn(authority);
    }, PENDING_POLL_INTERVAL_MS);
  },

  reconcilePendingTurn(authority = this.captureAuthenticatedPageAuthority()) {
    const pending = readPendingChatTurn(pendingOwner(authority));
    if (!pending || !this.isCurrentAuthenticatedPageAuthority(authority)) return Promise.resolve();
    // Single flight per page authority. An old finally cannot erase a newer query.
    if (this.pendingReadFlight && this.isCurrentAuthenticatedPageAuthority(this.pendingReadFlight.authority)) {
      return this.pendingReadFlight.promise;
    }
    this.stopPendingPolling();
    const loadGeneration = this.loadGeneration;
    const messageRevision = this.messageRevision;
    const isCurrentView = () => this.isCurrentAuthenticatedPageAuthority(authority) &&
      this.loadGeneration === loadGeneration && this.messageRevision === messageRevision;
    const isCurrent = () => {
      const current = readPendingChatTurn(pendingOwner(authority));
      return this.isCurrentAuthenticatedPageAuthority(authority) && current &&
        current.turnId === pending.turnId && current.sessionId === pending.sessionId;
    };
    this.setData({ hasPendingTurn: true, isReconcilingTurn: true });
    const flight = { authority, promise: null };
    flight.promise = listMessages(pending.sessionId, { historyOnly: true, turnId: pending.turnId }).then(async (firstPage) => {
      if (!isCurrent()) return;
      const sameSession = authority.sessionId === pending.sessionId;
      const data = sameSession && hasHistoryTarget(this.data)
        ? await this.readTargetHistory(pending.sessionId, firstPage, () => isCurrent() && isCurrentView())
        : firstPage;
      if (!isCurrent()) return;
      const result = data && data.turnResult;
      const terminal = result && result.turnId === pending.turnId && result.userMessage &&
        result.userMessage.id === pending.turnId &&
        (result.status === "committed" && result.assistantMessage && result.assistantMessage.content ||
          result.status === "failed" && result.systemMessage && result.systemMessage.content);
      // Keep the inspected history session visible when querying another session's pending turn.
      if (sameSession && isCurrentView()) {
        this.showRemoteMessages(data, terminal ? isCurrentView : isCurrent, terminal ? null : pending);
      }
      if (terminal) {
        clearPendingChatTurn(pending);
        this.setData({ hasPendingTurn: false, isReconcilingTurn: false, isSending: false, isTyping: false,
          isGreetingLoading: false, replyStatusText: authority.sessionId === pending.sessionId ? "" : "上一条消息的结果已确认。" });
      } else {
        this.setData({ isReconcilingTurn: false, isGreetingLoading: false, replyStatusText: "发送状态暂时无法确认，请稍后查询结果。" });
        this.schedulePendingPolling(authority);
      }
    }).catch(() => {
      if (!isCurrent()) return;
      this.setData({ isReconcilingTurn: false, isGreetingLoading: false, replyStatusText: "发送状态暂时无法确认，请稍后查询结果。" });
      this.schedulePendingPolling(authority);
    }).finally(() => { if (this.pendingReadFlight === flight) this.pendingReadFlight = null; });
    this.pendingReadFlight = flight;
    return flight.promise;
  },

  checkPendingTurn() {
    if (this.data.isReconcilingTurn || this.data.isSending) return;
    this.pendingPollAttempts = 0;
    this.reconcilePendingTurn();
  },

  loadLocalMessages() {
    const isCurrent = this.captureViewGuard();
    const messages = sortByTime(readChatMessages().map(withTimeLabel));
    const scrollTarget = this.getInitialScrollTarget(messages);
    this.setData({
      messages: this.prepareMessagesForView(messages),
      isEmpty: messages.length === 0,
      historyNotice: this.getHistoryNotice(scrollTarget),
      isGreetingLoading: false,
      showDefaultWelcome: false,
      scrollTarget: ""
    }, () => {
      if (isCurrent() && scrollTarget) this.scrollToInitialTarget(scrollTarget);
    });
    if (messages.length === 0 && !isHistoryEntry(this.data)) this.loadInitialGuestGreeting();
  },

  loadInitialGuestGreeting() {
    if (isHistoryEntry(this.data) || this.guestGreetingPending || readChatMessages().length > 0) return;
    const authority = this.captureGuestPageAuthority();
    const requestId = ++this.guestGreetingRequestId;
    const isCurrent = () => requestId === this.guestGreetingRequestId && this.isCurrentGuestPageAuthority(authority);
    this.guestGreetingPending = true;
    getGuestGreeting({
      kind: "initial",
      recentMessages: [],
      recentGreetings: [],
      authority: authority.session,
      isCurrent
    })
      .then((data) => {
        if (!isCurrent() || readChatMessages().length > 0) return;
        const assistant = data && data.assistantMessage;
        if (!assistant?.id || typeof assistant.content !== "string" || !assistant.content.trim()) {
          throw new Error("开场问候暂时没有生成");
        }
        const greeting = {
          id: assistant.id,
          role: "assistant",
          text: assistant.content,
          createdAt: assistant.createdAt || nowIso(),
          promptVersion: assistant.promptVersion || null,
          interactionMoveEnvelope: assistant.interactionMoveEnvelope || null
        };
        writeChatMessages([greeting]);
        this.setData({
          messages: this.prepareMessagesForView([withTimeLabel({ ...greeting, isOpeningGreeting: true })]),
          isEmpty: false,
          isGreetingLoading: false,
          showDefaultWelcome: false,
          scrollTarget: ""
        }, () => { if (isCurrent()) this.scrollToInitialTarget("chat-bottom"); });
      })
      .catch(() => {
        if (isCurrent() && this.data.isEmpty) this.setData({ showDefaultWelcome: true });
      })
      .finally(() => {
        if (requestId === this.guestGreetingRequestId) this.guestGreetingPending = false;
      });
  },

  scrollToInitialTarget(target) {
    if ((this.data.targetDate || this.data.targetMessageId) && target !== "chat-bottom") {
      this.scrollTargetToPosition(target);
      return;
    }
    this.scrollTo(target);
  },

  prepareMessagesForView(messages) {
    const targetMessageId = this.data.targetMessageId;
    const query = this.data.searchQuery;
    const isOrdinaryEntry = !isHistoryEntry(this.data);
    return applyTimeDividers(messages).map((message, index) => ({
      ...message,
      showOpeningInvitation: isOrdinaryEntry && index === 0 &&
        (message.isOpeningGreeting === true || isProactiveGreeting(message)) &&
        typeof message.text === "string" && Boolean(message.text.trim()) &&
        !message.text.includes(OPENING_INVITATION),
      isSelectedTarget: Boolean(targetMessageId) && message.id === targetMessageId,
      parts: targetMessageId && message.id === targetMessageId
        ? splitTextByQuery(message.text, query)
        : [{ text: message.text, highlight: false }]
    }));
  },

  clearAssistantTypingTimers() {
    (this.typingTimers || []).forEach((timer) => clearTimeout(timer));
    this.typingTimers = [];
  },

  pushAssistantTypingFrame(message, text, done = false, isCurrent = () => true) {
    if (!isCurrent()) return;
    const timing = this._localReplyTiming;
    const nextMessages = this.data.messages.map((item) => {
      if (item.id !== message.id) return item;
      return withTimeLabel({
        ...message,
        text
      });
    });

    this.setData({
      messages: this.prepareMessagesForView(nextMessages),
      isTyping: !done && !text,
      isSending: !done,
      scrollTarget: ""
    }, () => {
      if (!isCurrent()) return;
      if (text) this.markReplyTiming("firstRenderedMs", timing);
      if (done && text) this.markReplyTiming("fullRenderedMs", timing);
      this.scrollTo("chat-bottom");
    });
  },

  animateAssistantMessage(message, onComplete, isCurrent = this.captureViewGuard(), deadline = Infinity) {
    if (!isCurrent()) return;
    this.clearAssistantTypingTimers();
    const chunks = splitTypingChunks(message.text);
    let text = "";

    if (!chunks.length) {
      this.pushAssistantTypingFrame(message, "", true, isCurrent);
      if (onComplete) onComplete();
      return;
    }

    if (Date.now() + (chunks.length - 1) * ASSISTANT_TYPING_INTERVAL_MS >= deadline) {
      this.pushAssistantTypingFrame(message, message.text, true, isCurrent);
      if (onComplete) onComplete();
      return;
    }

    chunks.forEach((chunk, index) => {
      const showChunk = () => {
        if (!isCurrent()) return;
        if (Date.now() >= deadline) {
          this.clearAssistantTypingTimers();
          this.pushAssistantTypingFrame(message, message.text, true, isCurrent);
          if (onComplete) onComplete();
          return;
        }
        text += chunk;
        const done = index === chunks.length - 1;
        this.pushAssistantTypingFrame(message, text, done, isCurrent);
        if (done && onComplete) onComplete();
      };
      // Preserve the established typing cadence, without delaying the first
      // reviewed chunk after the complete API response has arrived.
      if (index === 0) showChunk();
      else this.typingTimers.push(setTimeout(showChunk, index * ASSISTANT_TYPING_INTERVAL_MS));
    });
  },

  getInitialScrollTarget(messages) {
    const targetMessageId = this.data.targetMessageId;
    if (targetMessageId) {
      return messages.some((message) => message.id === targetMessageId) ? `msg-${targetMessageId}` : "";
    }

    const targetDate = this.data.targetDate;
    if (targetDate) {
      const firstMessageOfDay = messages.find((message) => dateKey(new Date(message.createdAt)) === targetDate);
      if (firstMessageOfDay) return `msg-${firstMessageOfDay.id}`;
    }

    return hasHistoryTarget(this.data) ? "" : "chat-bottom";
  },

  getHistoryNotice(scrollTarget, hasMore) {
    if (scrollTarget) return "";
    if (hasMore) return "暂时没能定位到这段聊天，可以返回后再试。";
    return this.data.targetMessageId ? "没有找到这条聊天记录。" : "没有找到这一天的聊天记录。";
  },

  onMessagesScroll(event) {
    this.setData({ currentScrollTop: event.detail.scrollTop || 0 });
  },

  scrollTo(target) {
    if (!target || this.data.messages.length === 0) return;
    const isCurrent = this.captureViewGuard();
    if (target === "chat-bottom") {
      [80, 260, 650, 1100].forEach((delay, index) => {
        setTimeout(() => {
          if (!isCurrent()) return;
          this.setData({
            scrollTarget: "",
            scrollTop: 1000000 + index
          });
        }, delay);
      });
      return;
    }

    wx.nextTick(() => {
      if (!isCurrent()) return;
      setTimeout(() => {
        if (!isCurrent()) return;
        this.setData({
          scrollTop: 0,
          scrollTarget: target
        });
      }, 80);
      setTimeout(() => {
        if (!isCurrent()) return;
        this.setData({
          scrollTop: 0,
          scrollTarget: ""
        }, () => {
          if (isCurrent()) this.setData({ scrollTarget: target });
        });
      }, 260);
      setTimeout(() => {
        if (!isCurrent()) return;
        this.setData({
          scrollTop: 0,
          scrollTarget: ""
        }, () => {
          if (isCurrent()) this.setData({ scrollTarget: target });
        });
      }, 650);
    });
  },

  scrollTargetToPosition(target) {
    const isCurrent = this.captureViewGuard();
    wx.nextTick(() => {
      if (!isCurrent()) return;
      setTimeout(() => {
        if (!isCurrent()) return;
        this.setData({ scrollTarget: "", scrollTop: 0 });
      }, 80);

      [260, 560, 980].forEach((delay) => {
        setTimeout(() => {
          if (!isCurrent()) return;
          const query = wx.createSelectorQuery().in(this);
          query.select(".messages").boundingClientRect();
          query.select(".messages-content").boundingClientRect();
          query.select(`#${target}`).boundingClientRect();
          query.exec((rects) => {
            if (!isCurrent()) return;
            const containerRect = rects && rects[0];
            const contentRect = rects && rects[1];
            const messageRect = rects && rects[2];
            if (!containerRect || !contentRect || !messageRect) {
              return;
            }

            const targetTop = Math.max(
              0,
              this.data.currentScrollTop + messageRect.top - containerRect.top
            );
            const maxTop = Math.max(0, contentRect.height - containerRect.height);
            const nextTop = Math.min(targetTop, maxTop);
            this.setData({
              scrollTarget: "",
              scrollTop: nextTop
            });
          });
        }, delay);
      });
    });
  },

  goBack() {
    returnToPage("/pages/home/home", { reset: true });
  },

  toggleMenu() {
    this.setData({ isMenuOpen: !this.data.isMenuOpen });
  },

  goCalendar() {
    this.setData({ isMenuOpen: false });
    this.openMenuPage("/pages/chat-calendar/chat-calendar");
  },

  goSearch() {
    this.setData({ isMenuOpen: false });
    this.openMenuPage("/pages/chat-search/chat-search");
  },

  openMenuPage(url) {
    wx.navigateTo({
      url,
      fail: () => {
        wx.redirectTo({ url });
      }
    });
  },

  onInput(event) {
    const input = event.detail.value;
    this.setData({ input, canSend: input.trim().length > 0 });
  },

  refocusInput() {
    const isCurrent = this.captureViewGuard();
    this.setData({ inputFocus: false }, () => {
      setTimeout(() => {
        if (isCurrent()) this.setData({ inputFocus: true });
      }, 40);
    });
  },

  beginReplyTiming() {
    this._localReplyTiming = null;
    try {
      if (typeof isTrialDelivery !== "function" || !isTrialDelivery()) return;
      this._localReplyTiming = localReplyTiming.create();
      this.setData({ replyTimingLabel: localReplyTiming.label(this._localReplyTiming) });
    } catch (_) { this._localReplyTiming = null; }
  },
  markReplyTiming(stage, expected = this._localReplyTiming) {
    if (!expected || expected !== this._localReplyTiming) return;
    try {
      if (localReplyTiming.mark(expected, stage)) this.setData({ replyTimingLabel: localReplyTiming.label(expected) });
    } catch (_) { /* Diagnostics never alter chat outcome. */ }
  },
  stopReplyTiming() {
    if (!this._localReplyTiming) return;
    this._localReplyTiming = null;
    try { this.setData({ replyTimingLabel: `${this.data.replyTimingLabel} · 本次未完成` }); } catch (_) {}
  },

  sendMessage(event = {}) {
    const text = (this.data.input || event.detail && event.detail.value || "").trim();
    if (!text || this.data.isSending) return;
    if (this.data.hasPendingTurn) { this.checkPendingTurn(); return; }
    if (this.data.isGreetingLoading) {
      wx.showToast({ title: "聊天正在准备，请稍等一下", icon: "none" });
      return;
    }
    if (text.length > 500) {
      wx.showToast({ title: "内容太长了", icon: "none" });
      return;
    }

    if (this.data.dataMode === "authenticated") {
      this.beginReplyTiming();
      this.sendRemoteMessage(text);
      return;
    }

    if (this.data.dataMode === "guest") {
      this.beginReplyTiming();
      this.sendLocalMessage(text);
      return;
    }

    wx.showToast({ title: "请先登录或使用游客模式", icon: "none" });
  },

  sendRemoteMessage(text) {
    if (this.data.isSending || getDataMode() !== "authenticated") return;
    const authority = this.captureAuthenticatedPageAuthority();
    const isCurrent = () => this.isCurrentAuthenticatedPageAuthority(authority);
    if (!isCurrent() || readPendingChatTurn(pendingOwner(authority))) return;
    const deadline = Date.now() + CHAT_REPLY_WAIT_MS;
    this.messageRevision += 1;
    this.pendingPollAttempts = 0;
    let pending = null;
    const turnId = createClientTurnId();
    const optimisticId = `local-${turnId}`;
    const optimisticUserMessage = withTimeLabel({
      id: optimisticId,
      role: "user",
      text,
      createdAt: nowIso()
    });
    this.setData({
      input: "",
      canSend: false,
      isSending: true,
      isTyping: true,
      replyStatusText: "",
      messages: this.prepareMessagesForView(this.data.messages.concat(optimisticUserMessage)),
      isEmpty: false,
      scrollTarget: ""
    }, () => { if (isCurrent()) this.scrollTo("chat-bottom"); });
    this.refocusInput();
    waitForChatReply(deadline, async () => {
      const session = await this.ensureAuthenticatedSession(authority);
      if (!isCurrent()) throw staleChatAuthority();
      remainingChatWait(deadline);
      pending = writePendingChatTurn({ owner: pendingOwner(authority), sessionId: session.id, turnId, content: text, createdAt: optimisticUserMessage.createdAt });
      const timeout = deadline - Date.now();
      if (timeout <= 0) {
        clearPendingChatTurn(pending);
        pending = null;
        throw chatWaitExpired();
      }
      const response = postMessage(session.id, text, turnId, timeout);
      this.setData({ hasPendingTurn: true });
      return response;
    })
      .then((data) => {
        if (!isCurrent()) return;
        this.markReplyTiming("responseMs");
        if (!data || !data.userMessage) {
          throw new Error("invalid_chat_response");
        }
        const userMessage = withTimeLabel({
          id: data.userMessage.id,
          role: "user",
          text: data.userMessage.content,
          createdAt: data.userMessage.createdAt
        });
        const reconciled = this.data.messages.map((message) =>
          message.id === optimisticId ? userMessage : message
        );
        if (data.userMessage.id !== turnId) throw new Error("invalid_turn_response");
        if (data.status === "failed") {
          this.stopReplyTiming();
          const persistedStatus = systemMessageForView(data.systemMessage);
          const durableMessages = persistedStatus
            ? reconciled.filter((message) => message.id !== persistedStatus.id).concat(persistedStatus)
            : reconciled;
          clearPendingChatTurn(pending);
          this.setData({
            hasPendingTurn: false,
            messages: this.prepareMessagesForView(sortByTime(durableMessages)),
            isSending: false,
            isTyping: false,
            replyStatusText: persistedStatus ? "" : safeReplyFailureText(data),
            scrollTarget: ""
          }, () => { if (isCurrent()) this.scrollTo("chat-bottom"); });
          return;
        }
        if (data.status !== "committed" || !data.assistantMessage || !data.assistantMessage.id || !data.assistantMessage.content) {
          throw new Error("invalid_chat_response");
        }
        clearPendingChatTurn(pending);
        this.setData({ hasPendingTurn: false });
        const assistantMessage = {
          id: data.assistantMessage.id,
          role: "assistant",
          text: data.assistantMessage.content,
          createdAt: data.assistantMessage.createdAt || nowIso(),
          ...(hasRecoveryApology(data.assistantMessage) ? { showRecoveryApology: true } : {})
        };
        const assistantPlaceholder = withTimeLabel({
          ...assistantMessage,
          text: ""
        });
        const nextMessages = reconciled.concat(assistantPlaceholder);
        this.setData({
          messages: this.prepareMessagesForView(nextMessages),
          isEmpty: false,
          replyStatusText: "",
          scrollTarget: ""
        }, () => {
          if (!isCurrent()) return;
          this.scrollTo("chat-bottom");
          this.animateAssistantMessage(assistantMessage, null, isCurrent, deadline);
        });
      })
      .catch(() => {
        if (!isCurrent()) return;
        this.stopReplyTiming();
        const message = pending ? "发送状态暂时无法确认，请稍后查询结果。" : "消息尚未发送，请稍后再试。";
        if (pending) this.schedulePendingPolling(authority);
        else this.setData({ input: text, canSend: true, hasPendingTurn: false,
          messages: this.prepareMessagesForView(this.data.messages.filter((item) => item.id !== optimisticId)) });
        this.setData({ isSending: false, isTyping: false, replyStatusText: message });
        this.refocusInput();
        wx.showToast({ title: message, icon: "none" });
      })
  },

  sendLocalMessage(text) {
    if (this.data.isSending || getDataMode() !== "guest") return;
    this.guestGreetingRequestId += 1;
    this.guestGreetingPending = false;
    const deadline = Date.now() + CHAT_REPLY_WAIT_MS;
    const authority = this.captureGuestPageAuthority();
    const isCurrent = () => this.isCurrentGuestPageAuthority(authority);
    const turnId = createGuestTurnId();
    const userMessage = {
      id: `u_${turnId}`,
      role: "user",
      text,
      createdAt: nowIso()
    };
    const nextMessages = sortByTime([...readChatMessages(), userMessage]);
    writeChatMessages(nextMessages);
    this.setData({
      input: "",
      canSend: false,
      isSending: true,
      isTyping: true,
      replyStatusText: "",
      messages: this.prepareMessagesForView(nextMessages.map(withTimeLabel)),
      isEmpty: false,
      scrollTarget: ""
    }, () => {
      if (!isCurrent()) return;
      this.scrollTo("chat-bottom");
      this.refocusInput();
    });

    waitForChatReply(deadline, () => postGuestMessage({
      content: text,
      turnId,
      authority: authority.session,
      isCurrent,
      deadline,
      recentMessages: nextMessages.slice(0, -1).slice(-24).map((message) => ({
        id: message.id,
        role: message.role,
        content: message.text,
        createdAt: message.createdAt,
        promptVersion: message.promptVersion || null,
        interactionMoveEnvelope: message.interactionMoveEnvelope || null
      })).filter((message) => message.role !== "system")
    }))
      .then((data) => {
        if (!isCurrent()) return;
        this.markReplyTiming("responseMs");
        if (data.status === "failed") {
          this.stopReplyTiming();
          const systemMessage = systemMessageForView(data.systemMessage);
          if (!systemMessage) {
            this.setData({ isSending: false, isTyping: false });
            showChatNotice("回复提示", safeReplyFailureText(data));
            return;
          }
          const failedMessages = sortByTime([
            ...readChatMessages().filter((message) => message.id !== systemMessage.id),
            systemMessage
          ]);
          writeChatMessages(failedMessages);
          this.setData({
            messages: this.prepareMessagesForView(failedMessages.map(withTimeLabel)),
            isEmpty: false,
            isSending: false,
            isTyping: false,
            replyStatusText: "",
            scrollTarget: ""
          }, () => { if (isCurrent()) this.scrollTo("chat-bottom"); });
          return;
        }
        if (!data.assistantMessage || !data.assistantMessage.content) {
          throw new Error("这次回复没能生成，请重试");
        }
        const reply = {
          id: data.assistantMessage.id,
          role: "assistant",
          text: data.assistantMessage.content,
          createdAt: data.assistantMessage.createdAt || nowIso(),
          ...(hasRecoveryApology(data.assistantMessage) ? { showRecoveryApology: true } : {}),
          promptVersion: data.assistantMessage.promptVersion || null,
          interactionMoveEnvelope: data.assistantMessage.interactionMoveEnvelope || null
        };
        const finalMessages = sortByTime([...readChatMessages(), reply]);
        writeChatMessages(finalMessages);
        const assistantPlaceholder = withTimeLabel({ ...reply, text: "" });
        const visibleMessages = sortByTime([
          ...finalMessages.filter((message) => message.id !== reply.id),
          assistantPlaceholder
        ]);
        this.setData({
          messages: this.prepareMessagesForView(visibleMessages.map(withTimeLabel)),
          isEmpty: false,
          replyStatusText: "",
          scrollTarget: ""
        }, () => {
          if (!isCurrent()) return;
          this.scrollTo("chat-bottom");
          this.animateAssistantMessage(reply, null, isCurrent, deadline);
        });
      })
      .catch((error) => {
        if (!isCurrent()) return;
        this.stopReplyTiming();
        if (error?.code === "CHAT_REPLY_WAIT_EXPIRED" || error?.details?.reason === "GUEST_EXECUTION_UNKNOWN") {
          this.setData({ isSending: false, isTyping: false, replyStatusText: "你刚才写的话还在，发送结果暂时无法确认。" });
          this.refocusInput();
          return;
        }
        this.setData({ isSending: false, isTyping: false });
        if (error?.details?.reason === "GUEST_API_UNCONFIGURED") {
          showChatNotice("聊天服务未连接", "这条消息没有发给小慢。连接聊天服务后可以再试。");
          return;
        }
        showChatNotice("这次回复没能生成", "你刚才发的话还在，可以稍后再试。");
      });
  }
});
