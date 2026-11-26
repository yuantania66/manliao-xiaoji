const { formatDateLabel, createNote: createLocalNote, readNoteDraft, writeNoteDraft, clearNoteDraft, persistNoteDraftImages, removePersistedNoteImage } = require("../../utils/local-data");
const { getSafeLayout } = require("../../utils/layout");
const { getDataMode, getDataOwner, captureAuthAuthority, isCurrentAuthAuthority, isCurrentAuthFailure } = require("../../utils/auth");
const { createNote: createRemoteNote } = require("../../api/notes");
const { uploadNoteImagesWithCleanup, cleanupOrQueueNoteUploads, retryPendingNoteUploadCleanup } = require("../../api/uploads");
const { getApiBaseUrl } = require("../../config/api");

const prompts = [
  { title: "今天想记下什么？", lead: "开心的、不开心的，或者只是一件小事，\n都可以放在这里。" },
  { title: "此刻有什么经过你？", lead: "不用写得完整。\n有一点点痕迹，也已经很好。" },
  { title: "给今天留一句话。", lead: "轻轻写下来就好。\n它不需要被解释得很清楚。" },
  { title: "今天的心放在哪里？", lead: "可以是一阵天气，也可以是一件小事。\n慢慢放进这里。" }
];

const moods = [
  { name: "晴朗", desc: "轻松", icon: "sunny" },
  { name: "晴转多云", desc: "有点累", icon: "partly-cloudy" },
  { name: "多云", desc: "平静", icon: "cloudy" },
  { name: "阴天", desc: "压抑", icon: "overcast" },
  { name: "小雨", desc: "委屈", icon: "rain" },
  { name: "暴雨", desc: "崩溃", icon: "storm" },
  { name: "雾", desc: "迷茫", icon: "fog" },
  { name: "彩虹", desc: "释然", icon: "rainbow" },
  { name: "月夜", desc: "孤独", icon: "moon" }
];

