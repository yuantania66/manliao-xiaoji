/* eslint-disable @typescript-eslint/no-require-imports -- Mini Program production modules use CommonJS. */
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");

const wxml = readFileSync(require.resolve("../miniprogram-project/pages/auth/auth.wxml"), "utf8");
const wxss = readFileSync(require.resolve("../miniprogram-project/pages/auth/auth.wxss"), "utf8");
const meWxml = readFileSync(require.resolve("../miniprogram-project/pages/me/me.wxml"), "utf8");
const settingsWxml = readFileSync(require.resolve("../miniprogram-project/pages/settings/settings.wxml"), "utf8");
const { getAvatarStyle, getGeneratedIdentity, getIdentityAt } = require("../miniprogram-project/utils/generated-identity.js");
const { drawGuestIdentity, getGuestAvatarPath } = require("../miniprogram-project/utils/guest-identity.js");
for (const label of ["微信登录", "游客模式", "微信绑定号码", "返回登录方式"]) assert.ok(wxml.includes(label));
// Phone binding is intentionally hidden from the entry screen; retained handlers
// are exercised below without implying that users can enter them from this UI.
const choiceMarkup = wxml.split('class="sheet choice-sheet"')[1]?.split('class="sheet wechat-phone-sheet"')[0];
assert.ok(choiceMarkup);
assert.doesNotMatch(choiceMarkup, /微信绑定手机号码登录|bindtap="showWechatPhone"/u);
assert.doesNotMatch(wxml, /bindtap="showPhoneMethods"/u);
assert.doesNotMatch(wxml, /bindtap="showSms"/u);
assert.match(wxml, /open-type="getPhoneNumber"[^>]*bindgetphonenumber="handleWechatPhone"/u);
assert.match(wxml, /open-type="chooseAvatar"[^>]*bindchooseavatar="chooseWechatAvatar"/u);
assert.match(wxml, /<view class="profile-row"><text>头像 <text class="profile-required">\*<\/text><\/text><button class="profile-avatar-choice"[^>]*open-type="chooseAvatar"[^>]*bindchooseavatar="chooseWechatAvatar"/u);
assert.match(wxml, /<view class="profile-row nickname-row"><text>昵称 <text class="profile-required">\*<\/text><\/text><input/u);
assert.match(wxss, /\.profile-row\{[^}]*align-items:center[^}]*justify-content:space-between[^}]*width:100%/u);
assert.match(wxss, /\.profile-avatar-choice\{[^}]*width:48px[^}]*height:48px[^}]*margin:0[^}]*padding:0/u);
assert.match(wxml, /type="nickname"[^>]*maxlength="12"/u);
assert.doesNotMatch(wxml, /avatarSource|showAvatarSources|chooseAlbum|takePhoto/u);
assert.match(wxml, /《隐私政策》/u);
assert.doesNotMatch(wxml, /用户协议/u);
assert.match(wxml, /class="auth-background"[^>]*mode="widthFix"[^>]*backgroundInsetTop/u);
assert.match(wxml, /class="auth-screen"[^>]*backgroundTopColor/u);
assert.match(wxml, /class="auth-background-blend"[^>]*backgroundInsetTop[^>]*backgroundBlend/u);
assert.match(wxml, /设置你的头像和昵称/u);
assert.doesNotMatch(wxml, /稍后再说|bindtap="cancelProfileEdit"/u);
assert.doesNotMatch(wxml, /放弃登录/u);
assert.match(wxml, /profile-required/u);
assert.match(wxss, /\.auth-mask\s*\{\s*background:\s*transparent\s*;?\s*\}/u);
assert.match(wxss, /\.auth-background\s*\{[^}]*width:\s*100%[^}]*height:\s*auto/u);
assert.match(wxss, /\.auth-background-blend\s*\{[^}]*height:\s*28px[^}]*pointer-events:\s*none/u);
assert.match(wxss, /\.choice-sheet \.action\s*\{[^}]*align-self:\s*stretch[^}]*width:\s*auto[^}]*flex:\s*none[^}]*\}/u);
assert.match(wxss, /\.wechat-phone-sheet>\.bound-phone,\.guest-warn-sheet>\.action,\.guest-identity-sheet>\.action\s*\{[^}]*width:\s*auto[^}]*margin-left:\s*0[^}]*margin-right:\s*0[^}]*\}/u);
assert.match(wxml, /consentInvalid[^\n]*consentShake/u);
assert.match(wxss, /\.consent-invalid[^}]*#a95f55/u);
assert.match(wxss, /@keyframes consent-shake/u);
assert.match(wxss, /\.choice-sheet \.guest\{[^}]*display:flex[^}]*align-items:center[^}]*justify-content:center[^}]*align-self:stretch[^}]*width:100%[^}]*margin:0[^}]*text-align:center/u);
assert.match(wxml, /bindtap="randomizeGuest"[^>]*>换一组头像和昵称/u);
assert.match(wxml, /<image\b[^>]*src="\{\{guestAvatarPath\}\}"/u);
assert.doesNotMatch(wxml, /bindtap="cycleGuestAvatar"/u);
assert.match(wxml, /class="guest-profile-row guest-nickname-row"[^\n]*bindinput="inputGuestNickname"/u);
assert.match(meWxml, /!isLoggedIn[^"\n]*guestAvatarPath/u);
assert.doesNotMatch(wxss, /\.guest-change\{[^}]*position:absolute/u);
for (const markup of [meWxml, settingsWxml]) {
  assert.match(markup, /wx:if="\{\{(?:!isLoggedIn|dataMode === 'guest')\}\}"[^>]*url="\/pages\/auth\/auth\?mode=login"[^>]*>登录或注册/u);
}
assert.deepEqual(getGeneratedIdentity("same-user"), getGeneratedIdentity("same-user"));
assert.match(getAvatarStyle(999), /linear-gradient/u);
assert.equal(getIdentityAt(-1, -1).nickname.length > 0, true);

const future = new Date(Date.now() + 60000).toISOString();
let storedAuth = null;
let pageDefinition;
let redirected = "";
let sendCalls = 0;
let loginCalls = 0;
let wechatLoginCalls = 0;
let wechatPhoneCalls = 0;
let uploadCalls = 0;
let uploadImpl = () => Promise.resolve({ uploadId: "00000000-0000-4000-8000-000000000001" });
let updateBody = null;
let nextAuth = null;
let updateCalls = 0;
let abandonCalls = 0;
let abandonImpl = () => Promise.resolve({ accountRemoved: true });

const storage = new Map();
global.getApp = () => ({ globalData: {} });
global.wx = {
  getStorageSync: (key) => storage.get(key),
  setStorageSync: (key, value) => storage.set(key, value),
  navigateTo: () => undefined,
  redirectTo: ({ url }) => { redirected = url; },
  chooseImage: () => undefined,
  getSystemInfoSync: () => ({ windowWidth: 390, statusBarHeight: 47 }),
  getMenuButtonBoundingClientRect: () => ({ bottom: 88 })
};
const hash = (value) => createHash("sha256").update(value).digest("hex");
const poolKey = "xinqingGuestIdentityPool:v1";
const guestIdentities = [];
let previousId;
for (let index = 0; index < 60; index++) {
  const { id, nickname, avatarPath } = drawGuestIdentity(previousId);
  assert.equal(avatarPath, getGuestAvatarPath(id));
  assert(Array.from(nickname).length <= 12);
  guestIdentities.push([id, nickname, hash(readFileSync(`${__dirname}/../miniprogram-project${avatarPath}`))]);
  previousId = id;
  if (index === 20) assert.equal(storage.get(poolKey).available, 30);
  if (index === 21) assert.equal(storage.get(poolKey).available, 60);
}
assert.equal(new Set(guestIdentities.map(([id]) => id)).size, 60);
assert.equal(hash(JSON.stringify(guestIdentities.toSorted((a, b) => a[0] - b[0]))),
  "4b2b60a6746672cb0021a093053b74eff132c767bff04ab9fc8fa38cca9138de", "The approved name and original artwork must remain paired");
assert.notEqual(drawGuestIdentity(previousId).id, previousId);
assert.equal(getGuestAvatarPath("../private"), "");
storage.clear();
global.Page = (definition) => { pageDefinition = definition; };
require.cache[require.resolve("../miniprogram-project/api/auth.js")] = { loaded: true, exports: {
  abandonProfileSession: (token) => { abandonCalls += 1; assert.ok(token); return abandonImpl(); },
  loginWithPhone: ({ phone }) => { loginCalls += 1; assert.equal(phone, "13800000000"); return Promise.resolve(nextAuth); },
  sendCode: ({ phone }) => { sendCalls += 1; assert.equal(phone, "13800000000"); return Promise.resolve(); },
  uploadProfileAvatar: () => { uploadCalls += 1; return uploadImpl(); },
  updateMe: (body) => { updateCalls += 1; updateBody = body; return Promise.resolve({ user: { id: "new", nickname: body.nickname ?? storedAuth?.user?.nickname ?? null, avatarUrl: body.avatarUploadId ? "/avatar" : (storedAuth?.user?.avatarUrl || null) } }); },
  discardProfileAvatar: () => Promise.resolve(),
  downloadProfileAvatar: () => Promise.resolve("wxfile://downloaded-avatar.jpg"),
  getCachedProfileAvatar: () => ""
} };
let identityGeneration = 0;
const captureAuthAuthority = () => storedAuth ? { generation: identityGeneration, token: storedAuth.token, userId: storedAuth.user.id } : null;
const isCurrentAuthAuthority = (value) => Boolean(value && storedAuth && value.generation === identityGeneration && value.token === storedAuth.token && value.userId === storedAuth.user.id);
require.cache[require.resolve("../miniprogram-project/utils/auth.js")] = { loaded: true, exports: {
  clearAuth: () => { storedAuth = null; identityGeneration += 1; }, getAuth: () => storedAuth, saveAuth: (auth) => { storedAuth = auth; identityGeneration += 1; },
  captureAuthAuthority, isCurrentAuthAuthority,
  isCurrentAuthFailure: () => false,
  captureIdentityAuthority: () => ({ generation: identityGeneration, auth: captureAuthAuthority(), guest: false }),
  isCurrentIdentityAuthority: (value) => Boolean(value && value.generation === identityGeneration && value.guest === false && (value.auth ? isCurrentAuthAuthority(value.auth) : !storedAuth)),
  isGuest: () => false, updateCachedUser: (_id, user) => { storedAuth = { ...storedAuth, user }; }
} };
require.cache[require.resolve("../miniprogram-project/utils/wechat-login.js")] = { exports: { authenticateWithWechat: () => { wechatLoginCalls += 1; return Promise.resolve(nextAuth); } } };
require.cache[require.resolve("../miniprogram-project/utils/wechat-phone-login.js")] = { exports: { authenticateWithWechatPhone: () => { wechatPhoneCalls += 1; return Promise.resolve(nextAuth); }, getWechatPhoneCode: (detail) => { if (!detail?.code) throw new Error("没有取得手机号"); return detail.code; } } };
require.cache[require.resolve("../miniprogram-project/utils/wechat-privacy.js")] = { exports: { requireWechatPrivacyAuthorization: () => Promise.resolve(), openWechatPrivacyContract: () => undefined } };
require.cache[require.resolve("../miniprogram-project/utils/login-time-background.js")] = { exports: {
  getLoginBackground: () => "/assets/login-times/login-day.jpg",
  getLoginBackgroundInsetTop: () => 67,
  getLoginBackgroundTopColor: () => "#ddd5c3"
} };
require("../miniprogram-project/pages/auth/auth.js");
const makePage = (definition = pageDefinition) => ({ ...definition, data: { ...definition.data }, setData(values) { Object.assign(this.data, values); } });
const settle = async () => { for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };

// Run the guest cases against the actual storage and page modules. The broad
// login cases use a mock auth module for independent server-response scenarios.
const checkGuestIdentity = () => {
  const authModule = require.resolve("../miniprogram-project/utils/auth.js");
  const authPage = require.resolve("../miniprogram-project/pages/auth/auth.js");
  const mePage = require.resolve("../miniprogram-project/pages/me/me.js");
  const ownerPreviewModule = require.resolve("../miniprogram-project/utils/owner-preview.js");
  let ownerPreview = false;
  require.cache[ownerPreviewModule] = { exports: { isOwnerPreview: () => ownerPreview } };
  const loadActualGuestModules = () => {
    for (const modulePath of [authModule, authPage, mePage]) delete require.cache[modulePath];
    const auth = require(authModule);
    require(authPage);
    const guestPageDefinition = pageDefinition;
    require(mePage);
    return { auth, guestPageDefinition, mePageDefinition: pageDefinition };
  };
  let { auth, guestPageDefinition, mePageDefinition } = loadActualGuestModules();

  const guestKey = "xinqingGuestMode";
  const profileKey = "xinqingGuestProfile";
  const app = { globalData: {} };
  let guestWriteFault = "";
  global.getApp = () => app;
  Object.assign(wx, {
    env: { USER_DATA_PATH: "wxfile://usr" },
    getStorageSync: (key) => {
      if (key === guestKey && guestWriteFault === "readback-pending") {
        guestWriteFault = "";
        throw new Error("synthetic storage read failure after commit");
      }
      return structuredClone(storage.get(key));
    },
    setStorageSync: (key, value) => {
      if (key === guestKey && guestWriteFault === "throw") throw new Error("synthetic storage failure");
      if (key === guestKey && guestWriteFault === "silent") return;
      storage.set(key, structuredClone(value));
      if (key === guestKey && guestWriteFault === "readback") guestWriteFault = "readback-pending";
    },
    removeStorageSync: (key) => storage.delete(key),
    showToast: () => undefined,
    request: () => assert.fail("Guest identity checks must stay local")
  });
  const openGuestPage = (options = {}) => {
    const page = makePage(guestPageDefinition);
    page.onLoad(options);
    assert.equal(page.data.stage, "choice");
    assert.equal(redirected, "");
    page.togglePrivacy({ detail: { value: ["confirmed"] } });
    page.showGuestWarning();
    assert.equal(page.data.stage, "guestWarn");
    page.showGuestIdentity();
    assert.equal(page.data.stage, "guestIdentity");
    return page;
  };
  const showMe = () => {
    const me = makePage(mePageDefinition);
    me.onLoad({});
    me.onShow();
    return me.data;
  };
  const failures = [];
  const check = (label, run) => {
    storage.clear();
    redirected = "";
    ownerPreview = false;
    guestWriteFault = "";
    try { run(); } catch (error) {
      failures.push(new Error(label, { cause: error }));
    }
  };

  check("Guest draft survives back navigation and page reopen", () => {
    const visitor = openGuestPage();
    const initialAvatar = visitor.data.guestAvatarPath;
    assert.match(initialAvatar, /^\/assets\/generated-identity\/avatar-\d+\.svg$/u);
    visitor.inputGuestNickname({ detail: { value: "我的昵称" } });
    assert.equal(visitor.data.guestAvatarPath, initialAvatar);
    visitor.backToGuestWarning();
    visitor.showGuestIdentity();
    assert.equal(visitor.data.guestNickname, "我的昵称");
    assert.equal(visitor.data.guestAvatarPath, initialAvatar);
    visitor.onUnload();

    ({ auth, guestPageDefinition, mePageDefinition } = loadActualGuestModules());
    const reopened = openGuestPage();
    assert.equal(reopened.data.guestNickname, "我的昵称");
    assert.equal(reopened.data.guestAvatarPath, initialAvatar);
    assert.equal(auth.isGuest(), false, "A draft must not activate guest mode");
    assert.equal(auth.getGuestProfile(), null, "A draft must not replace the confirmed profile");
    reopened.randomizeGuest();
    assert.notEqual(reopened.data.guestAvatarPath, initialAvatar);
    assert.match(reopened.data.guestNickname, /^游客·/u);
    reopened.inputGuestNickname({ detail: { value: " " } });
    reopened.startGuest();
    assert.match(reopened.data.error, /昵称/u);
    assert.equal(auth.isGuest(), false);
    reopened.inputGuestNickname({ detail: { value: "慢慢来" } });
    reopened.startGuest();
    assert.equal(auth.isGuest(), true);
    assert.equal(redirected, "/pages/home/home");
    const me = showMe();
    assert.equal(me.profileNickname, "慢慢来");
    assert.equal(me.guestAvatarPath, reopened.data.guestAvatarPath);
  });

  check("An approved September guest record restores the original identity", () => {
    const record = {
      version: 1, active: true,
      profile: { nickname: "旧游客昵称", avatarIndex: 37, avatarPath: "/assets/generated-identity/avatar-37.png" }
    };
    storage.set(guestKey, record);
    assert.equal(auth.isGuest(), true);
    assert.equal(auth.getDataOwner(), "guest");
    const me = showMe();
    assert.equal(me.profileNickname, record.profile.nickname);
    assert.equal(me.guestAvatarPath, getGuestAvatarPath(37));
    assert.equal(redirected, "");

    const guestLoginChoice = makePage(guestPageDefinition);
    guestLoginChoice.onLoad({ mode: "login" });
    assert.equal(guestLoginChoice.data.stage, "choice");
    assert.equal(redirected, "");
    assert.equal(auth.isGuest(), true);
    const guestDefaultEntry = makePage(guestPageDefinition);
    guestDefaultEntry.onLoad({});
    assert.equal(redirected, "/pages/home/home");

    storage.set(guestKey, { ...record, active: false });
    assert.equal(auth.isGuest(), false, "Inactive records must not log in on startup");
    redirected = "";
    const visitor = openGuestPage();
    assert.equal(visitor.data.guestNickname, record.profile.nickname);
    assert.equal(visitor.data.guestAvatarPath, getGuestAvatarPath(37));
    assert.equal(auth.isGuest(), false, "Previewing an inactive identity must keep it inactive");

    storage.set(guestKey, record);
    ownerPreview = true;
    assert.equal(auth.isGuest(), false, "Owner-only previews must still exclude guests");
    const blocked = makePage(guestPageDefinition);
    blocked.onLoad({});
    blocked.togglePrivacy({ detail: { value: ["confirmed"] } });
    blocked.showGuestWarning();
    assert.equal(blocked.data.stage, "choice");
    assert.equal(redirected, "");

    ownerPreview = false;
    auth.saveAuth({ token: "synthetic-account", expiresAt: future, user: { id: "other-account" } });
    assert.equal(auth.getDataOwner(), "authenticated:other-account");
    assert.equal(auth.isGuest(), false);
    auth.clearAuth();
    assert.equal(auth.isGuest(), false, "Logging out must not reactivate the stored guest automatically");
    const afterLogout = openGuestPage();
    assert.equal(afterLogout.data.guestNickname, record.profile.nickname);
    assert.equal(afterLogout.data.guestAvatarPath, getGuestAvatarPath(37));
  });

  check("Legacy avatar fallback stays local and preserves the split profile's appearance", () => {
    const nativeProfile = { nickname: "旧版首字", avatarIndex: 2 };
    storage.set(guestKey, true);
    storage.set(profileKey, nativeProfile);
    const splitProfile = showMe();
    assert.equal(splitProfile.profileNickname, nativeProfile.nickname);
    assert.equal(splitProfile.guestAvatarPath, "");
    assert.equal(splitProfile.guestAvatarStyle, getAvatarStyle(2));

    const savedAvatar = "wxfile://usr/xinqing-legacy-guest-avatar.jpg";
    const setLegacyAvatar = (avatarPath) => {
      storage.set(guestKey, { version: 1, active: true, profile: { ...nativeProfile, avatarPath } });
    };
    setLegacyAvatar(savedAvatar);
    const storedPhoto = showMe();
    assert.equal(storedPhoto.profileNickname, nativeProfile.nickname);
    assert.equal(storedPhoto.guestAvatarPath, savedAvatar);
    const visitor = openGuestPage({ mode: "login" });
    assert.equal(visitor.data.guestAvatarPath, savedAvatar);

    for (const unsafePath of ["https://example.invalid/unapproved-avatar.png", "wxfile://usr/../outside.jpg"]) {
      setLegacyAvatar(unsafePath);
      const legacyProfile = showMe();
      assert.equal(legacyProfile.profileNickname, nativeProfile.nickname);
      assert.equal(legacyProfile.guestAvatarPath, "", "An untrusted avatar path must fall back to the local initial");
    }
  });

  check("Failed guest save keeps the confirmed identity and the user's edits", () => {
    const oldProfile = { nickname: "原来的名字", avatarIndex: 1, illustrationId: 1 };
    storage.set(guestKey, true);
    storage.set(profileKey, oldProfile);
    const visitor = openGuestPage({ mode: "login" });
    visitor.randomizeGuest();
    visitor.inputGuestNickname({ detail: { value: "这次的新昵称" } });
    const intendedAvatar = visitor.data.guestAvatarPath;
    const beforeSave = structuredClone(storage.get(guestKey));
    for (const fault of ["throw", "silent"]) {
      guestWriteFault = fault;
      assert.doesNotThrow(() => visitor.startGuest());
      assert.equal(redirected, "");
      assert.equal(visitor.data.stage, "guestIdentity");
      assert.match(visitor.data.error, /保存|重试/u);
      assert.equal(visitor.data.guestNickname, "这次的新昵称");
      assert.equal(visitor.data.guestAvatarPath, intendedAvatar);
      assert.deepEqual(storage.get(guestKey), beforeSave);
      assert.deepEqual(storage.get(profileKey), oldProfile);
      assert.equal(auth.getGuestProfile()?.nickname, oldProfile.nickname);
    }

    guestWriteFault = "";
    visitor.startGuest();
    assert.equal(redirected, "/pages/home/home");
    const me = showMe();
    assert.equal(me.profileNickname, "这次的新昵称");
    assert.equal(me.guestAvatarPath, intendedAvatar);
  });

  check("A transient post-commit read failure does not make a saved identity appear to fail", () => {
    const visitor = openGuestPage();
    visitor.inputGuestNickname({ detail: { value: "已保存的新昵称" } });
    const intendedAvatar = visitor.data.guestAvatarPath;
    guestWriteFault = "readback";
    visitor.startGuest();
    assert.equal(guestWriteFault, "", "The immediate read after the successful write must have faulted");
    assert.equal(visitor.data.error, "");
    assert.equal(redirected, "/pages/home/home");
    assert.equal(auth.isGuest(), true);
    assert.equal(auth.getGuestProfile()?.nickname, "已保存的新昵称");
    assert.equal(showMe().guestAvatarPath, intendedAvatar);
  });

  check("An old guest page cannot overwrite a newly signed-in account", () => {
    const visitor = openGuestPage();
    visitor.inputGuestNickname({ detail: { value: "未确认的游客" } });
    const nextUser = { id: "signed-in-after-guest", nickname: "正式账号" };
    auth.saveAuth({ token: "synthetic-current-session", expiresAt: future, user: nextUser });
    assert.doesNotThrow(() => visitor.startGuest());
    assert.equal(redirected, "");
    assert.equal(auth.getDataOwner(), `authenticated:${nextUser.id}`);
    assert.equal(auth.getGuestProfile(), null);
    assert.equal(auth.isGuest(), false);
  });

  if (failures.length) throw new AggregateError(failures, "Guest identity regressions");
};

(async () => {
  const page = makePage(); page.onLoad({}); page.showPhoneMethods(); page.loginWechat(); assert.equal(page.data.stage, "choice"); assert.equal(page.data.error, ""); assert.equal(page.data.consentInvalid, true); assert.equal(wechatLoginCalls, 0); assert.equal(wechatPhoneCalls, 0); await settle(); assert.equal(page.data.consentShake, true);
  page.showGuestWarning(); assert.equal(page.data.stage, "choice"); assert.equal(page.data.consentInvalid, true); assert.equal(wechatLoginCalls, 0); assert.equal(wechatPhoneCalls, 0);
  page.togglePrivacy({ detail: { value: ["confirmed"] } }); assert.equal(page.data.consentInvalid, false); page.showWechatPhone(); await settle(); assert.equal(page.data.stage, "wechatPhone");
  nextAuth = { token: "new", expiresAt: future, user: { id: "new", nickname: null, avatarUrl: null } };
  page.handleWechatPhone({ detail: { code: "phone-code" } }); await settle(); assert.equal(wechatPhoneCalls, 1); assert.equal(page.data.stage, "profile"); assert.equal(redirected, ""); assert.equal(page.data.profileNickname, ""); assert.equal(page.data.profileAvatarSelected, false);
  page.cancelProfileEdit(); assert.equal(redirected, "/pages/me/me", "return leaves the registered account intact");
  redirected = "";
  const optionalProfile = makePage(); optionalProfile.onLoad({ mode: "edit" }); assert.equal(optionalProfile.data.stage, "profile");
  optionalProfile.inputNickname({ detail: { value: "" } }); optionalProfile.saveProfile(); assert.equal(updateCalls, 0); assert.match(optionalProfile.data.profileNicknameError, /昵称/u);
  optionalProfile.inputNickname({ detail: { value: "小满" } }); optionalProfile.saveProfile(); assert.equal(updateCalls, 0); assert(optionalProfile.data.profileAvatarError); optionalProfile.chooseWechatAvatar({ detail: { avatarUrl: "wxfile://avatar.jpg" } }); optionalProfile.saveProfile(); await settle(); assert.equal(uploadCalls, 1); assert.deepEqual(updateBody, { nickname: "小满", avatarUploadId: "00000000-0000-4000-8000-000000000001" }); assert.equal(redirected, "/pages/me/me");

  redirected = "";
  const avatarProfile = makePage(); avatarProfile.onLoad({ mode: "edit" }); avatarProfile.chooseWechatAvatar({ detail: { avatarUrl: "wxfile://avatar.jpg" } }); avatarProfile.inputNickname({ detail: { value: "小满" } }); avatarProfile.saveProfile(); await settle();
  assert.equal(uploadCalls, 2); assert.deepEqual(updateBody, { avatarUploadId: "00000000-0000-4000-8000-000000000001" }); assert.equal(redirected, "/pages/me/me");

  storedAuth = { token: "legacy", expiresAt: future, user: { id: "legacy", nickname: null, avatarUrl: null, profileCompletedAt: null } };
  redirected = ""; uploadImpl = () => Promise.reject(Object.assign(new Error("not found"), { statusCode: 404 }));
  const legacyProfile = makePage(); legacyProfile.onLoad({}); assert.equal(redirected, "/pages/me/me", "legacy incomplete sessions must no longer be trapped by profile completion");
  redirected = "";
  const unavailableOptionalProfile = makePage(); unavailableOptionalProfile.onLoad({ mode: "edit" }); unavailableOptionalProfile.chooseWechatAvatar({ detail: { avatarUrl: "wxfile://avatar.jpg" } }); unavailableOptionalProfile.inputNickname({ detail: { value: "小满" } });
  unavailableOptionalProfile.saveProfile(); await settle(); assert.match(unavailableOptionalProfile.data.error, /请稍后重试/u); assert.doesNotMatch(unavailableOptionalProfile.data.error, /放弃登录/u);
  uploadImpl = () => Promise.resolve({ uploadId: "00000000-0000-4000-8000-000000000001" });

  const dormantSms = makePage(); dormantSms.togglePrivacy({ detail: { value: ["confirmed"] } }); dormantSms.showSms(); assert.equal(dormantSms.data.stage, "sms");
  dormantSms.inputPhone({ detail: { value: "13800000000" } }); dormantSms.sendSmsCode(); await settle(); assert.equal(sendCalls, 1);
  dormantSms.onUnload(); dormantSms.inputCode({ detail: { value: "123456" } }); nextAuth = { token: "sms", expiresAt: future, user: { id: "sms", nickname: null, avatarUrl: null } };
  dormantSms.loginSms(); await settle(); assert.equal(loginCalls, 1, "deferred SMS implementation must remain available for a future release");

  const stale = makePage(); const staleAttempt = stale.beginAttempt(); stale.invalidateAttempts(); stale.acceptAuth(staleAttempt, { token: "stale", expiresAt: future, user: { id: "stale", nickname: null, avatarUrl: null, profileCompletedAt: null } }); await settle();
  assert.equal(abandonCalls, 1, "a discarded login result must revoke its server session"); assert.equal(storedAuth?.user?.id, "sms");

  storedAuth = null;
  redirected = "";
  nextAuth = { token: "saved-profile", expiresAt: future, user: { id: "saved", nickname: "小满", avatarUrl: "/avatar/saved", profileCompletedAt: future } };
  const savedProfileLogin = makePage();
  savedProfileLogin.onLoad({ mode: "login" });
  savedProfileLogin.togglePrivacy({ detail: { value: ["confirmed"] } });
  const updatesBeforeRelogin = updateCalls;
  savedProfileLogin.loginWechat();
  await settle();
  assert.equal(wechatLoginCalls, 1);
  assert.equal(storedAuth.user.id, "saved");
  assert.equal(redirected, "/pages/me/me", "A successful login with a saved complete profile skips the setup page");
  assert.equal(updateCalls, updatesBeforeRelogin, "Re-login must not overwrite saved profile data");
  checkGuestIdentity();
  console.log("Unified auth-flow checks passed.");
})().catch((error) => { console.error(error); process.exitCode = 1; });
