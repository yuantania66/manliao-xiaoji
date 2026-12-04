const growth = require("../../utils/visit-growth");
const { buildPlant } = require("../../utils/growth-plant");
const { isOwnerPreview } = require("../../utils/owner-preview");
const trialDiagnostic = require("../../utils/trial-diagnostic");
const authUtils = require("../../utils/auth");
const { clearAuth, getAuth, saveAuth, updateCachedUser, captureAuthAuthority, isCurrentAuthAuthority, isCurrentAuthFailure } = authUtils;
const getGuestProfile = authUtils.getGuestProfile || (() => null);
const isGuest = authUtils.isGuest || (() => false);
const { getSafeLayout } = require("../../utils/layout");
const {
  getMe,
  updateMe,
  uploadProfileAvatar,
  discardProfileAvatar,
  downloadProfileAvatar,
  getCachedProfileAvatar
} = require("../../api/auth");
const { authenticateWithWechatPhone, getWechatPhoneCode } = require("../../utils/wechat-phone-login");
const { authenticateWithWechat } = require("../../utils/wechat-login");
const { requireWechatPrivacyAuthorization, openWechatPrivacyContract } = require("../../utils/wechat-privacy");
const { getAvatarStyle, getGeneratedIdentity } = require("../../utils/generated-identity");
const { getGuestAvatarPath } = require("../../utils/guest-identity");

const getMembershipDays = (createdAt) => {
  if (!createdAt) return null;
  const createdTime = new Date(createdAt).getTime();
  if (!Number.isFinite(createdTime)) return null;
  const diffDays = Math.floor((Date.now() - createdTime) / (24 * 60 * 60 * 1000));
  return Math.max(diffDays + 1, 1);
};

const getMembershipText = (auth) => {
  if (!auth) return "内容仅保存在本机";
  const membershipDays = getMembershipDays(auth.user && auth.user.createdAt);
  return membershipDays ? `已加入 ${membershipDays} 天` : "已登录";
};

const getVisibleIdentity = (user) => {
  const generated = getGeneratedIdentity(user.id);
  const nickname = user.nickname || generated.nickname;
  return {
    nickname,
    initial: nickname.slice(0, 1) || "慢",
    avatarStyle: generated.avatarStyle
  };
};

