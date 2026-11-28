const { readNotes } = require("../../utils/local-data");
const { getSafeLayout } = require("../../utils/layout");
const { captureIdentityAuthority, isCurrentIdentityAuthority, isCurrentAuthFailure } = require("../../utils/auth");
const { getCalendar } = require("../../api/calendar");

const SIGN_IN_TEXT = "请先登录，或在首页选择游客模式。";

const weeks = ["一", "二", "三", "四", "五", "六", "日"];
const pad = (value) => String(value).padStart(2, "0");

// Match the note picker, including legacy Web icon names.
const moodNames = ["晴朗", "晴转多云", "多云", "阴天", "小雨", "暴雨", "雾", "彩虹", "月夜"];
const moodIndexes = { sunny: 0, sun: 0, "partly-cloudy": 1, sunCloud: 1,
  cloudy: 2, partly: 2, overcast: 3, cloud: 3, rain: 4, storm: 5, fog: 6, rainbow: 7, moon: 8 };
const hasMood = (mood) => Boolean(mood && (mood.name || mood.icon));
const getMoodIndex = (mood) => {
  if (!hasMood(mood)) return -1;
  if (Object.prototype.hasOwnProperty.call(moodIndexes, mood.icon)) return moodIndexes[mood.icon];
  return moodNames.indexOf(mood.name);
};

Page({
  data: {
    pageTop: 92,
    closeTop: 98,
    closeRight: 132,
    weeks,
    monthTitle: "",
    cells: [],
    calendarGeneration: 0,
    statusText: ""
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
    this.setData({ cells: [], statusText: this.calendarIdentity?.auth || this.calendarIdentity?.guest ? "" : SIGN_IN_TEXT });
    return false;
  },

  loadCalendar(year, month) {
    const monthValue = `${year}-${pad(month + 1)}`;
    const generation = (this.calendarGeneration || 0) + 1;
    this.calendarGeneration = generation;
    this.calendarIdentity = captureIdentityAuthority();
    const { auth: authority, guest } = this.calendarIdentity || {};
    this.setData({ calendarGeneration: generation, statusText: "" });
    this.buildCalendar(year, month, new Map());

    if (authority) {
      getCalendar(monthValue)
        .then((data) => {
          if (!this.calendarVisible || !this.syncCalendarSession() || generation !== this.calendarGeneration) return;
          const noteDays = new Map((data.days || []).filter((day) => day.noteCount > 0).map((day) => {
            // The server orders moods by createdAt ascending, as the Web calendar expects.
            const moods = (day.moods || []).filter(hasMood);
            return [day.date, moods[moods.length - 1] || null];
          }));
          this.buildCalendar(year, month, noteDays);
        })
        .catch((error) => {
          if (!this.calendarVisible) return;
          const isLatest = generation === this.calendarGeneration;
          const isSameSession = this.syncCalendarSession();
          if (!isLatest || (!isSameSession && !isCurrentAuthFailure(authority, error))) return;
          const message = error.message || "心情日历加载失败，请稍后再试";
          this.setData({ statusText: message });
          wx.showToast({ title: message, icon: "none" });
        });
      return;
    }

    if (guest) {
      this.buildLocalCalendar(year, month);
      this.setData({ statusText: "游客模式，本地小记日历不会同步。" });
      return;
    }

    this.setData({ statusText: SIGN_IN_TEXT });
  },

  openDate(event) {
    const { date, generation } = event.currentTarget.dataset;
    if (!this.calendarVisible || !this.syncCalendarSession() || Number(generation) !== this.calendarGeneration) return;
    const day = this.data.cells.find((item) => item.active && item.date === date);
    if (!day) return;
    wx.navigateTo({ url: `/pages/note-history/note-history?date=${encodeURIComponent(day.date)}` });
  },

  buildLocalCalendar(year, month) {
    const noteDays = new Map();
    // Local storage is newest-first. Reverse a copy, then order by creation time.
    // A later note without a mood does not erase the latest recorded mood (Web behavior).
    const notes = readNotes().slice().reverse().sort((a, b) =>
      (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
    notes.forEach((note) => {
      if (!noteDays.has(note.dateKey)) noteDays.set(note.dateKey, null);
      if (hasMood(note.mood)) noteDays.set(note.dateKey, note.mood);
    });
    this.buildCalendar(year, month, noteDays);
  },

  buildCalendar(year, month, noteDays) {
    const days = new Date(year, month + 1, 0).getDate();
    const first = new Date(year, month, 1).getDay();
    const blanks = first === 0 ? 6 : first - 1;
    const now = new Date();
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const cells = [];
    for (let index = 0; index < blanks; index += 1) cells.push({ key: `blank-${index}` });
    for (let day = 1; day <= days; day += 1) {
      const date = `${year}-${pad(month + 1)}-${pad(day)}`;
      const mood = noteDays.get(date) || null;
      cells.push({ key: date, day, date, isToday: date === today, active: noteDays.has(date), mood,
        moodIndex: getMoodIndex(mood), moodLabel: mood && mood.name ? mood.name : "小记" });
    }
    this.setData({ monthTitle: `${year} 年 ${month + 1} 月`, cells });
  },

  closeCalendar() {
    const fallback = () => wx.redirectTo({ url: "/pages/note-history/note-history" });
    if (getCurrentPages().length > 1) wx.navigateBack({ fail: fallback });
    else fallback();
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
