const { isOwnerPreview } = require("./owner-preview");
const { getGuestAvatarPath } = require("./guest-identity");
const AUTH_KEY = "xinqingAuth";
const GUEST_KEY = "xinqingGuestMode";
const GUEST_PROFILE_KEY = "xinqingGuestProfile";
const LEGACY_GUEST_DRAFT_KEY = "xinqingProfileDraft:v1:guest";
const ACCOUNT_CACHE_KEYS = [
  "xinqingMiniChatPendingTurn:v1",
  "xinqingMiniChatPendingTurn:v2",
  "xinqingInsightsAnalysisAuthorized",
  "xinqingInsightsAuthorization:v1"
];
// In-flight authority is process-local. A fresh login is a new generation even
// when the server happens to return the same token/user/expiry again.
let authGeneration = 0;

// Login contract without the freshness check: token, expiresAt, and user.id must
// all be well-formed. Only structurally valid sessions may mint a draft owner claim.
const isStructurallyValidAuth = (auth) => {
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) return false;
  if (typeof auth.token !== "string" || !auth.token || auth.token.startsWith("local_demo_")) return false;
  if (typeof auth.expiresAt !== "string") return false;
  if (!auth.user || typeof auth.user !== "object" || Array.isArray(auth.user)) return false;
  if (typeof auth.user.id !== "string" || !auth.user.id.trim()) return false;
  const expiresAt = new Date(auth.expiresAt).getTime();
  return Number.isFinite(expiresAt);
};

const isUsableAuth = (auth, now = Date.now()) => {
  if (!isStructurallyValidAuth(auth)) return false;
  return new Date(auth.expiresAt).getTime() > now;
};

const extractClaimableAuthenticatedOwner = (auth) => {
  if (!isStructurallyValidAuth(auth)) return null;
  return `authenticated:${auth.user.id.trim()}`;
};

const readRawAuth = () => {
  try {
    return wx.getStorageSync(AUTH_KEY) || null;
  } catch (error) {
    return null;
  }
};

const removeRawAuthQuietly = () => {
  try {
    deactivateGuest();
    wx.removeStorageSync(AUTH_KEY);
    authGeneration += 1;
  } catch (error) {}
};

const claimLegacyDraftForStoredOwner = (owner) => {
  if (!owner || owner === "none" || owner === "guest") return;
  require("./local-data").claimLegacyNoteDraft(owner);
};

// Soft read path: never restore expired/malformed login. On claim/seal failure keep the
// raw record for retry and return null without throwing.
const getAuth = () => {
  const auth = readRawAuth();
  if (!auth) return null;
  if (isUsableAuth(auth)) return auth;

  const expiredOwner = extractClaimableAuthenticatedOwner(auth);
  if (expiredOwner) {
    try {
      claimLegacyDraftForStoredOwner(expiredOwner);
    } catch (error) {
      return null;
    }
  } else {
    try {
      require("./local-data").sealUnownedLegacyNoteDraft();
    } catch (error) {
      return null;
    }
  }
  removeRawAuthQuietly();
  return null;
};

const getDataOwner = () => {
  const auth = getAuth();
  if (auth) return `authenticated:${auth.user.id}`;
  if (isGuest()) return "guest";
  return "none";
};

// Hard prep path for identity changes. Claim/seal must succeed before any caller
// writes a new login, enters guest, or clears identity. Failure throws and leaves
// the previous raw auth / guest marker / legacy draft untouched.
const ensureLegacyDraftSafeBeforeIdentityChange = (nextOwner) => {
  const localData = require("./local-data");
  let rawAuth = null;
  try {
    rawAuth = wx.getStorageSync(AUTH_KEY) || null;
  } catch (error) {
    throw new Error("草稿归属暂时无法确认");
  }

  if (rawAuth) {
    if (isUsableAuth(rawAuth)) {
      const owner = `authenticated:${rawAuth.user.id.trim()}`;
      if (owner !== nextOwner) localData.claimLegacyNoteDraft(owner);
    } else if (isStructurallyValidAuth(rawAuth)) {
      const owner = extractClaimableAuthenticatedOwner(rawAuth);
      if (owner) localData.claimLegacyNoteDraft(owner);
      removeRawAuthQuietly();
    } else {
      localData.sealUnownedLegacyNoteDraft();
      removeRawAuthQuietly();
    }
  }

  if (isGuest() && nextOwner !== "guest") {
    localData.claimLegacyNoteDraft("guest");
  }
};