Page({
  data: {
    growthReady: false, growthDays: 0, growthLabel: "", growthError: "",
    plantBackground: "", newestLeafBackground: "", newestLeafOrigin: "50% 50%", carePlaying: false, careMounts: [],
    ownerPreview: isOwnerPreview(),
    trialDiagnostic: { visible: false },
    deliveryLabel: "",
    pageTop: 92,
    isLoggedIn: false,
    membershipText: "内容仅保存在本机",
    connectionText: "未连接微信账号",
    isCheckingAuth: false,
    isLoggingIn: false,
    loginError: "",
    privacyConfirmed: false,
    phoneLoginReady: false,
    activeTab: "me",
    switchingTab: false,
    profileEditing: false,
    profileRequired: false,
    profileNickname: "",
    originalProfileNickname: "",
    avatarLocalPath: "",
    avatarPreview: "",
    guestAvatarPath: "",
    guestInitial: "晴",
    guestAvatarStyle: getAvatarStyle(0),
    isSavingProfile: false
  },

  onLoad(options) {
    this.completeProfileAfterLogin = options.completeProfile === "1";
  },

  onReady() {
    this._trialDiagnosticReady = true;
    trialDiagnostic.attach(this);
  },

  onHide() {
    this.stopGrowth();
    if (this._trialDiagnosticReady) trialDiagnostic.detach(this);
  },

  onShow() {
    this.startGrowth();
    if (this._trialDiagnosticReady) trialDiagnostic.attach(this);
    this.updateSafeLayout();
    const auth = getAuth();
    const userId = auth?.user?.id || "";
    const userChanged = this.visibleUserId !== undefined && (this.visibleUserId !== userId ||
      (this.visibleAuthAuthority && !isCurrentAuthAuthority(this.visibleAuthAuthority)));
    this.visibleAuthAuthority = captureAuthAuthority();
    if (userChanged) {
      this.authCheckId = (this.authCheckId || 0) + 1;
      this.authCheckPending = false;
    }
    if (!auth && !isGuest()) {
      this.clearAccountView();
      wx.redirectTo({ url: "/pages/auth/auth" });
      return;
    }
    const guestProfile = !auth ? getGuestProfile() : null;
    const generatedIdentity = auth ? getVisibleIdentity(auth.user) : null;
    const visibleNickname = auth
      ? generatedIdentity.nickname
      : (guestProfile?.nickname || "游客模式");
    const preserveProfileDraft = Boolean(auth && !userChanged && this.data.profileEditing);
    this.visibleUserId = userId;
    if (userChanged) this.profileSaveId = (this.profileSaveId || 0) + 1;
    this.setData({
      isLoggedIn: Boolean(auth),
      membershipText: getMembershipText(auth),
      connectionText: auth ? "微信账号已连接 · 云端同步已开启" : "游客内容只保存在本机",
      profileNickname: preserveProfileDraft ? this.data.profileNickname : visibleNickname,
      originalProfileNickname: preserveProfileDraft ? this.data.originalProfileNickname : (auth?.user?.nickname || ""),
      avatarLocalPath: preserveProfileDraft ? this.data.avatarLocalPath : "",
      avatarPreview: preserveProfileDraft ? this.data.avatarPreview : getCachedProfileAvatar(auth?.user?.avatarUrl || ""),
      guestAvatarPath: getGuestAvatarPath(guestProfile?.illustrationId) || guestProfile?.avatarPath || "",
      guestInitial: visibleNickname.slice(0, 1) || "慢",
      guestAvatarStyle: auth ? generatedIdentity.avatarStyle : getAvatarStyle(guestProfile?.avatarIndex),
      isSavingProfile: userChanged ? false : this.data.isSavingProfile,
      loginError: userChanged ? "" : this.data.loginError,
      profileRequired: false,
      profileEditing: Boolean(auth && !userChanged && this.data.profileEditing)
    });
    if (auth?.user?.avatarUrl) {
      const isCurrent = this.captureProfileGuard();
      downloadProfileAvatar(auth.user.avatarUrl).then((filePath) => {
        if (isCurrent() && !this.data.avatarLocalPath) {
          this.setData({ avatarPreview: filePath });
        }
      }).catch(() => undefined);
    }
    if (auth) this.reconcileAuth();
  },

  clearAccountView(loginError = "") {
    this.profilePageEpoch = (this.profilePageEpoch || 0) + 1;
    this.loginAttemptId = (this.loginAttemptId || 0) + 1;
    this.authCheckId = (this.authCheckId || 0) + 1;
    this.profileSaveId = (this.profileSaveId || 0) + 1;
    this.authCheckPending = false;
    this.authCheckGuard = null;
    this.visibleUserId = "";
    this.visibleAuthAuthority = null;
    this.growthAuthority = null;
    this.latestPlant = null;
    this.stopGrowth();
    this.setData({
      isLoggedIn: false,
      isCheckingAuth: false,
      isLoggingIn: false,
      phoneLoginReady: false,
      membershipText: getMembershipText(null),
      connectionText: "未连接微信账号",
      loginError,
      profileEditing: false,
      profileRequired: false,
      isSavingProfile: false,
      profileNickname: "",
      originalProfileNickname: "",
      avatarLocalPath: "",
      avatarPreview: "",
      guestAvatarPath: "",
      guestInitial: "慢",
      guestAvatarStyle: getAvatarStyle(0),
      growthReady: false,
      growthDays: 0,
      growthLabel: "",
      growthError: "",
      plantBackground: "",
      newestLeafOrigin: "50% 50%"
    });
  },

  clearExpiredAccountView() {
    if (getAuth() || isGuest()) return false;
    this.clearAccountView("登录状态已失效，请重新登录。");
    return true;
  },

  startGrowth() {
    this.stopGrowth();
    this.growthHidden = false;
    this.growthAuthority = captureAuthAuthority();
    this.setData({ growthReady: false, growthLabel: "", growthError: "", plantBackground: "", newestLeafBackground: "" });
    if (!this.growthAuthority) return;
    const authority = this.growthAuthority, epoch = this.growthEpoch;
    this.unsubscribeGrowth = growth.subscribe((value) => {
      if (this.growthHidden || this.growthEpoch !== epoch) return;
      if (!isCurrentAuthAuthority(authority)) { this.showGrowth(null); return; }
      this.showGrowth(value);
    });
    this.showGrowth(growth.currentState(), false);
    this.refreshGrowth();
  },

  stopGrowth() {
    this.growthHidden = true;
    this.growthEpoch = (this.growthEpoch || 0) + 1;
    this.stopCare();
    if (this.unsubscribeGrowth) this.unsubscribeGrowth();
    this.unsubscribeGrowth = null;
  },

  showGrowth(value, allowAnimation = true) {
    if (!value || value.userId !== this.growthAuthority?.userId || !isCurrentAuthAuthority(this.growthAuthority)) {
      this.stopCare();
      this.setData({ growthReady: false, growthLabel: "", plantBackground: "", newestLeafBackground: "" }); return;
    }
    const plant = buildPlant(value);
    this.latestPlant = plant;
    this.setData({ growthReady: true, growthDays: value.totalDays, growthLabel: `小慢已经陪你${value.totalDays}天`, growthError: "" });
    const ticket = allowAnimation && !this.careTicket && growth.consumeAnimation();
    if (ticket) {
      this.startCare(plant, value.totalDays <= 365, ticket);
    } else if (!this.careTicket) {
      this.setData({ plantBackground: plant.background, newestLeafBackground: "" });
    }
  },
  startCare(plant, hasNewLeaf, ticket) {
    this.stopCare();
    this.careTicket = ticket;
    const run = this.careRun = {
      id: this.careSerial = (this.careSerial || 0) + 1,
      authority: this.growthAuthority, epoch: this.growthEpoch,
      loaded: new Set(), mounted: false, started: false, plant, hasNewLeaf
    };
    this.carePrepareTimer = setTimeout(() => {
      if (this.careRun === run) this.stopCare();
    }, 15000);
    // Keyed mounts give delayed image events their original run, even after re-entry.
    this.setData({ carePlaying: false, careMounts: [{ id: run.id }] }, () => {
      if (!this.isCurrentCare(run)) { if (this.careRun === run) this.stopCare(); return; }
      run.mounted = true;
      this.beginLoadedCare(run);
    });
  },
  isCurrentCare(run) {
    return Boolean(run && this.careRun === run && this.careTicket && !this.growthHidden &&
      this.growthEpoch === run.epoch && isCurrentAuthAuthority(run.authority));
  },
  onCareImageLoad(event) {
    const run = this.careRun, data = event.currentTarget.dataset;
    if (!run || String(run.id) !== String(data.run)) return;
    if (!this.isCurrentCare(run)) { this.stopCare(); return; }
    if (!["can", "water", "sun"].includes(data.asset)) return;
    run.loaded.add(data.asset);
    this.beginLoadedCare(run);
  },
  onCareImageError(event) {
    if (this.careRun && String(this.careRun.id) === String(event.currentTarget.dataset.run)) this.stopCare();
  },
  beginLoadedCare(run) {
    if (!this.isCurrentCare(run) || !run.mounted || run.loaded.size !== 3 || run.started) return;
    run.started = true;
    const plant = run.plant;
    this.setData({ carePlaying: true,
      plantBackground: run.hasNewLeaf ? plant.backgroundWithoutNewestLeaf : plant.background,
      newestLeafBackground: run.hasNewLeaf ? plant.newestLeafBackground : "", newestLeafOrigin: plant.newestLeafOrigin }, () => {
      if (!this.isCurrentCare(run)) { if (this.careRun === run) this.stopCare(); return; }
      clearTimeout(this.carePrepareTimer);
      this.carePrepareTimer = null;
      // Start the completion clock only after ready images and the playing view render.
      this.careTimer = setTimeout(() => {
        if (!this.isCurrentCare(run)) { if (this.careRun === run) this.stopCare(); return; }
        growth.finishAnimation(this.careTicket);
        this.careTicket = null;
        this.careRun = null;
        this.careTimer = null;
        this.setData({ carePlaying: false, careMounts: [], plantBackground: this.latestPlant.background, newestLeafBackground: "" });
      }, 6000);
    });
  },
  stopCare() {
    growth.cancelAnimation(this.careTicket);
    this.careTicket = null;
    this.careRun = null;
    if (this.carePrepareTimer) clearTimeout(this.carePrepareTimer);
    this.carePrepareTimer = null;
    if (this.careTimer) clearTimeout(this.careTimer);
    this.careTimer = null;
    this.setData({ carePlaying: false, careMounts: [], newestLeafBackground: "",
      ...(this.latestPlant ? { plantBackground: this.latestPlant.background } : {}) });
  },
  refreshGrowth() {
    const auth = this.growthAuthority, check = this.growthEpoch;
    if (!isCurrentAuthAuthority(auth)) return;
    growth.recordVisit().catch(() => {
      if (!this.growthHidden && this.growthEpoch === check && isCurrentAuthAuthority(auth)) {
        this.setData({ growthError: "成长记录暂未更新，联网后可重试" });
      }
    });
  },
  reconcileAuth() {
    if (this.authCheckPending && this.authCheckGuard?.()) return;
    const auth = getAuth();
    if (!auth) return;
    const authority = captureAuthAuthority();
    const pageGuard = this.captureProfileGuard(authority);
    const checkId = (this.authCheckId || 0) + 1;
    this.authCheckId = checkId;
    const isCurrent = (failure) => this.authCheckId === checkId && pageGuard(failure);
    this.authCheckGuard = isCurrent;
    let failure = null;
    this.authCheckPending = true;
    this.setData({ isCheckingAuth: true, membershipText: "正在验证登录状态...", loginError: "" });
    getMe()
      .then(({ user }) => {
        if (!isCurrent() || user.id !== auth.user.id) return;
        const preserveProfileDraft = this.data.profileEditing;
        const generatedIdentity = getVisibleIdentity(user);
        const visibleNickname = generatedIdentity.nickname;
        let cacheWarning = "";
        try {
          updateCachedUser(auth.user.id, user, authority);
        } catch {
          cacheWarning = "资料已从云端同步，但本机缓存暂未更新。";
        }
        this.setData({
          isLoggedIn: true,
          membershipText: getMembershipText({ ...auth, user }),
          connectionText: "微信账号已连接 · 云端同步已开启",
          profileNickname: preserveProfileDraft ? this.data.profileNickname : visibleNickname,
          originalProfileNickname: preserveProfileDraft ? this.data.originalProfileNickname : (user.nickname || ""),
          guestInitial: visibleNickname.slice(0, 1) || "慢",
          guestAvatarStyle: generatedIdentity.avatarStyle,
          profileRequired: false,
          profileEditing: preserveProfileDraft,
          loginError: cacheWarning
        });
        if (!user.avatarUrl && !this.data.avatarLocalPath) {
          getCachedProfileAvatar("");
          this.setData({ avatarPreview: "" });
        }
        if (user.avatarUrl) {
          downloadProfileAvatar(user.avatarUrl).then((filePath) => {
            if (isCurrent() && !this.data.avatarLocalPath) {
              this.setData({ avatarPreview: filePath });
            }
          }).catch(() => undefined);
        }
      })
      .catch((error) => {
        failure = error;
        if (!isCurrent(error)) return;
        const stillStored = getAuth();
        if (!stillStored) {
          this.clearAccountView("登录状态已失效，请重新登录。");
          return;
        }
        this.setData({
          isLoggedIn: true,
          membershipText: getMembershipText(stillStored),
          connectionText: "微信账号已连接 · 云端同步已开启",
          loginError: "暂时无法验证登录状态，请检查网络后重试。"
        });
      })
      .finally(() => {
        if (this.authCheckId !== checkId || this.clearExpiredAccountView()) return;
        if (isCurrent(failure)) {
          this.authCheckPending = false;
          this.setData({ isCheckingAuth: false });
        }
      });
  },

  togglePrivacy(event) {
    const privacyConfirmed = event.detail.value.includes("confirmed");
    if (!privacyConfirmed) this.loginAttemptId = (this.loginAttemptId || 0) + 1;
    this.setData({ privacyConfirmed, ...(privacyConfirmed ? {} : { phoneLoginReady: false, isLoggingIn: false }) });
  },

  openWechatPrivacy() {
    openWechatPrivacyContract();
  },

  updateSafeLayout() {
    const layout = getSafeLayout();
    this.setData({ pageTop: layout.pageTop });
  },

  preparePhoneLogin() {
    if (this.data.isLoggingIn) return;
    if (getAuth()) {
      this.setData({ phoneLoginReady: false, isLoggingIn: false, loginError: "当前已有登录账号，无需再次登录。" });
      return;
    }
    if (!this.data.privacyConfirmed) {
      this.setData({ loginError: "请先阅读并同意隐私政策。" });
      return;
    }
    this.authCheckId = (this.authCheckId || 0) + 1;
    this.authCheckPending = false;
    const attemptId = (this.loginAttemptId || 0) + 1;
    this.loginAttemptId = attemptId;
    this.phoneLoginAttemptId = attemptId;
    const startingUserId = getAuth()?.user?.id || "";
    this.setData({ isCheckingAuth: false, isLoggingIn: true, loginError: "" });

    requireWechatPrivacyAuthorization()
      .then(() => {
        if (this.loginAttemptId !== attemptId) return;
        if (this.data.privacyConfirmed && (getAuth()?.user?.id || "") === startingUserId) {
          this.phoneLoginAttemptId = attemptId;
          this.phoneLoginStartingUserId = startingUserId;
          this.setData({ phoneLoginReady: true, isLoggingIn: false });
        } else {
          this.setData({ phoneLoginReady: false, isLoggingIn: false });
        }
      })
      .catch((error) => {
        if (this.loginAttemptId === attemptId) {
          this.setData({ isLoggingIn: false, loginError: error.message || "微信隐私授权未完成。" });
        }
      });
  },

  cancelPhoneLogin() {
    this.loginAttemptId = (this.loginAttemptId || 0) + 1;
    this.phoneLoginAttemptId = null;
    this.phoneLoginStartingUserId = null;
    this.setData({ phoneLoginReady: false, isLoggingIn: false, loginError: "" });
  },

  loginWithWechatAccount() {
    if (this.data.isLoggingIn) return;
    if (!this.data.privacyConfirmed) {
      this.setData({ loginError: "请先阅读并同意隐私政策。" });
      return;
    }
    this.authCheckId = (this.authCheckId || 0) + 1;
    this.authCheckPending = false;
    const attemptId = (this.loginAttemptId || 0) + 1;
    this.loginAttemptId = attemptId;
    const startingUserId = getAuth()?.user?.id || "";
    this.setData({ isCheckingAuth: false, isLoggingIn: true, phoneLoginReady: false, loginError: "" });
    requireWechatPrivacyAuthorization()
      .then(() => {
        if (
          this.loginAttemptId !== attemptId ||
          !this.data.privacyConfirmed ||
          (getAuth()?.user?.id || "") !== startingUserId
        ) return null;
        return authenticateWithWechat();
      })
      .then((auth) => {
        if (!auth) return;
        if (this.loginAttemptId !== attemptId || (getAuth()?.user?.id || "") !== startingUserId) return;
        saveAuth(auth);
        const visibleIdentity = getVisibleIdentity(auth.user);
        this.visibleUserId = auth.user.id;
        this.completeProfileAfterLogin = false;
        this.setData({
          isLoggedIn: true,
          membershipText: getMembershipText(auth),
          connectionText: "微信账号已连接 · 云端同步已开启",
          loginError: "",
          profileRequired: false,
          profileEditing: false,
          profileNickname: visibleIdentity.nickname,
          originalProfileNickname: auth.user.nickname || "",
          guestInitial: visibleIdentity.initial,
          guestAvatarStyle: visibleIdentity.avatarStyle,
          avatarLocalPath: ""
        });
      })
      .catch((error) => {
        if (this.loginAttemptId === attemptId) {
          this.setData({ loginError: error.message || "微信登录失败，请稍后重试。" });
        }
      })
      .finally(() => {
        if (this.loginAttemptId === attemptId) this.setData({ isLoggingIn: false });
      });
  },

  handlePhoneNumber(event) {
    if (!this.data.phoneLoginReady || this.data.isLoggingIn) return;
    if (
      this.phoneLoginAttemptId !== this.loginAttemptId ||
      !this.data.privacyConfirmed ||
      (getAuth()?.user?.id || "") !== this.phoneLoginStartingUserId
    ) {
      this.setData({ phoneLoginReady: false, isLoggingIn: false });
      return;
    }
    let phoneCode;
    try {
      phoneCode = getWechatPhoneCode(event.detail);
    } catch (error) {
      this.setData({ loginError: error.message });
      return;
    }
    const attemptId = (this.loginAttemptId || 0) + 1;
    this.loginAttemptId = attemptId;
    this.phoneLoginAttemptId = attemptId;
    const startingUserId = getAuth()?.user?.id || "";
    this.setData({ isLoggingIn: true, loginError: "" });
    authenticateWithWechatPhone(phoneCode)
      .then((auth) => {
        if (this.loginAttemptId !== attemptId || (getAuth()?.user?.id || "") !== startingUserId) return;
        saveAuth(auth);
        const visibleIdentity = getVisibleIdentity(auth.user);
        this.visibleUserId = auth.user.id;
        this.completeProfileAfterLogin = false;
        this.setData({
          isLoggedIn: true,
          membershipText: getMembershipText(auth),
          connectionText: "手机号已验证 · 云端同步已开启",
          loginError: "",
          phoneLoginReady: false,
          profileRequired: false,
          profileEditing: false,
          profileNickname: visibleIdentity.nickname,
          originalProfileNickname: auth.user.nickname || "",
          guestInitial: visibleIdentity.initial,
          guestAvatarStyle: visibleIdentity.avatarStyle,
          avatarLocalPath: ""
        });
      })
      .catch((error) => {
        if (this.loginAttemptId === attemptId) {
          this.setData({ loginError: error.message || "登录失败，请稍后重试。" });
        }
      })
      .finally(() => {
        if (this.loginAttemptId === attemptId) this.setData({ isLoggingIn: false });
      });
  },

  chooseProfileAvatarFromMedia() {
    const auth = getAuth();
    if (!auth || this.data.isSavingProfile) return;
    const isCurrent = this.captureProfileGuard();
    wx.chooseImage({
      count: 1,
      sizeType: ["compressed"],
      sourceType: ["album", "camera"],
      success: (result) => {
        const filePath = result.tempFilePaths?.[0];
        if (!isCurrent() || this.data.isSavingProfile) return;
        if (!filePath) {
          this.setData({ loginError: "未能读取头像，请重新选择。" });
          return;
        }
        this.setData({ avatarLocalPath: filePath, avatarPreview: filePath, loginError: "" });
      },
      fail: (error) => {
        if (String(error?.errMsg || "").includes("cancel")) return;
        if (isCurrent() && !this.data.isSavingProfile) {
          this.setData({ loginError: "头像选择失败，请稍后重试。" });
        }
      }
    });
  },

  inputNickname(event) {
    this.setData({ profileNickname: event.detail.value });
  },

  saveProfile() {
    const auth = getAuth();
    if (!auth || this.data.isSavingProfile) return;
    const userId = auth.user.id;
    const authToken = auth.token;
    const nickname = this.data.profileNickname.trim();
    const nicknameChanged = nickname !== this.data.originalProfileNickname;
    const avatarLocalPath = this.data.avatarLocalPath;
    if (!nickname) {
      this.setData({ loginError: "请输入昵称。" });
      return;
    }
    if (!avatarLocalPath && !auth.user.avatarUrl) {
      this.setData({ loginError: "请选择头像。" });
      return;
    }
    if (!nicknameChanged && !avatarLocalPath) {
      this.setData({ loginError: "资料没有变化，可以直接取消。" });
      return;
    }
    const operationId = (this.profileSaveId || 0) + 1;
    this.profileSaveId = operationId;
    const authority = captureAuthAuthority();
    const pageGuard = this.captureProfileGuard(authority);
    const isCurrent = (failure) => this.profileSaveId === operationId && pageGuard(failure);
    this.setData({ isSavingProfile: true, loginError: "" });
    let uploadedId = "";
    let committed = false;
    let failure = null;
    const upload = avatarLocalPath ? uploadProfileAvatar(avatarLocalPath) : Promise.resolve(null);
    upload
      .then((uploaded) => {
        uploadedId = uploaded ? uploaded.uploadId : "";
        if (!isCurrent()) {
          throw new Error("账号已切换，已停止保存");
        }
        return updateMe({
          ...(nicknameChanged ? { nickname } : {}),
          ...(uploaded ? { avatarUploadId: uploaded.uploadId } : {})
        });
      })
      .then(({ user }) => {
        committed = true;
        if (!isCurrent() || user.id !== userId) return;
        let cacheWarning = "";
        try {
          updateCachedUser(userId, user, authority);
        } catch {
          cacheWarning = "资料已保存到云端，但本机缓存暂未更新；重新进入后会再次同步。";
        }
        this.setData({
          profileRequired: false,
          profileEditing: false,
          profileNickname: user.nickname || "",
          originalProfileNickname: user.nickname || "",
          avatarLocalPath: "",
          loginError: cacheWarning
        });
        if (user.avatarUrl) {
          return downloadProfileAvatar(user.avatarUrl).then((filePath) => {
            if (isCurrent()) {
              this.setData({ avatarPreview: filePath });
            }
          }).catch(() => undefined);
        }
      })
      .catch((error) => {
        failure = error;
        if (uploadedId && !committed) discardProfileAvatar(uploadedId, authToken).catch(() => undefined);
        if (!isCurrent(error)) return;
        if (isCurrentAuthFailure(authority, error)) {
          this.clearAccountView("登录状态已失效，请重新登录。");
        } else {
          this.setData({ loginError: error.message || "资料保存失败" });
        }
      })
      .finally(() => {
        if (this.profileSaveId !== operationId || this.clearExpiredAccountView()) return;
        if (isCurrent(failure)) this.setData({ isSavingProfile: false });
      });
  },

  skipProfile() {
    if (this.data.isSavingProfile || this.data.profileRequired) return;
    const auth = getAuth();
    this.completeProfileAfterLogin = false;
    this.setData({
      profileEditing: false,
      profileNickname: auth?.user?.nickname || "",
      originalProfileNickname: auth?.user?.nickname || "",
      avatarLocalPath: "",
      avatarPreview: this.data.avatarLocalPath ? "" : this.data.avatarPreview,
      loginError: ""
    });
    if (auth?.user?.avatarUrl) {
      const isCurrent = this.captureProfileGuard();
      downloadProfileAvatar(auth.user.avatarUrl).then((filePath) => {
        if (isCurrent()) this.setData({ avatarPreview: filePath });
      }).catch(() => undefined);
    }
  },

  exitRequiredProfile() {
    if (!this.data.profileRequired || this.data.isSavingProfile) return;
    this.loginAttemptId = (this.loginAttemptId || 0) + 1;
    this.authCheckId = (this.authCheckId || 0) + 1;
    this.authCheckPending = false;
    this.profileSaveId = (this.profileSaveId || 0) + 1;
    this.completeProfileAfterLogin = false;
    clearAuth();
    this.onShow();
    wx.showToast({ title: "已退出登录", icon: "none" });
  },

  editProfile() {
    const auth = getAuth();
    if (!auth) return;
    this.setData({
      profileEditing: true,
      profileRequired: false,
      profileNickname: auth.user.nickname || "",
      originalProfileNickname: auth.user.nickname || "",
      avatarLocalPath: "",
      loginError: ""
    });
  },

  switchTab(event) {
    const tab = event.currentTarget.dataset.tab;
    const routes = {
      home: "/pages/home/home",
      me: "/pages/me/me"
    };
    if (!routes[tab] || tab === this.data.activeTab) return;

    if (this.tabSwitchTimer) clearTimeout(this.tabSwitchTimer);
    this.setData({ activeTab: tab, switchingTab: true });
    this.tabSwitchTimer = setTimeout(() => {
      this.tabSwitchTimer = null;
      wx.redirectTo({ url: routes[tab] });
    }, 190);
  },

  captureProfileGuard(authority = captureAuthAuthority()) {
    const epoch = this.profilePageEpoch || 0;
    return (failure) => (this.profilePageEpoch || 0) === epoch &&
      (isCurrentAuthAuthority(authority) || isCurrentAuthFailure(authority, failure));
  },

  onUnload() {
    this.stopGrowth();
    if (this._trialDiagnosticReady) trialDiagnostic.detach(this);
    this.profilePageEpoch = (this.profilePageEpoch || 0) + 1;
    this.loginAttemptId = (this.loginAttemptId || 0) + 1;
    this.authCheckId = (this.authCheckId || 0) + 1;
    this.profileSaveId = (this.profileSaveId || 0) + 1;
    if (this.tabSwitchTimer) clearTimeout(this.tabSwitchTimer);
  }
});
