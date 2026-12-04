const { isOwnerPreview } = require("../../utils/owner-preview");
const { downloadNoteMedia, discardTempMedia } = require("../../utils/note-media");
const { captureIdentityAuthority, isCurrentIdentityAuthority } = require("../../utils/auth");
const { readNotes, deleteGuestNote, updateNote: updateLocalNote } = require("../../utils/local-data");
const { getSavedNoteMood } = require("../../utils/note-mood");
const { getNote, updateNote, deleteNote } = require("../../api/notes");
const { getSafeLayout } = require("../../utils/layout");

const IDENTITY_CHANGED = "身份已变化，请返回后重新打开小记。";

const asMediaItems = (items = []) => {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (typeof item === "string") return { url: item };
      if (!item || typeof item !== "object") return null;
      const url = item.url || item.src || item.path || item.fileUrl;
      return url ? { ...item, url } : null;
    })
    .filter(Boolean);
};

const mediaFrom = (note, keys) => {
  for (const key of keys) {
    const media = asMediaItems(note[key]);
    if (media.length) return media.slice(0, 9);
  }
  return [];
};

const imageGridClass = (count) => {
  if (count <= 1) return "media-grid-one";
  if (count === 2) return "media-grid-two";
  if (count === 4) return "media-grid-four";
  return "media-grid-nine";
};

const normalizeRemoteNote = (note) => ({
  id: note.id,
  content: note.content || "",
  dateKey: note.dateKey || (/^\d{4}-\d{2}-\d{2}$/.test(note.recordDate || "") ? note.recordDate : ""),
  dateLabel: note.dateLabel || note.recordDate || note.createdAt,
  mood: getSavedNoteMood(note.moodName, note.moodIcon) || note.mood || null,
  images: mediaFrom(note, ["mediaUrls", "images", "imageUrls", "photos", "mediaImages"]),
  videos: []
});

const normalizeLocalNote = (note) => ({
  ...note,
  content: note.content || "",
  images: mediaFrom(note, ["images", "imageUrls", "photos", "mediaImages"]),
  videos: []
});

const withViewFlags = (note) => ({
  ...note,
  imageCount: note.images ? note.images.length : 0,
  imageGridClass: imageGridClass(note.images ? note.images.length : 0),
  hasText: Boolean((note.content || "").trim()),
  hasImages: Boolean(note.images && note.images.length),
  hasVideos: false,
  hasMood: Boolean(note.mood && note.mood.name)
});