// The existing turn ID is an ownership claim, not a credential or identity secret.
// Keeping it in the same storage write as auth prevents stale pending revival after
// a successful same-user login followed by failed cleanup (including after restart).
const claimPendingChatTurn = (owner, turnId) => {
  const auth = getAuth();
  if (!auth || owner !== `authenticated:${auth.user.id}`) throw new Error("聊天身份已变化");
  wx.setStorageSync(AUTH_KEY, { ...auth, pendingChatTurnId: turnId });
  const stored = getAuth();
  if (!stored || stored.pendingChatTurnId !== turnId || stored.token !== auth.token ||
      stored.user.id !== auth.user.id || stored.expiresAt !== auth.expiresAt) {
    throw new Error("待确认消息归属暂时无法保存");
  }
};

const clearPendingChatRecords = () => {
  ["xinqingMiniChatPendingTurn:v1", "xinqingMiniChatPendingTurn:v2"]
    .forEach((key) => {
      // Identity is already committed; a cleanup failure must not turn login into
      // a false failure. The atomic null claim prevents reading the retained file.
      try { wx.removeStorageSync(key); } catch (error) {}
    });
};

const saveAuth = (auth) => {
  if (!isUsableAuth(auth)) throw new Error("登录响应无效");
  ensureLegacyDraftSafeBeforeIdentityChange(`authenticated:${auth.user.id}`);
  // Persist the authenticated identity before changing the active guest marker.
  // Guest-owned content stays isolated in its own keys and remains recoverable.
  // The claim is revoked atomically with the new login, even if later cleanup fails.
  wx.setStorageSync(AUTH_KEY, { ...auth, pendingChatTurnId: null });
  authGeneration += 1;
  require("./guest-session").invalidateGuestSession();
  try { deactivateGuest(); } catch (error) {}
  const app = getApp();
  app.globalData.user = auth.user || null;
  app.globalData.token = auth.token || "";
  clearPendingChatRecords();
};

const updateCachedUser = (expectedUserId, user, authority) => {
  if (authority && !isCurrentAuthAuthority(authority)) throw new Error("账号已切换，请重试");
  const auth = getAuth();
  if (!auth || !user || auth.user.id !== expectedUserId || user.id !== expectedUserId) {
    throw new Error("账号已切换，请重试");
  }
  const updated = { ...auth, user: { ...auth.user, ...user } };
  wx.setStorageSync(AUTH_KEY, updated);
  const app = getApp();
  app.globalData.user = updated.user;
  return updated;
};

const clearAuth = () => {
  ensureLegacyDraftSafeBeforeIdentityChange("none");
  deactivateGuest();
  wx.removeStorageSync(AUTH_KEY);
  authGeneration += 1;
  require("./guest-session").invalidateGuestSession();
  ACCOUNT_CACHE_KEYS.forEach((key) => wx.removeStorageSync(key));
  const app = getApp();
  app.globalData.user = null;
  app.globalData.token = "";
};

const clearCancelledAccount = (userId, authority) => {
  if (!userId) throw new Error("当前账号标识不可用");
  if (authority && !isCurrentIdentityAuthority(authority)) throw new Error("账号已切换，请重试");
  const activeAuth = wx.getStorageSync(AUTH_KEY);
  if (activeAuth?.user?.id === userId) deactivateGuest();
  wx.removeStorageSync(AUTH_KEY);
  authGeneration += 1;
  // Transfer only this successful local removal to its cleanup continuation.
  // A partial cleanup can retry locally, but a later login still invalidates it.
  if (authority) Object.assign(authority, captureIdentityAuthority());
  ACCOUNT_CACHE_KEYS.forEach((key) => wx.removeStorageSync(key));
  if (userId) {
    [`xinqingMiniChatMessages:${userId}`, `xinqingMiniNotes:${userId}`, `xinqingCareCompleted:v1:${encodeURIComponent(userId)}`]
      .forEach((key) => wx.removeStorageSync(key));
  }
  const remainingKeys = new Set([AUTH_KEY, ...ACCOUNT_CACHE_KEYS, `xinqingMiniChatMessages:${userId}`, `xinqingMiniNotes:${userId}`, `xinqingCareCompleted:v1:${encodeURIComponent(userId)}`]);
  const storedKeys = wx.getStorageInfoSync().keys || [];
  if (storedKeys.some((key) => remainingKeys.has(key))) {
    throw new Error("本机账号数据清理失败");
  }
  require("./visit-growth").clearAccount(userId);
  require("./guest-session").invalidateGuestSession();
  const app = getApp();
  app.globalData.user = null;
  app.globalData.token = "";
};

const isEmptyGuestRecord = (value) => value === undefined || value === null || value === "";

