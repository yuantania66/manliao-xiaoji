const { returnToPage } = require("../../utils/navigation");
const { readChatMessages } = require("../../utils/local-data");
const { getSafeLayout } = require("../../utils/layout");
const { captureIdentityAuthority, isCurrentIdentityAuthority, isCurrentAuthFailure } = require("../../utils/auth");
const { searchMessages } = require("../../api/chat");

const SIGN_IN_TEXT = "请先登录，或在首页选择游客模式。";

const formatTime = (value) => {
  const date = new Date(value);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

Page({
  data: {
    pageTop: 92,
    closeTop: 98,
    closeRight: 132,
    query: "",
    results: [],
    resultGeneration: 0,
    showEmpty: false,
    statusText: ""
  },

  closePage() {
    returnToPage("/pages/chat/chat");
  },

  onLoad() {
    this.updateSafeLayout();
  },

  onShow() {
    this.searchVisible = true;
    const query = this.hiddenQuery;
    this.hiddenQuery = "";
    if (this.syncSearchSession() && query) this.search(query);
  },

  onHide() {
    this.searchVisible = false;
    this.hiddenQuery = this.data.query;
    this.resetSearch();
  },

  onUnload() {
    this.searchVisible = false;
    this.hiddenQuery = "";
    this.searchIdentity = null;
  },

  updateSafeLayout() {
    const layout = getSafeLayout();
    this.setData({
      pageTop: layout.pageTop,
      closeTop: layout.closeTop,
      closeRight: layout.closeRight
    });
  },

  onInput(event) {
    if (!this.searchVisible || !this.syncSearchSession()) return;
    this.search(event.detail.value.trim());
  },

  resetSearch(statusText = "") {
    this.searchGeneration = (this.searchGeneration || 0) + 1;
    this.setData({ query: "", results: [], showEmpty: false, statusText });
  },

  syncSearchSession() {
    if (isCurrentIdentityAuthority(this.searchIdentity)) return true;
    this.searchIdentity = captureIdentityAuthority();
    this.resetSearch(this.searchIdentity?.auth || this.searchIdentity?.guest ? "" : SIGN_IN_TEXT);
    return false;
  },

  search(query) {
    const generation = (this.searchGeneration || 0) + 1;
    this.searchGeneration = generation;
    const { auth: authority, guest } = this.searchIdentity || {};
    this.setData({ query, results: [], resultGeneration: generation, showEmpty: false,
      statusText: query && !authority && !guest ? SIGN_IN_TEXT : "" });
    if (!query) return;

    if (authority) {
      searchMessages(query)
        .then((data) => {
          if (!this.searchVisible || !this.syncSearchSession() || generation !== this.searchGeneration) return;
          const results = (data.items || []).map((message) => ({
            id: message.id,
            sessionId: message.sessionId || "",
            text: message.content,
            timeLabel: formatTime(message.createdAt)
          }));
          this.setData({ results, showEmpty: results.length === 0, statusText: "" });
        })
        .catch((error) => {
          if (!this.searchVisible) return;
          const isLatest = generation === this.searchGeneration;
          const isSameSession = this.syncSearchSession();
          if (!isLatest || (!isSameSession && !isCurrentAuthFailure(authority, error))) return;
          const message = error.message || "搜索失败，请稍后再试";
          this.setData({ results: [], showEmpty: false, statusText: message });
          wx.showToast({ title: message, icon: "none" });
        });
      return;
    }

    if (guest) this.searchLocal(query);
  },

  searchLocal(query) {
    const results = query
      ? readChatMessages()
          .filter((message) => message.text.includes(query))
          .map((message) => ({ ...message, timeLabel: formatTime(message.createdAt) }))
      : [];
    this.setData({
      query,
      results,
      showEmpty: Boolean(query) && results.length === 0,
      statusText: "游客模式，只搜索本机聊天。"
    });
  },

  openResult(event) {
    const { id, generation } = event.currentTarget.dataset;
    const isCurrent = () => this.searchVisible && this.syncSearchSession() && Number(generation) === this.searchGeneration;
    if (!isCurrent()) return;
    const result = this.data.results.find((item) => item.id === id);
    if (!result) return;
    const { sessionId } = result;
    const params = [
      sessionId ? `sessionId=${encodeURIComponent(sessionId)}` : "",
      id ? `messageId=${encodeURIComponent(id)}` : "",
      this.data.query ? `query=${encodeURIComponent(this.data.query)}` : ""
    ].filter(Boolean).join("&");
    const url = `/pages/chat/chat${params ? `?${params}` : ""}`;
    wx.navigateTo({
      url,
      fail: () => {
        if (isCurrent()) wx.redirectTo({ url });
      }
    });
  }
});