Page({
  data: {
    note: null,
    backTop: 54,
    isMenuOpen: false,
    isDeleting: false,
    isEditing: false,
    isUpdating: false,
    editContent: "",
    statusText: "",
    mediaError: ""
  },

  onLoad(options) {
    this.noteId = options.id || "";
    this.returnDate = options.date || "";
    this.detailIdentity = captureIdentityAuthority();
    this.updateSafeLayout();
    if (!isOwnerPreview()) this.loadNote();
  },

  onShow() {
    const wasHidden = this.detailHidden;
    this.detailHidden = false;
    if (this.ensureDetailIdentity() && (wasHidden || isOwnerPreview())) this.loadNote();
  },

  onHide() {
    this.detailHidden = true;
    const mutationPending = this.data.isUpdating || this.data.isDeleting;
    if (!mutationPending) this.mediaGeneration = (this.mediaGeneration || 0) + 1;
    this.setData({ isMenuOpen: false,
      ...(isOwnerPreview() && !mutationPending ? { note: null, mediaError: "" } : {}) });
  },

  onUnload() {
    this.detailHidden = true;
    this.mediaGeneration = (this.mediaGeneration || 0) + 1;
    this.releaseMedia();
  },

  ensureDetailIdentity() {
    if (isCurrentIdentityAuthority(this.detailIdentity)) return true;
    this.mediaGeneration = (this.mediaGeneration || 0) + 1;
    this.releaseMedia();
    this.setData({ note: null, editContent: "", isEditing: false, isUpdating: false, isDeleting: false,
      isMenuOpen: false, mediaError: "", statusText: IDENTITY_CHANGED });
    return false;
  },

  isCurrentDetailSession(generation) {
    return generation === this.mediaGeneration && this.ensureDetailIdentity();
  },

  isCurrentDetail(generation = this.mediaGeneration) {
    return !this.detailHidden && this.isCurrentDetailSession(generation);
  },

  releaseMedia() {
    (this.mediaPaths || []).forEach(discardTempMedia);
    this.mediaPaths = [];
  },

  async prepareNoteMedia(note, authority, generation) {
    if (!isOwnerPreview()) return note;
    const images = await Promise.all(note.images.map(async (item) => {
      try {
        const url = await downloadNoteMedia(item.url, authority);
        if (generation !== this.mediaGeneration || !isCurrentIdentityAuthority(this.detailIdentity)) {
          discardTempMedia(url);
          return { ...item, url: "" };
        }
        this.mediaPaths.push(url);
        return { ...item, url };
      } catch (error) { return { ...item, url: "" }; }
    }));
    return { ...note, images };
  },

  updateSafeLayout() {
    const layout = getSafeLayout();
    this.setData({ backTop: layout.backTop });
  },

  loadNote() {
    if (!this.isCurrentDetail() || this.data.isUpdating || this.data.isDeleting) return;
    const { auth: authority, guest } = this.detailIdentity;
    const generation = (this.mediaGeneration || 0) + 1;
    this.mediaGeneration = generation;
    if (isOwnerPreview()) { this.releaseMedia(); this.setData({ note: null, mediaError: "" }); }
    if (!this.noteId) {
      this.setData({ note: null, statusText: "这条小记暂时找不到。" });
      return;
    }

    if (authority) {
      getNote(this.noteId)
        .then(async (remoteNote) => {
          if (!this.isCurrentDetail(generation)) return;
          const note = await this.prepareNoteMedia(withViewFlags(normalizeRemoteNote(remoteNote)), authority, generation);
          if (!this.isCurrentDetail(generation)) return;
          this.setData({ note, statusText: "", mediaError: note.images.some(item => !item.url) ? "部分图片加载失败，点击重试" : "" });
        })
        .catch((error) => {
          if (!this.isCurrentDetail(generation)) return;
          const message = error.message || "小记加载失败，请稍后再试";
          this.setData({ note: null, statusText: message });
          wx.showToast({ title: message, icon: "none" });
        });
      return;
    }

    if (guest) {
      this.loadLocal(this.noteId);
      return;
    }

    this.setData({
      note: null,
      statusText: "请先登录，或在首页选择游客模式。"
    });
  },

  loadLocal(id) {
    const notes = readNotes();
    const rawNote = notes.find((item) => item.id === id) || null;
    const note = rawNote ? withViewFlags(normalizeLocalNote(rawNote)) : null;
    this.setData({
      note,
      statusText: note ? "" : "这条小记暂时找不到。"
    });
  },

  getHistoryUrl() {
    const date = this.returnDate || (this.data.note && this.data.note.dateKey) || "";
    return date ? `/pages/note-history/note-history?date=${date}` : "/pages/note-history/note-history";
  },

  goBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack();
      return;
    }
    wx.redirectTo({ url: this.getHistoryUrl() });
  },

  goHistory() {
    wx.redirectTo({ url: this.getHistoryUrl() });
  },

  previewImage(event) {
    if (!this.isCurrentDetail()) return;
    const current = event.currentTarget.dataset.url;
    const urls = ((this.data.note && this.data.note.images) || [])
      .map((item) => item.url)
      .filter(Boolean);
    if (!current || !urls.includes(current)) return;
    wx.previewImage({
      current,
      urls
    });
  },

  toggleMenu() {
    if (!this.isCurrentDetail()) return;
    this.setData({ isMenuOpen: !this.data.isMenuOpen });
  },

  closeMenu() {
    if (this.isCurrentDetail()) this.setData({ isMenuOpen: false });
  },

  openWallpaper() {
    if (!this.isCurrentDetail() || !this.data.note || this.data.isUpdating || this.data.isDeleting) return;
    this.setData({ isMenuOpen: false });
    wx.navigateTo({ url: `/pages/note/note?wallpaperId=${encodeURIComponent(this.data.note.id)}` });
  },

  startEditing() {
    if (!this.isCurrentDetail() || !this.data.note || this.data.isUpdating || this.data.isDeleting) return;
    this.setData({ isMenuOpen: false, isEditing: true, editContent: this.data.note.content || "", statusText: "" });
  },

  cancelEditing() {
    if (this.isCurrentDetail() && !this.data.isUpdating) this.setData({ isEditing: false, editContent: "" });
  },

  onEditInput(event) {
    if (this.isCurrentDetail() && this.data.isEditing) this.setData({ editContent: event.detail.value });
  },

  saveEdit() {
    if (!this.isCurrentDetail() || !this.data.note || !this.data.isEditing || this.data.isUpdating || this.data.isDeleting) return;
    const content = this.data.editContent.trim();
    if (!content && !this.data.note.hasImages) { this.setData({ statusText: "小记内容不能为空。" }); return; }
    if (content === (this.data.note.content || "")) { this.setData({ isEditing: false, editContent: "" }); return; }
    const { auth: authority, guest } = this.detailIdentity;
    if (!authority && !guest) return;
    const generation = ++this.mediaGeneration;
    this.setData({ isUpdating: true, statusText: "" });
    const update = authority ? updateNote(this.data.note.id, content) : Promise.resolve(updateLocalNote(this.data.note.id, content));
    update.then(async (saved) => {
      if (!this.isCurrentDetailSession(generation)) return;
      if (!saved) throw new Error("小记不存在");
      const note = await this.prepareNoteMedia(withViewFlags(authority ? normalizeRemoteNote(saved) : normalizeLocalNote(saved)), authority, generation);
      if (!this.isCurrentDetailSession(generation)) return;
      this.setData({ note, isEditing: false, editContent: "", statusText: "", mediaError: note.images.some(item => !item.url) ? "部分图片加载失败，点击重试" : "" });
    }).catch((error) => {
      if (this.isCurrentDetailSession(generation)) this.setData({ statusText: error.message || "修改失败，请稍后再试" });
    }).finally(() => {
      if (this.isCurrentDetailSession(generation)) this.setData({ isUpdating: false });
    });
  },

  deleteCurrentNote() {
    if (!this.isCurrentDetail() || !this.data.note || this.data.isDeleting || this.data.isUpdating) return;
    const generation = this.mediaGeneration;

    wx.showModal({
      title: "删除小记",
      content: "删除后无法恢复，确定要删除这条小记吗？",
      confirmText: "删除",
      confirmColor: "#b2776c",
      cancelText: "取消",
      success: (result) => {
        if (!result.confirm || !this.isCurrentDetail(generation)) return;
        this.performDelete();
      }
    });
  },

  performDelete() {
    if (!this.isCurrentDetail() || !this.data.note || this.data.isDeleting || this.data.isUpdating) return;
    const { auth, guest } = this.detailIdentity;
    if (!auth && !guest) return;
    const noteId = this.data.note.id;
    const generation = ++this.mediaGeneration;
    this.setData({ isDeleting: true, isMenuOpen: false, statusText: "" });
    const remove = auth ? deleteNote(noteId) : Promise.resolve().then(() => {
      if (this.isCurrentDetailSession(generation)) deleteGuestNote(noteId);
    });

    remove.then(() => {
      if (!this.isCurrentDetailSession(generation)) return;
      if (this.detailHidden) {
        this.setData({ isDeleting: false, note: null, statusText: "已删除" });
        return;
      }
      wx.showToast({ title: "已删除", icon: "none" });
      setTimeout(() => {
        if (!this.isCurrentDetailSession(generation)) return;
        const fallback = this.getHistoryUrl();
        this.setData({ isDeleting: false, note: null });
        if (this.detailHidden) return;
        if (getCurrentPages().length > 1) wx.navigateBack();
        else wx.redirectTo({ url: fallback });
      }, 350);
    }).catch((error) => {
      if (!this.isCurrentDetailSession(generation)) return;
      const message = error.message || "删除失败，请稍后再试";
      if (!this.detailHidden) wx.showToast({ title: message, icon: "none" });
      this.setData({ isDeleting: false, statusText: message });
    });
  }
});