const { cardData, cardMethods } = require("../../utils/note-card-presenter");
const { attachWallpaper } = require("../../utils/wallpaper-client");
const createRequestId = () => `mini-note-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const pick = (items) => items[Math.floor(Math.random() * items.length)];
const shanghaiDate = () => new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
const sameItems = (left, right) => Array.isArray(left) && left.length === right.length &&
  left.every((item, index) => item === right[index]);
const sameMood = (left, right) => left?.name === right?.name && left?.icon === right?.icon;
const noteImages = (items) => items.filter((item) => item.type === "image").map((item) => item.url);
const restorePendingSave = (draft, owner) => {
  const pending = draft?.pendingSave;
  const root = wx.env?.USER_DATA_PATH;
  const origin = getApiBaseUrl();
  if (!owner.startsWith("authenticated:") || !pending || pending.owner !== owner || pending.clientRequestId !== draft.clientRequestId ||
      typeof pending.content !== "string" || pending.content.length > 500 || typeof pending.recordDate !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(pending.recordDate) ||
      (pending.mood !== null && !moods.some((mood) => sameMood(mood, pending.mood))) ||
      !Array.isArray(pending.imagePaths) || !Array.isArray(pending.mediaUrls) || pending.mediaUrls.length > 9 ||
      pending.imagePaths.length !== pending.mediaUrls.length ||
      !pending.imagePaths.every((path) => root && typeof path === "string" && path.startsWith(`${root}/`)) ||
      !pending.mediaUrls.every((url) => origin && typeof url === "string" && url.startsWith(origin) &&
        /^\/api\/uploads\/notes\/[A-Za-z0-9_-]+(?:\?token=[A-Za-z0-9._~-]+)?$/.test(url.slice(origin.length)))) return null;
  return pending;
};
const pendingSaveText = "小记保存结果暂时无法确认，原内容还在。";

Page(attachWallpaper({
  data: {
    pageTop: 92,
    backTop: 54,
    actionTop: 98,
    actionRight: 132,
    panelTop: 154,
    todayLabel: "",
    prompt: prompts[0],
    content: "",
    contentLength: 0,
    hasContent: false,
    mediaItems: [],
    hasMedia: false,
    mediaCount: 0,
    moods,
    selectedMood: null,
    isMenuOpen: false,
    isMoodPickerOpen: false,
    isSlipOpen: false,
    isSaving: false,
    isSavingImage: false,
    dataMode: "none",
    statusText: "",
    slip: { quote: "", caption: "", shortCaption: "" },
    slipStyle: "",
    slipFeedback: "",
    regenerateRemaining: 0,
    regenerateText: "",
    clientRequestId: "",
    ...cardData
  },

  onLoad() {
    this.updateSafeLayout();
    this.setData({
      todayLabel: formatDateLabel(),
      prompt: pick(prompts)
    });
    this.loadOwnerDraft(getDataOwner());
  },

  onShow() {
    const owner = getDataOwner();
    const wasHidden = this.noteHidden;
    this.noteHidden = false;
    if (wasHidden || owner !== this.noteOwner) this.loadOwnerDraft(owner);
    const dataMode = getDataMode();
    if (dataMode === "authenticated") retryPendingNoteUploadCleanup().catch(() => undefined);
    this.setData({
      dataMode,
      statusText: dataMode === "guest"
        ? "游客模式，内容主要保存在本机。"
        : dataMode === "none" && this.data.hasContent
          ? "草稿已保存在本机，请重新登录后继续保存。"
          : this.pendingSave ? pendingSaveText : ""
    });
  },

  loadOwnerDraft(owner) {
    const draft = readNoteDraft(owner);
    const mediaItems = draft ? draft.mediaItems.slice(0, 9) : [];
    const content = draft ? draft.content : "";
    this.noteOwner = owner;
    this.noteDraftLoad = (this.noteDraftLoad || 0) + 1;
    this.draftCommitted = false;
    this.pendingSave = restorePendingSave(draft, owner);
    this.setData({
      content,
      contentLength: Array.from(content.trim()).length,
      mediaItems,
      mediaCount: mediaItems.length,
      hasMedia: mediaItems.length > 0,
      hasContent: Boolean(content.trim() || mediaItems.length || this.pendingSave),
      selectedMood: draft ? draft.selectedMood || null : null,
      clientRequestId: draft ? draft.clientRequestId : createRequestId(),
      isSaving: false
    });
  },

  isOwnerActive(owner = this.noteOwner) {
    return !this.unloaded && Boolean(owner) && owner === this.noteOwner && owner === getDataOwner();
  },

  goBack() {
    this.persistDraft();
    const fallback = () => wx.redirectTo({ url: "/pages/note-history/note-history" });
    if (getCurrentPages().length > 1) wx.navigateBack({ fail: fallback });
    else fallback();
  },

  updateSafeLayout() {
    const layout = getSafeLayout();
    this.setData({
      pageTop: layout.pageTop,
      backTop: layout.backTop,
      actionTop: layout.actionTop,
      actionRight: layout.actionRight,
      panelTop: layout.panelTop
    });
  },

  toggleMenu() {
    this.setData({ isMenuOpen: !this.data.isMenuOpen });
  },

  onInput(event) {
    this.draftCommitted = false;
    const content = event.detail.value;
    this.setData({
      content,
      contentLength: Array.from(content.trim()).length,
      hasContent: Boolean(content.trim() || this.data.mediaItems.length || this.pendingSave)
    });
    this.persistDraft();
  },

  persistDraft() {
    if (this.draftCommitted) return;
    const owner = this.noteOwner;
    if (this.noteHidden || !this.isOwnerActive(owner)) return;
    if (!this.data.hasContent && !this.pendingSave) return clearNoteDraft(owner);
    const stored = writeNoteDraft({ content: this.data.content, mediaItems: this.data.mediaItems, selectedMood: this.data.selectedMood, clientRequestId: this.data.clientRequestId, updatedAt: new Date().toISOString(), ...(this.pendingSave ? { pendingSave: this.pendingSave } : {}) }, owner);
    if (!stored) this.setData({ statusText: "草稿暂时无法保存在本机，请先复制重要内容。" });
    return stored;
  },

  onHide() { this.noteHidden = true; },

  onUnload() { this.noteHidden = true; this.unloaded = true; },

  chooseMedia() {
    const owner = this.noteOwner;
    if (!this.isOwnerActive(owner)) return;
    const remainingCount = 9 - this.data.mediaItems.length;
    if (remainingCount <= 0) {
      wx.showToast({ title: "图片最多 9 张", icon: "none" });
      return;
    }

    wx.chooseMedia({
      count: remainingCount,
      mediaType: ["image"],
      sourceType: ["album", "camera"],
      success: async (res) => {
        try {
          if (!this.isOwnerActive(owner)) throw new Error("身份已变化，请重新选择图片");
          const selected = (res.tempFiles || []).slice(0, remainingCount);
          const paths = await persistNoteDraftImages(selected.map((file) => file.tempFilePath), owner);
          if (!this.isOwnerActive(owner)) {
            paths.forEach(removePersistedNoteImage);
            return;
          }
          const mediaItems = [
          ...this.data.mediaItems,
          ...paths.map((filePath) => ({
            type: "image",
            url: filePath,
            thumbUrl: filePath,
            duration: 0
          }))
        ].slice(0, 9);
        this.setData({
          mediaItems,
          mediaCount: mediaItems.length,
          hasMedia: mediaItems.length > 0,
          hasContent: this.data.content.trim().length > 0 || mediaItems.length > 0
        });
          this.persistDraft();
        } catch (error) {
          wx.showToast({ title: error.message || "图片保存失败", icon: "none" });
        }
      },
      fail: (error) => {
        if (error && error.errMsg && error.errMsg.includes("cancel")) return;
        if (this.isOwnerActive(owner)) wx.showToast({ title: "图片选择失败", icon: "none" });
      }
    });
  },

  removeMedia(event) {
    if (!this.isOwnerActive()) return;
    this.draftCommitted = false;
    const index = event.currentTarget.dataset.index;
    removePersistedNoteImage(this.data.mediaItems[index] && this.data.mediaItems[index].url);
    const mediaItems = this.data.mediaItems.filter((_, itemIndex) => itemIndex !== index);
    this.setData({
      mediaItems,
      mediaCount: mediaItems.length,
      hasMedia: mediaItems.length > 0,
      hasContent: Boolean(this.data.content.trim() || mediaItems.length || this.pendingSave)
    });
    this.persistDraft();
  },

  openMoodPicker() {
    this.setData({ isMoodPickerOpen: true });
  },

  closeMoodPicker() {
    this.setData({ isMoodPickerOpen: false });
  },

  chooseMood(event) {
    this.draftCommitted = false;
    const selectedMood = moods[event.currentTarget.dataset.index];
    this.setData({ selectedMood, isMoodPickerOpen: false });
    this.persistDraft();
  },

  clearMood() {
    this.draftCommitted = false;
    this.setData({ selectedMood: null });
    this.persistDraft();
  },

  saveNote() {
    const content = this.data.content.trim();
    const replaying = Boolean(this.pendingSave);
    if ((!content && this.data.mediaItems.length === 0 && !replaying) || this.data.isSaving) return;

    if (content.length > 500 && !replaying) {
      wx.showToast({ title: "内容太长了", icon: "none" });
      return;
    }

    const owner = this.noteOwner;
    const dataMode = getDataMode();
    const authority = dataMode === "authenticated" ? captureAuthAuthority() : null;
    const draftLoad = this.noteDraftLoad;
    const isSaveView = () => !this.noteHidden && !this.unloaded && this.noteDraftLoad === draftLoad;
    const isSaveCurrent = () => isSaveView() && this.isOwnerActive(owner) &&
      (dataMode !== "authenticated" || isCurrentAuthAuthority(authority));
    const canFinishSave = (error) => isSaveView() && (isSaveCurrent() ||
      (this.noteOwner === owner && isCurrentAuthFailure(authority, error)));
    if (!isSaveView() || !this.isOwnerActive(owner)) {
      this.setData({ statusText: "身份已变化，请重新进入本页。" });
      return;
    }
    if (dataMode === "none") {
      wx.showToast({ title: "请先登录或使用游客模式", icon: "none" });
      this.setData({ statusText: "请先登录，或在首页选择游客模式。" });
      return;
    }

    const imagePaths = noteImages(this.data.mediaItems);
    const images = imagePaths.map((url) => ({ url }));
    const payload = { content, mood: this.data.selectedMood, images, videos: [] };
    let uploadedUrls = [];
    let submission = this.pendingSave;
    let posted = false;
    let committed = false;
    let failure = null;
    const clientRequestId = this.data.clientRequestId;
    const recordDate = shanghaiDate();
    const assertOwner = () => {
      if (!isSaveCurrent()) throw new Error("身份已变化，请重新进入本页");
    };
    const save = dataMode === "authenticated"
      ? Promise.resolve().then(async () => {
          assertOwner();
          if (!submission) {
            const items = await uploadNoteImagesWithCleanup(imagePaths, authority);
            uploadedUrls = items.map((item) => item.url);
            assertOwner();
            submission = { owner, content, mood: payload.mood, imagePaths, mediaUrls: uploadedUrls, clientRequestId, recordDate };
            this.pendingSave = submission;
            if (!this.persistDraft()) {
              this.pendingSave = null;
              throw new Error("草稿暂时无法保存在本机，请稍后再试。");
            }
          }
          assertOwner();
          posted = true;
          const saved = await createRemoteNote(submission);
          if (typeof saved?.id !== "string" || !saved.id || saved.content !== submission.content ||
              saved.recordDate !== submission.recordDate || !sameItems(saved.mediaUrls, submission.mediaUrls)) {
            throw new Error(pendingSaveText);
          }
          committed = true;
          assertOwner();
        })
      : Promise.resolve().then(() => {
          assertOwner();
          const saved = createLocalNote(payload, owner);
          if (!saved) throw new Error("小记无法保存在本机，请先复制重要内容");
          committed = true;
          assertOwner();
          return saved;
        });

    this.setData({
      isSaving: true,
      dataMode,
      statusText: dataMode === "authenticated" && images.length && !replaying ? "正在上传图片..." : ""
    });
    save
      .then(() => {
        if (!isSaveCurrent()) return;
        this.pendingSave = null;
        if (submission) {
          const currentPaths = noteImages(this.data.mediaItems);
          if (submission.content !== this.data.content.trim() || !sameMood(submission.mood, this.data.selectedMood) ||
              !sameItems(submission.imagePaths, currentPaths)) {
            this.setData({ clientRequestId: createRequestId(), hasContent: Boolean(this.data.content.trim() || currentPaths.length),
              statusText: "上一次保存已确认，这次改动仍保留在草稿中。" });
            this.persistDraft();
            return;
          }
          currentPaths.forEach(removePersistedNoteImage);
        }
        this.draftCommitted = true;
        clearNoteDraft(owner);
        this.setData({
          isSlipOpen: false,
          content: "",
          contentLength: 0,
          hasContent: false,
          mediaItems: [],
          mediaCount: 0,
          hasMedia: false,
          selectedMood: null,
          clientRequestId: createRequestId(),
          statusText: dataMode === "guest" ? "游客模式，内容主要保存在本机。" : ""
        });
        this.openSavedHistory();
      })
      .catch((error) => {
        failure = error;
        let rejected = false;
        if (!committed && posted && !replaying && error.statusCode === 400 && error.code === "VALIDATION_ERROR" &&
            isSaveCurrent() && this.pendingSave === submission) {
          this.pendingSave = null;
          rejected = this.persistDraft();
          if (!rejected) this.pendingSave = submission;
        }
        const cleanupUrls = posted ? (rejected ? submission.mediaUrls : []) : (uploadedUrls.length ? uploadedUrls : (error.uploadedUrls || []));
        if (cleanupUrls.length) cleanupOrQueueNoteUploads(cleanupUrls, authority).catch(() => undefined);
        if (!canFinishSave(error)) return;
        const message = posted && !rejected && error.statusCode !== 401 && error.statusCode !== 409
          ? pendingSaveText : error.message || "小记保存失败，请稍后再试";
        this.setData({ statusText: message, hasContent: Boolean(this.data.content.trim() || this.data.mediaItems.length || this.pendingSave) });
        wx.showToast({ title: message, icon: "none" });
      })
      .finally(() => {
        if (canFinishSave(failure)) this.setData({ isSaving: false });
      });
  },

  openSavedHistory() {
    const pages = getCurrentPages();
    // A late save must not replace a page the user opened while it was pending.
    if (pages[pages.length - 1] !== this) return;
    // Reuse the full history when it is already in the stack. A date-filtered
    // history may not contain today's new note, so replace the composer instead.
    let historyIndex = -1;
    for (let index = pages.length - 2; index >= 0; index -= 1) {
      const page = pages[index];
      if (page.route === "pages/note-history/note-history" && !(page.data && page.data.date)) {
        historyIndex = index;
        break;
      }
    }
    const fail = () => this.setData({ statusText: "已保存小记，暂时无法打开我的小记，请稍后重试。" });
    if (historyIndex >= 0) {
      pages[historyIndex].setData({ query: "" });
      wx.navigateBack({ delta: pages.length - 1 - historyIndex, fail });
    } else {
      wx.redirectTo({ url: "/pages/note-history/note-history", fail });
    }
  },

  ...cardMethods,
  closeSlip() { this.invalidateSlipShare(); this.setData({ isSlipOpen: false }); }
}));