const normalizeGuestProfile = (profile, { legacy = false, draft = false } = {}) => {
  if (!profile || Array.isArray(profile) || profile.confirmationPending || typeof profile.nickname !== "string") return null;
  const nickname = draft ? profile.nickname : profile.nickname.trim();
  if (draft ? Array.from(nickname).length > 12 : !nickname) return null;

  const avatarIndex = Number.isInteger(profile.avatarIndex) ? profile.avatarIndex : 0;
  const oldAsset = typeof profile.avatarPath === "string"
    ? profile.avatarPath.match(/^\/assets\/generated-identity\/avatar-(0|[1-9][0-9]?)\.png$/u)
    : null;
  const illustrationId = oldAsset ? Number(oldAsset[1])
    : (legacy && !profile.avatarPath ? avatarIndex : profile.illustrationId);
  if (getGuestAvatarPath(illustrationId)) return { nickname, avatarIndex, illustrationId };

  const root = wx.env?.USER_DATA_PATH;
  const path = typeof profile.avatarPath === "string" ? profile.avatarPath : "";
  const relative = root && path.startsWith(root + "/") ? path.slice(root.length + 1) : "";
  const isManagedAvatar = relative && relative.split("/").every((part) =>
    /^[a-z0-9_.-]+$/iu.test(part) && part !== "." && part !== "..");
  return { nickname, avatarIndex, ...(isManagedAvatar ? { avatarPath: path } : {}) };
};

const readGuestState = (record = wx.getStorageSync(GUEST_KEY)) => {
  // The split profile remains a fallback only for the old boolean marker.
  if (typeof record === "boolean" || isEmptyGuestRecord(record)) {
    const profile = wx.getStorageSync(GUEST_PROFILE_KEY);
    return { active: record === true && !profile?.confirmationPending, profile: normalizeGuestProfile(profile) };
  }
  if (typeof record?.active !== "boolean") return null;
  if (record.version === 1) {
    const profile = normalizeGuestProfile(record.profile, { legacy: true });
    return profile ? { active: record.active, profile } : null;
  }
  if (record.version !== 2) return null;
  const profile = normalizeGuestProfile(record.profile);
  if (!profile && record.profile !== null) return null;
  return { active: record.active, profile, draft: normalizeGuestProfile(record.draft, { draft: true }) };
};

const requireGuestState = () => {
  const state = readGuestState();
  if (!state) throw new Error("游客身份暂时无法读取，请重试。");
  return state;
};

const writeGuestState = (record) => {
  wx.setStorageSync(GUEST_KEY, record);
  let stored;
  try {
    stored = wx.getStorageSync(GUEST_KEY);
  } catch {
    // A read failure cannot undo a successful synchronous write.
    return;
  }
  if (JSON.stringify(stored) !== JSON.stringify(record)) {
    throw new Error("游客身份暂时无法保存，请重试。");
  }
};

const deactivateGuest = () => {
  const record = wx.getStorageSync(GUEST_KEY);
  if (record === true) {
    wx.removeStorageSync(GUEST_KEY);
    if (wx.getStorageSync(GUEST_KEY) === true) throw new Error("游客状态暂时无法切换，请重试。");
  } else if ((record?.version === 1 || record?.version === 2) && record.active === true) {
    writeGuestState({ ...record, active: false });
  }
};

const finishGuestEntry = () => {
  authGeneration += 1;
  require("./guest-session").invalidateGuestSession();
  const app = getApp();
  app.globalData.user = null;
  app.globalData.token = "";
  clearPendingChatRecords();
};

const enterGuest = () => {
  if (isOwnerPreview()) throw new Error("此测试版仅限本人微信登录，暂不开放游客模式");
  const rawBefore = readRawAuth();
  const previousAuth = isUsableAuth(rawBefore) ? rawBefore : null;
  ensureLegacyDraftSafeBeforeIdentityChange("guest");
  if (!previousAuth && wx.getStorageSync(AUTH_KEY)) throw new Error("登录状态暂时无法切换，请重试");
  const previousGuest = wx.getStorageSync(GUEST_KEY);
  const guest = requireGuestState();
  const nextGuest = previousGuest?.version === 1 || previousGuest?.version === 2
    ? { ...previousGuest, active: true }
    : guest.profile ? { version: 2, ...guest, active: true } : true;
  writeGuestState(nextGuest);
  if (previousAuth) {
    try {
      wx.removeStorageSync(AUTH_KEY);
      if (getAuth()) throw new Error("账号状态暂时无法切换");
    } catch (error) {
      let rollbackError = null;
      try { wx.setStorageSync(AUTH_KEY, previousAuth); } catch (restoreError) { rollbackError = restoreError; }
      try {
        if (isEmptyGuestRecord(previousGuest)) wx.removeStorageSync(GUEST_KEY);
        else writeGuestState(previousGuest);
      } catch (restoreError) {
        rollbackError = rollbackError || restoreError;
        try { deactivateGuest(); } catch {}
      }
      const app = getApp();
      app.globalData.user = previousAuth.user;
      app.globalData.token = previousAuth.token;
      if (rollbackError) throw new Error("身份切换回滚失败");
      throw error;
    }
  }
  finishGuestEntry();
};

