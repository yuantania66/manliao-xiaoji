const { returnToPage } = require("../../utils/navigation");
const { readChatMessages, dateKey } = require("../../utils/local-data");
const { getSafeLayout } = require("../../utils/layout");
const { captureIdentityAuthority, isCurrentIdentityAuthority, isCurrentAuthFailure } = require("../../utils/auth");
const { getCalendar } = require("../../api/calendar");

const SIGN_IN_TEXT = "请先登录，或在首页选择游客模式。";

const weeks = ["一", "二", "三", "四", "五", "六", "日"];

const pad = (value) => String(value).padStart(2, "0");

Page({
  data: {
    pageTop: 92,
    closeTop: 98,
    closeRight: 132,
    weeks,
    year: 0,
    month: 0,
    monthTitle: "",
    cells: [],
    calendarGeneration: 0,
    statusText: ""
  },

  closePage() {
    returnToPage("/pages/chat/chat");
  },

  onShow() {
    this.calendarVisible = true;
    this.updateSafeLayout();
    const now = new Date();
    this.loadCalendar(now.getFullYear(), now.getMonth());
  },

  onHide() {
    this.calendarVisible = false;
    this.setData({ cells: [], statusText: "" });
  },

  onUnload() {
    this.calendarVisible = false;
    this.calendarIdentity = null;
  },

  syncCalendarSession() {
    if (isCurrentIdentityAuthority(this.calendarIdentity)) return true;
    this.calendarIdentity = captureIdentityAuthority();
    this.calendarGeneration = (this.calendarGeneration || 0) + 1;
    this.buildCalendar(this.data.year, this.data.month, new Map());
    this.setData({ statusText: this.calendarIdentity?.auth || this.calendarIdentity?.guest ? "" : SIGN_IN_TEXT });
    return false;
  },

  loadCalendar(year, month) {
    if (!this.calendarVisible) return;
    const monthValue = `${year}-${pad(month + 1)}`;
    const generation = (this.calendarGeneration || 0) + 1;
    this.calendarGeneration = generation;
    this.calendarIdentity = captureIdentityAuthority();
    const { auth: authority, guest } = this.calendarIdentity || {};
    this.setData({ year, month, calendarGeneration: generation, statusText: "" });
    this.buildCalendar(year, month, new Map());

    if (authority) {
      getCalendar(monthValue)
        .then((data) => {
          if (!this.calendarVisible || !this.syncCalendarSession() || generation !== this.calendarGeneration) return;
          const activeDates = new Map(
            (data.days || [])
              .filter((day) => day.chatMessageCount > 0)
              .map((day) => [day.date, (day.chatSessionIds || [])[0] || ""])
          );
          this.buildCalendar(year, month, activeDates);
        })
        .catch((error) => {
          if (!this.calendarVisible) return;
          const isLatest = generation === this.calendarGeneration;
          const isSameSession = this.syncCalendarSession();
          if (!isLatest || (!isSameSession && !isCurrentAuthFailure(authority, error))) return;
          const message = error.message || "聊天日历加载失败，请稍后再试";
          this.setData({ statusText: message });
          wx.showToast({ title: message, icon: "none" });
        });
      return;
    }

    if (guest) {
      this.buildLocalCalendar(year, month);
      this.setData({ statusText: "游客模式，本地聊天日历不会同步。" });
      return;
    }

    this.setData({ statusText: SIGN_IN_TEXT });
  },

  prevMonth() {
    const current = new Date(this.data.year, this.data.month - 1, 1);
    this.loadCalendar(current.getFullYear(), current.getMonth());
  },

  nextMonth() {
    const current = new Date(this.data.year, this.data.month + 1, 1);
    this.loadCalendar(current.getFullYear(), current.getMonth());
  },

  openDate(event) {
    const { date, generation } = event.currentTarget.dataset;
    if (!this.calendarVisible || !this.syncCalendarSession() || Number(generation) !== this.calendarGeneration) return;
    const day = this.data.cells.find((item) => item.active && item.date === date);
    if (!day) return;
    wx.navigateTo({ url: `/pages/chat/chat?date=${encodeURIComponent(day.date)}&sessionId=${encodeURIComponent(day.sessionId)}` });
  },

  buildLocalCalendar(year, month) {
    const activeDates = new Map(readChatMessages().map((message) => [dateKey(new Date(message.createdAt)), ""]));
    this.buildCalendar(year, month, activeDates);
  },

  buildCalendar(year, month, activeDates) {
    const days = new Date(year, month + 1, 0).getDate();
    const first = new Date(year, month, 1).getDay();
    const blanks = first === 0 ? 6 : first - 1;
    const cells = [];
    for (let index = 0; index < blanks; index += 1) {
      cells.push({ key: `blank-${index}` });
    }
    for (let day = 1; day <= days; day += 1) {
      const date = `${year}-${pad(month + 1)}-${pad(day)}`;
      cells.push({
        key: date,
        day,
        date,
        sessionId: activeDates.get(date) || "",
        active: activeDates.has(date)
      });
    }
    this.setData({
      monthTitle: `${year} 年 ${month + 1} 月`,
      cells
    });
  },

  updateSafeLayout() {
    const layout = getSafeLayout();
    this.setData({
      pageTop: layout.pageTop,
      closeTop: layout.closeTop,
      closeRight: layout.closeRight
    });
  }
});
