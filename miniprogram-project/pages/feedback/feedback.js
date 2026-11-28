const { getSafeLayout } = require("../../utils/layout");
const { createFeedback } = require("../../api/feedback");

Page({
  data: {
    types: ["使用问题", "功能建议", "其他"],
    type: "使用问题",
    content: "",
    contentLength: 0,
    backTop: 54,
    isSubmitting: false,
    statusText: ""
  },

  onLoad() {
    const layout = getSafeLayout();
    this.setData({ backTop: layout.backTop });
  },

  onUnload() {
    this.unloaded = true;
  },

  chooseType(event) {
    const type = event.currentTarget.dataset.type;
    if (type !== this.data.type) this.draftRevision = (this.draftRevision || 0) + 1;
    this.setData({ type, statusText: "" });
  },

  onInput(event) {
    const content = event.detail.value;
    if (content !== this.data.content) this.draftRevision = (this.draftRevision || 0) + 1;
    this.setData({ content, contentLength: content.length, statusText: "" });
  },

  submit() {
    if (this.unloaded || this.data.isSubmitting) return;
    const content = this.data.content.trim();
    if (!content) {
      wx.showToast({ title: "先写一点反馈", icon: "none" });
      return;
    }
    const submittedRevision = this.draftRevision;
    this.setData({ isSubmitting: true, statusText: "正在提交..." });
    createFeedback({
      type: this.data.type,
      content
    })
      .then(() => {
        if (this.unloaded) return;
        wx.showToast({ title: "已收到", icon: "none" });
        if (submittedRevision === this.draftRevision) {
          this.setData({ content: "", contentLength: 0, statusText: "反馈已保存，我们会认真看。" });
        }
      })
      .catch((error) => {
        if (this.unloaded) return;
        const message = error.message || "提交失败，请稍后再试";
        this.setData({ statusText: message });
        wx.showToast({ title: message, icon: "none" });
      })
      .finally(() => {
        if (!this.unloaded) this.setData({ isSubmitting: false });
      });
  }
});