const setGuestProfile = (profile) => {
  const normalized = normalizeGuestProfile(profile);
  if (!normalized) throw new Error("游客昵称无效");
  writeGuestState({ version: 2, ...requireGuestState(), profile: normalized });
};

const getGuestProfile = () => isOwnerPreview() ? null : readGuestState()?.profile || null;

const getGuestSetup = () => {
  const state = requireGuestState();
  const record = wx.getStorageSync(GUEST_KEY);
  if (record?.version === 2) return state.draft || state.profile;
  const oldDraft = wx.getStorageSync(LEGACY_GUEST_DRAFT_KEY);
  return (oldDraft?.owner === "guest" && normalizeGuestProfile(oldDraft, { legacy: true, draft: true })) || state.profile;
};

const saveGuestDraft = (selection) => {
  const draft = normalizeGuestProfile(selection, { draft: true });
  if (!draft) throw new Error("游客草稿暂时无法保存，请重试。");
  writeGuestState({ version: 2, ...requireGuestState(), draft });
};

const confirmGuestProfile = (profile) => {
  if (isOwnerPreview() || getAuth()) throw new Error("登录状态已变化，请重新进入。");
  const normalized = normalizeGuestProfile(profile);
  if (!normalized || Array.from(normalized.nickname).length < 2 || Array.from(normalized.nickname).length > 12) {
    throw new Error("昵称请填写 2–12 个字");
  }
  ensureLegacyDraftSafeBeforeIdentityChange("guest");
  if (wx.getStorageSync(AUTH_KEY)) throw new Error("登录状态已变化，请重新进入。");
  requireGuestState();
  // The profile, activation and end of the draft are committed by one storage write.
  writeGuestState({ version: 2, active: true, profile: normalized });
  finishGuestEntry();
};

const isGuest = () => !isOwnerPreview() && !wx.getStorageSync(AUTH_KEY) && readGuestState()?.active === true;

const isAuthenticated = () => {
  const auth = getAuth();
  return !!(auth && auth.token && !String(auth.token).startsWith("local_demo_"));
};

const getDataMode = () => {
  if (isAuthenticated()) return "authenticated";
  if (isGuest()) return "guest";
  return "none";
};

const captureAuthAuthority = () => {
  const auth = getAuth();
  return auth ? { generation: authGeneration, token: auth.token, userId: auth.user.id, expiresAt: auth.expiresAt } : null;
};

const isCurrentAuthAuthority = (authority) => {
  if (!authority) return false;
  const auth = getAuth();
  return Boolean(auth && authority.generation === authGeneration && authority.token === auth.token &&
    authority.userId === auth.user.id && authority.expiresAt === auth.expiresAt);
};

const captureIdentityAuthority = () => {
  try {
    // An unavailable storage read is not proof that an anonymous identity exists.
    wx.getStorageSync(AUTH_KEY);
    const auth = captureAuthAuthority();
    return { generation: authGeneration, auth, guest: !auth && isGuest() };
  } catch (error) { return null; }
};

const isCurrentIdentityAuthority = (authority) => {
  const current = captureIdentityAuthority();
  return Boolean(authority && current && authority.generation === current.generation &&
    authority.guest === current.guest && (authority.auth
      ? isCurrentAuthAuthority(authority.auth)
      : !current.auth));
};

// Error-only continuation: the request itself cleared this exact Auth snapshot.
// It never makes an old successful result or a follow-up request authoritative.
const isCurrentAuthFailure = (authority, error) => {
  const failure = error?.authClearance;
  const source = failure?.source;
  return Boolean(authority && source && authority.generation === source.generation &&
    authority.token === source.token && authority.userId === source.userId &&
    authority.expiresAt === source.expiresAt && isCurrentIdentityAuthority(failure.cleared));
};

module.exports = {
  claimPendingChatTurn,
  getAuth,
  captureAuthAuthority,
  isCurrentAuthAuthority,
  captureIdentityAuthority,
  isCurrentIdentityAuthority,
  isCurrentAuthFailure,
  saveAuth,
  updateCachedUser,
  clearAuth,
  clearCancelledAccount,
  enterGuest,
  setGuestProfile,
  getGuestProfile,
  getGuestSetup,
  saveGuestDraft,
  confirmGuestProfile,
  isGuest,
  isAuthenticated,
  getDataMode,
  getDataOwner,
  isUsableAuth
};
