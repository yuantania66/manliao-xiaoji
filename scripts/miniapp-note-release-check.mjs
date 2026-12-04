import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const storage = new Map();
const removedFiles = [];
global.wx = {
  env: { USER_DATA_PATH: "/user-data" },
  getStorageSync: (key) => storage.get(key),
  setStorageSync: (key, value) => storage.set(key, value),
  removeStorageSync: (key) => storage.delete(key),
  getAccountInfoSync: () => ({ miniProgram: { envVersion: "release" } }),
  showToast: () => undefined,
  getFileSystemManager: () => ({
    saveFile: ({ tempFilePath, success }) => success({ savedFilePath: `/user-data/${tempFilePath.split("/").pop()}` }),
    unlink: ({ filePath }) => removedFiles.push(filePath)
  })
};
global.getApp = () => ({ globalData: {} });

const apiConfigPath = require.resolve("../miniprogram-project/config/api.js");
const apiConfig = require(apiConfigPath);
const productionApiConfig = { ...apiConfig };
const stagingModule = { exports: {} };
runInNewContext(readFileSync(apiConfigPath, "utf8").replace("const STAGING_TRIAL_BUILD = false;", "const STAGING_TRIAL_BUILD = true;"), {
  module: stagingModule,
  get wx() { return global.wx; }
});
const stagingConfig = stagingModule.exports;
assert.equal(stagingConfig.isPinnedStagingPreview, true);
apiConfig.getApiBaseUrl = () => (apiConfig.isPinnedStagingPreview ? stagingConfig : productionApiConfig).getApiBaseUrl();

const local = require("../miniprogram-project/utils/local-data.js");
const auth = require("../miniprogram-project/utils/auth.js");
const withOwner = (draft, owner) => ({ ...draft, owner });
assert.equal(auth.getDataOwner(), "none");
assert.equal(local.readNoteDraft("none"), null);
const draft = { content: "未完成", mediaItems: [], selectedMood: null, clientRequestId: "request-1" };

storage.set("xinqingMiniNoteDraft:v1", draft);
assert.equal(local.readNoteDraft("none"), null, "an unowned legacy draft must not migrate without an identity");
assert.deepEqual(storage.get("xinqingMiniNoteDraft:v1"), draft);
auth.enterGuest();
assert.deepEqual(local.readNoteDraft("guest"), withOwner(draft, "guest"));
assert.equal(storage.has("xinqingMiniNoteDraft:v1"), false);

storage.clear();
auth.saveAuth({ token: "migration-token", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "migration-user" } });
storage.set("xinqingMiniNoteDraft:v1", draft);
assert.deepEqual(local.readNoteDraft("authenticated:migration-user"), withOwner(draft, "authenticated:migration-user"));
assert.equal(storage.has("xinqingMiniNoteDraft:v1"), false);

storage.clear();
auth.enterGuest();
const existingDraft = { ...draft, content: "已有新版", clientRequestId: "existing-v2" };
storage.set("xinqingMiniNoteDraft:v1", draft);
assert.equal(local.writeNoteDraft(existingDraft, "guest"), true);
assert.deepEqual(local.readNoteDraft("guest"), withOwner(existingDraft, "guest"), "an existing v2 draft must win");
assert.deepEqual(storage.get("xinqingMiniNoteDraft:v1"), draft, "an existing v2 draft must not consume legacy data");

storage.clear();
auth.enterGuest();
storage.set("xinqingMiniNoteDraft:v1", draft);
const migrationSetStorageSync = wx.setStorageSync;
wx.setStorageSync = (key, value) => {
  if (key === "xinqingMiniNoteDraft:v2:guest") throw new Error("v2 unavailable");
  return migrationSetStorageSync(key, value);
};
assert.equal(local.readNoteDraft("guest"), null);
assert.deepEqual(storage.get("xinqingMiniNoteDraft:v1"), draft, "failed v2 write must preserve v1");
assert.equal(storage.get("xinqingMiniNoteDraft:v1:owner"), "guest", "failed migration must retain its owner claim");
wx.setStorageSync = migrationSetStorageSync;
auth.saveAuth({ token: "other-token", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "other-user" } });
assert.equal(local.readNoteDraft("authenticated:other-user"), null, "a failed guest migration must not expose v1 to another owner");
assert.deepEqual(storage.get("xinqingMiniNoteDraft:v1"), draft);

storage.clear();
auth.enterGuest();
storage.set("xinqingMiniNoteDraft:v1", draft);
const migrationRemoveStorageSync = wx.removeStorageSync;
wx.removeStorageSync = (key) => {
  if (key === "xinqingMiniNoteDraft:v1") throw new Error("legacy cleanup unavailable");
  return migrationRemoveStorageSync(key);
};
assert.deepEqual(local.readNoteDraft("guest"), withOwner(draft, "guest"));
assert.deepEqual(storage.get("xinqingMiniNoteDraft:v1"), draft, "failed legacy cleanup must preserve v1");
assert.equal(storage.get("xinqingMiniNoteDraft:v1:owner"), "guest");
wx.removeStorageSync = migrationRemoveStorageSync;
auth.saveAuth({ token: "other-token", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "other-user" } });
assert.equal(local.readNoteDraft("authenticated:other-user"), null, "a retained v1 must stay bound to its claimed owner");

storage.clear();
auth.enterGuest();
storage.set("xinqingMiniNoteDraft:v1", draft);
wx.removeStorageSync = (key) => key === "xinqingMiniNoteDraft:v1" ? undefined : migrationRemoveStorageSync(key);
assert.deepEqual(local.readNoteDraft("guest"), withOwner(draft, "guest"));
assert.deepEqual(storage.get("xinqingMiniNoteDraft:v1"), draft, "a silent legacy cleanup failure must leave v1 intact");
assert.equal(storage.get("xinqingMiniNoteDraft:v1:owner"), "guest", "a silent cleanup failure must retain the owner claim");
wx.removeStorageSync = migrationRemoveStorageSync;
auth.saveAuth({ token: "silent-other-token", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "silent-other-user" } });
assert.equal(local.readNoteDraft("authenticated:silent-other-user"), null, "silently retained v1 must not be claimable by B");

storage.clear();
auth.enterGuest();
const corruptLegacy = { content: 1, mediaItems: "bad" };
storage.set("xinqingMiniNoteDraft:v1", corruptLegacy);
assert.equal(local.readNoteDraft("guest"), null);
assert.deepEqual(storage.get("xinqingMiniNoteDraft:v1"), corruptLegacy);
assert.equal(storage.has("xinqingMiniNoteDraft:v2:guest"), false);

storage.clear();
assert.equal(local.writeNoteDraft(draft, "none"), true);
assert.deepEqual(local.readNoteDraft("none"), withOwner(draft, "none"));
local.clearNoteDraft("none");
assert.equal(local.readNoteDraft("none"), null);
storage.set("xinqingMiniNoteDraft:v2:none", { content: 1, mediaItems: "bad", owner: "none" });
assert.equal(local.readNoteDraft("none"), null);
storage.set("xinqingMiniNoteDraft:v2:none", { content: "伪造路径", mediaItems: [{ type: "image", url: "/user-data/private.txt", thumbUrl: "/different" }], clientRequestId: "bad-media", owner: "none" });
assert.equal(local.readNoteDraft("none"), null);
storage.set("xinqingMiniNoteDraft:v2:none", withOwner(draft, "guest"));
assert.equal(local.readNoteDraft("none"), null, "a forged owner must fail closed");
const workingSetStorageSync = wx.setStorageSync;
wx.setStorageSync = () => { throw new Error("storage unavailable"); };
assert.equal(local.writeNoteDraft(draft, "none"), false);
assert.equal(local.createNote({ content: "must fail closed" }), null);
assert.equal(local.updateNote("note-1", "must fail closed"), null);
wx.setStorageSync = workingSetStorageSync;

const [nonePath] = await local.persistNoteDraftImages(["/tmp/none.jpg"], "none");
assert.equal(nonePath, "/user-data/none.jpg");
auth.enterGuest();
storage.set("xinqingMiniGuestNotes", [{ id: "note-1", content: "a" }, null, { content: "bad" }]);
assert.deepEqual(local.readNotes().map((item) => item.id), ["note-1"]);
assert.equal(local.updateNote("note-1", "b").content, "b");
const [guestPath] = await local.persistNoteDraftImages(["/tmp/guest.jpg"], "guest");
assert.equal(guestPath, "/user-data/guest.jpg");
const restartDraft = { content: "重启后仍在", mediaItems: [{ type: "image", url: "/user-data/authenticated.jpg", thumbUrl: "/user-data/authenticated.jpg", duration: 0 }], selectedMood: null, clientRequestId: "stable-request" };
assert.equal(local.writeNoteDraft(restartDraft, "guest"), true);
assert.deepEqual(local.readNoteDraft("guest"), withOwner(restartDraft, "guest"));

const requestModule = require("../miniprogram-project/utils/request.js");
const originalNoteRequest = requestModule.request;
const originalWx = global.wx;
apiConfig.isPinnedStagingPreview = stagingConfig.isPinnedStagingPreview;
apiConfig.isPinnedStagingTrial = stagingConfig.isPinnedStagingTrial;
const searchRequests = [];
const searchNavigations = [];
const searchToasts = [];
const thumbnailRequests = [];
const deletedThumbnails = [];
let noteFixtureEnv = "develop";
global.wx = {
  ...originalWx,
  getAccountInfoSync: () => ({ miniProgram: { envVersion: noteFixtureEnv } }),
  getSystemInfoSync: () => ({ windowWidth: 375, screenHeight: 812 }),
  getMenuButtonBoundingClientRect: () => ({ top: 28, bottom: 60, left: 280 }),
  request(options) {
    assert.match(options.url, /^https:\/\/staging\.manliaoxiaoji\.com\/api\/notes/);
    searchRequests.push(options);
  },
  downloadFile: (options) => thumbnailRequests.push(options),
  getFileSystemManager: () => ({ ...originalWx.getFileSystemManager(), unlink: ({ filePath }) => deletedThumbnails.push(filePath) }),
  navigateTo: ({ url }) => searchNavigations.push(url),
  showToast: ({ title }) => searchToasts.push(title)
};
let searchPageDefinition;
global.Page = (page) => { searchPageDefinition = page; };
require("../miniprogram-project/pages/note-search/note-search.js");
const searchPage = {
  ...searchPageDefinition,
  data: { ...searchPageDefinition.data },
  setData(values) { Object.assign(this.data, values); }
};
const signInForSearch = (id, token = id) => auth.saveAuth({ token, user: { id }, expiresAt: "2999-01-01T00:00:00.000Z" });
const inputSearch = (value) => searchPage.onInput({ detail: { value } });
const searchHit = { id: "fixture-note", content: "合成小记", recordDate: "2026-11-25" };
const respondToSearch = (pending, items = [searchHit], total = items.length) => pending.success({ statusCode: 200, data: { ok: true, data: { items, total } } });
const settleSearch = () => new Promise((resolve) => setImmediate(resolve));
const tapSearchResult = (generation) => searchPage.openResult({ currentTarget: { dataset: { id: searchHit.id, generation } } });

signInForSearch("search-a");
searchPage.onLoad();
searchPage.onShow?.();
inputSearch("合成小记");
const searchBeforeExpiry = searchRequests.shift();
const expiredSearchSession = requestModule.request({ url: "/api/notes" });
searchRequests.shift().success({ statusCode: 401, data: {} });
await assert.rejects(expiredSearchSession, { statusCode: 401 });
respondToSearch(searchBeforeExpiry);
await settleSearch();
assert.equal(auth.getAuth(), null);
assert.deepEqual(searchPage.data.results, [], "A late search must not reveal old notes after another request logs the user out");
assert.match(searchPage.data.statusText, /请先登录/);

signInForSearch("search-a");
searchPage.onShow();
inputSearch("合成小记");
assert.equal(searchPage.data.isSearching, true);
const firstSearchPage = searchRequests.shift();
assert.match(firstSearchPage.url, /page=1&pageSize=100/);
const fullSearchPage = Array.from({ length: 100 }, (_, i) => ({ ...searchHit, id: `earlier-${i}`, content: "其他小记" }));
respondToSearch(firstSearchPage, fullSearchPage, 101);
await settleSearch();
const secondSearchPage = searchRequests.shift();
assert.match(secondSearchPage.url, /page=2&pageSize=100/);
respondToSearch(secondSearchPage, [searchHit], 101);
await settleSearch();
assert.equal(searchPage.data.isSearching, false);
assert.equal(searchPage.data.results[0].id, searchHit.id);
const initialRender = searchPage.data.resultGeneration;
tapSearchResult(initialRender);
assert.deepEqual(searchNavigations, ["/pages/note-detail/note-detail?id=fixture-note&date=2026-11-25"]);

inputSearch("离开前的搜索");
const delayedHiddenSearch = searchRequests.shift();
searchPage.onHide();
assert.deepEqual(searchPage.data.results, []);
searchPage.onShow();
assert.equal(searchPage.data.query, "离开前的搜索");
const delayedAccountSearch = searchRequests.shift();
signInForSearch("search-a", "new-session-same-user");
respondToSearch(delayedAccountSearch);
await settleSearch();
assert.deepEqual(searchPage.data.results, [], "Signing in again as the same account invalidates its older request");

inputSearch("合成小记");
const beforeSwitch = searchRequests.shift();
const secondExpiry = requestModule.request({ url: "/api/notes" });
searchRequests.shift().success({ statusCode: 401, data: {} });
await assert.rejects(secondExpiry, { statusCode: 401 });
signInForSearch("search-b");
searchPage.onShow();
inputSearch("合成小记");
respondToSearch(searchRequests.shift());
await settleSearch();
assert.equal(searchPage.data.results[0].id, searchHit.id);
respondToSearch(delayedHiddenSearch);
respondToSearch(beforeSwitch, fullSearchPage, 101);
await settleSearch();
assert.equal(searchRequests.length, 0, "An older full page must not dispatch the next page under the new account");
assert.equal(auth.getAuth().user.id, "search-b");
assert.equal(searchPage.data.results.length, 1, "Older responses must not clear a fresh search on another account");
tapSearchResult(initialRender);
assert.equal(searchNavigations.length, 1, "An old tap cannot be retargeted to an identical ID in a new render");

const currentRender = searchPage.data.resultGeneration;
signInForSearch("search-c");
tapSearchResult(currentRender);
assert.deepEqual(searchPage.data.results, [], "Tapping after the account changes must clear the old rows");
assert.equal(searchNavigations.length, 1);
inputSearch("找不到");
respondToSearch(searchRequests.shift(), []);
await settleSearch();
assert.equal(searchPage.data.showEmpty, true);
inputSearch("网络失败");
searchRequests.shift().fail();
await settleSearch();
assert.match(searchPage.data.statusText, /网络/);
assert.equal(searchToasts.length, 1);

auth.clearAuth();
assert.throws(() => auth.enterGuest(), /暂不开放游客模式/);
noteFixtureEnv = "release";
auth.enterGuest();
const previousGuestNotes = local.readNotes();
const guestSearchFixture = local.createNote({ content: "仅本机的合成小记" });
assert(guestSearchFixture);
searchPage.onShow();
inputSearch("仅本机");
assert.equal(searchPage.data.results[0].id, guestSearchFixture.id);
assert.equal(searchRequests.length, 0, "Guest search stays on the device");

let historyPageDefinition;
global.Page = (page) => { historyPageDefinition = page; };
require("../miniprogram-project/pages/note-history/note-history.js");
const createHistoryPage = (date) => {
  const page = {
    ...historyPageDefinition,
    data: { ...historyPageDefinition.data },
    setData(values, done) {
      for (const [key, value] of Object.entries(values)) {
        const thumbnail = /^notes\[(\d+)\]\.thumbUrl$/.exec(key);
        if (thumbnail) this.data.notes[Number(thumbnail[1])].thumbUrl = value;
        else this.data[key] = value;
      }
      done?.();
    }
  };
  page.onLoad({ date });
  page.onShow();
  return page;
};
const takeHistoryRequest = (pageNumber) => {
  const pending = searchRequests.shift();
  const params = new URL(pending.url).searchParams;
  assert.equal(params.get("date"), searchHit.recordDate);
  assert.equal(params.get("page"), String(pageNumber));
  return pending;
};
const tapHistoryResult = (page, generation) => page.openNote({ currentTarget: { dataset: { id: searchHit.id, generation } } });

noteFixtureEnv = "develop";
signInForSearch("history-a");
const historyPage = createHistoryPage(searchHit.recordDate);
const historyBeforeExpiry = takeHistoryRequest(1);
const expiredHistorySession = requestModule.request({ url: "/api/notes" });
searchRequests.shift().success({ statusCode: 401, data: {} });
await assert.rejects(expiredHistorySession, { statusCode: 401 });
respondToSearch(historyBeforeExpiry);
await settleSearch();
assert.equal(auth.getAuth(), null);
assert.deepEqual(historyPage.data.notes, [], "An expired account's late history result must stay hidden");
assert.match(historyPage.data.statusText, /请先登录/);

signInForSearch("history-a");
historyPage.onShow();
const historyImageNote = { ...searchHit, mediaUrls: ["https://staging.manliaoxiaoji.com/api/uploads/notes/fixture-image"] };
respondToSearch(takeHistoryRequest(1), [historyImageNote]);
await settleSearch();
assert.deepEqual(historyPage.data.notes.map(({ id }) => id), [searchHit.id]);
const lateThumbnailA = thumbnailRequests.shift();
assert.equal(lateThumbnailA.header.Authorization, "Bearer history-a");
const initialHistoryRender = historyPage.data.resultGeneration;
const initialHistoryNavigationCount = searchNavigations.length;
tapHistoryResult(historyPage, initialHistoryRender);
assert.equal(searchNavigations.at(-1), "/pages/note-detail/note-detail?id=fixture-note&date=2026-11-25");
historyPage.onInput({ detail: { value: "仅 A 的筛选" } });
const fullHistoryBeforeSwitch = takeHistoryRequest(1);

signInForSearch("history-b");
historyPage.onShow();
assert.equal(historyPage.data.query, "");
assert.deepEqual(historyPage.data.notes, [], "The new account must start loading without the old account's rows");
assert.equal(historyPage.data.isLoading, true);
respondToSearch(takeHistoryRequest(1), fullSearchPage, 101);
await settleSearch();
respondToSearch(takeHistoryRequest(2), [historyImageNote], 101);
await settleSearch();
assert.equal(historyPage.data.notes.length, 101, "The current account retains full, date-filtered pagination");
const currentThumbnailB = thumbnailRequests.shift();
assert.equal(currentThumbnailB.header.Authorization, "Bearer history-b");
currentThumbnailB.success({ statusCode: 200, tempFilePath: "/tmp/ui326-thumb-new" });
lateThumbnailA.success({ statusCode: 200, tempFilePath: "/tmp/ui326-thumb-old" });
respondToSearch(fullHistoryBeforeSwitch, fullSearchPage, 101);
await settleSearch();
assert.equal(searchRequests.length, 0, "An outdated history page must not fetch its next page as the new account");
assert.equal(auth.getAuth().user.id, "history-b");
assert.equal(historyPage.data.notes.length, 101);
assert.equal(historyPage.data.notes.at(-1).thumbUrl, "/tmp/ui326-thumb-new");
assert(deletedThumbnails.includes("/tmp/ui326-thumb-old"));
historyPage.onThumbError({ currentTarget: { dataset: { id: searchHit.id, generation: initialHistoryRender } } });
assert.equal(historyPage.data.notes.at(-1).thumbUrl, "/tmp/ui326-thumb-new", "Old image errors must not remove the current account's thumbnail");
tapHistoryResult(historyPage, initialHistoryRender);
assert.equal(searchNavigations.length, initialHistoryNavigationCount + 1, "A queued tap must not retarget to the same ID rendered by the new account");
tapHistoryResult(historyPage, historyPage.data.resultGeneration);
assert.equal(searchNavigations.length, initialHistoryNavigationCount + 2);

historyPage.onInput({ detail: { value: "返回后继续筛选" } });
const historyBeforeHide = takeHistoryRequest(1);
historyPage.onHide();
respondToSearch(historyBeforeHide, fullSearchPage, 101);
await settleSearch();
assert.deepEqual(historyPage.data.notes, []);
assert.equal(searchRequests.length, 0);
historyPage.onShow();
assert.equal(historyPage.data.query, "返回后继续筛选");
takeHistoryRequest(1).fail();
await settleSearch();
assert.match(historyPage.data.statusText, /网络/);
assert.equal(historyPage.data.isLoading, false);
assert(deletedThumbnails.includes("/tmp/ui326-thumb-new"));

historyPage.onShow();
takeHistoryRequest(1).success({ statusCode: 401, data: {} });
await settleSearch();
assert.match(historyPage.data.statusText, /登录状态已过期/);
assert.equal(historyPage.data.isLoading, false);
assert.equal(auth.getAuth(), null);

auth.clearAuth();
noteFixtureEnv = "release";
auth.enterGuest();
const guestHistoryPage = createHistoryPage(guestSearchFixture.dateKey);
assert(guestHistoryPage.data.notes.some(({ id }) => id === guestSearchFixture.id));
assert.match(guestHistoryPage.data.statusText, /游客/);
assert.equal(searchRequests.length, 0, "Guest history stays on the device");

assert(local.writeNotes(previousGuestNotes));
global.wx = originalWx;
apiConfig.isPinnedStagingPreview = productionApiConfig.isPinnedStagingPreview;
apiConfig.isPinnedStagingTrial = productionApiConfig.isPinnedStagingTrial;
assert.equal(apiConfig.getApiBaseUrl(), "https://manliaoxiaoji.com");

const uploads = require("../miniprogram-project/api/uploads.js");
const cleanupUrls = ["https://manliaoxiaoji.com/api/uploads/notes/orphan-1"];
auth.saveAuth({ token: "cleanup-user-1", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "user-1" } });
requestModule.request = async () => { throw new Error("401"); };
await assert.rejects(uploads.cleanupOrQueueNoteUploads(cleanupUrls));
assert.deepEqual(local.readPendingUploadCleanup(), cleanupUrls);
auth.clearAuth();
auth.enterGuest();
assert.deepEqual(local.readPendingUploadCleanup(), [], "Guest cannot read the signed-in account's upload cleanup queue");
assert.deepEqual(local.readNoteDraft("guest"), withOwner(restartDraft, "guest"));
auth.saveAuth({ token: "real-token", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "user-1" } });
assert.equal(auth.getDataOwner(), "authenticated:user-1");
assert.deepEqual(local.readNotes(), [], "account must not read guest notes through local storage helpers");
assert.equal(local.readNoteDraft("authenticated:user-1"), null, "account must not see guest draft");
assert.equal(local.readNoteDraft("guest"), null, "inactive guest owner must fail closed");
const accountDraft = { content: "账号草稿", mediaItems: [], selectedMood: null, clientRequestId: "account-request" };
assert.equal(local.writeNoteDraft(accountDraft, "authenticated:user-1"), true);
auth.saveAuth({ token: "refreshed-token", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "user-1" } });
assert.deepEqual(local.readNoteDraft("authenticated:user-1"), withOwner(accountDraft, "authenticated:user-1"));
auth.clearAuth();
auth.enterGuest();
assert.deepEqual(local.readNoteDraft("guest"), withOwner(restartDraft, "guest"), "returning guest must recover its own draft");
auth.saveAuth({ token: "cleanup-token", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "user-1" } });
requestModule.request = async () => ({});
assert.equal(await uploads.retryPendingNoteUploadCleanup(), true);
assert.deepEqual(local.readPendingUploadCleanup(), []);
assert.equal(await uploads.retryPendingNoteUploadCleanup(), false);
local.addPendingUploadCleanup([...cleanupUrls, ...cleanupUrls]);
assert.deepEqual(local.readPendingUploadCleanup(), cleanupUrls);
requestModule.request = async () => { throw new Error("network"); };
await assert.rejects(uploads.retryPendingNoteUploadCleanup());
assert.deepEqual(local.readPendingUploadCleanup(), cleanupUrls);
local.removePersistedNoteImage("/tmp/not-owned.jpg");
local.removePersistedNoteImage("/user-data/no-longer-referenced.jpg");
assert.deepEqual(removedFiles, ["/user-data/no-longer-referenced.jpg"]);
local.removePendingUploadCleanup(cleanupUrls);
const manyUrls = Array.from({ length: 108 }, (_, index) => `https://manliaoxiaoji.com/api/uploads/notes/00000000-0000-0000-0000-${String(index).padStart(12, "0")}?token=opaque`);
local.addPendingUploadCleanup([...manyUrls, ...manyUrls]);
assert.deepEqual(local.readPendingUploadCleanup(), manyUrls);
requestModule.request = async () => { throw new Error("network"); };
await assert.rejects(uploads.retryPendingNoteUploadCleanup());
assert.deepEqual(local.readPendingUploadCleanup(), manyUrls);
const cleanupBatchSizes = [];
const cleanedUrls = [];
requestModule.request = async ({ data }) => { cleanupBatchSizes.push(data.urls.length); cleanedUrls.push(...data.urls); return {}; };
assert.equal(await uploads.retryPendingNoteUploadCleanup(), true);
assert.deepEqual(cleanupBatchSizes, Array(12).fill(9));
assert.deepEqual(cleanedUrls, manyUrls);
assert.equal(new Set(cleanedUrls).size, 108);
assert.deepEqual(local.readPendingUploadCleanup(), []);

const note = readFileSync("miniprogram-project/pages/note/note.js", "utf8");
const detail = readFileSync("miniprogram-project/pages/note-detail/note-detail.js", "utf8");
const search = readFileSync("miniprogram-project/pages/note-search/note-search.js", "utf8");
const notesApi = readFileSync("miniprogram-project/api/notes.js", "utf8");
const uploadsApi = readFileSync("miniprogram-project/api/uploads.js", "utf8");
assert.match(note, /readNoteDraft\(owner\)/);
assert.match(note, /writeNoteDraft\(/);
assert.match(note, /if \(this\.draftCommitted\) return/);
assert.match(note, /this\.draftCommitted = true;\s*clearNoteDraft\(owner\)/);
assert.match(note, /clientRequestId:\s*this\.data\.clientRequestId/);
assert.match(note, /clientRequestId:\s*draft \? draft\.clientRequestId : createRequestId\(\)/);
assert.match(note, /clientRequestId:\s*createRequestId\(\)/);
assert.match(note, /persistNoteDraftImages\(selected\.map/);
assert.match(note, /cleanupOrQueueNoteUploads\(cleanupUrls, authority\)/);
assert.match(note, /retryPendingNoteUploadCleanup\(\)/);
assert.match(note, /草稿已保存在本机，请重新登录/);
assert.match(note, /小记无法保存在本机/);
assert.match(detail, /updateNote\(this\.data\.note\.id, content\)/);
assert.match(detail, /isUpdating/);
assert.match(search, /dateKey:\s*note\.recordDate/);
assert.match(notesApi, /listAllNotes/);
assert.match(notesApi, /pageSize = 100/);
assert.match(uploadsApi, /method:\s*"DELETE"/);
assert.match(uploadsApi, /error\.uploadedUrls/);
assert.match(uploadsApi, /addPendingUploadCleanup\(urls, cleanupOwner\(authority\)\)/);

const layout = require("../miniprogram-project/utils/layout.js");
layout.getSafeLayout = () => ({
  pageTop: 0,
  backTop: 0,
  actionTop: 0,
  actionRight: 0,
  panelTop: 0
});
let notePageDefinition;
global.Page = (value) => { notePageDefinition = value; };
const notePagePath = require.resolve("../miniprogram-project/pages/note/note.js");
delete require.cache[notePagePath];
require(notePagePath);
const createNotePage = () => {
  const page = { ...notePageDefinition, data: { ...notePageDefinition.data } };
  page.setData = (next) => Object.assign(page.data, next);
  return page;
};
auth.clearAuth();
auth.enterGuest();
local.clearNoteDraft("guest");
const firstNewPage = createNotePage();
firstNewPage.onLoad({});
const secondNewPage = createNotePage();
secondNewPage.onLoad({});
assert.notEqual(firstNewPage.data.clientRequestId, secondNewPage.data.clientRequestId);
assert.match(firstNewPage.data.clientRequestId, /^mini-note-/);
const stableDraft = { content: "继续写", mediaItems: [], selectedMood: null, clientRequestId: "stable-retry-id" };
assert.equal(local.writeNoteDraft(stableDraft, "guest"), true);
const resumedPage = createNotePage();
resumedPage.onLoad({});
assert.equal(resumedPage.data.clientRequestId, "stable-retry-id");

let chooseMediaSuccess;
let delayedSaveSuccess;
const immediateFileSystemManager = wx.getFileSystemManager;
wx.chooseMedia = ({ success }) => { chooseMediaSuccess = success; };
wx.getFileSystemManager = () => ({
  saveFile: ({ success }) => { delayedSaveSuccess = success; },
  unlink: ({ filePath }) => removedFiles.push(filePath)
});
const delayedImagePage = createNotePage();
delayedImagePage.onLoad({});
delayedImagePage.chooseMedia();
chooseMediaSuccess({ tempFiles: [{ tempFilePath: "/tmp/late-a.jpg" }] });
assert.equal(typeof delayedSaveSuccess, "function");
auth.saveAuth({ token: "user-b-token", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "user-b" } });
delayedImagePage.onShow();
assert.equal(delayedImagePage.data.content, "", "user B must not see user A draft text");
delayedSaveSuccess({ savedFilePath: "/user-data/late-a.jpg" });
await new Promise((resolve) => setImmediate(resolve));
assert.equal(delayedImagePage.data.mediaItems.length, 0, "late user A image must not enter user B draft");
assert.ok(removedFiles.includes("/user-data/late-a.jpg"), "late persisted image must be deleted");
assert.equal(local.readNoteDraft("authenticated:user-b"), null);
auth.clearAuth();
auth.enterGuest();
assert.deepEqual(local.readNoteDraft("guest"), withOwner(stableDraft, "guest"), "guest draft must survive A to B and return");
wx.getFileSystemManager = immediateFileSystemManager;

// Exercise the actual note page, upload and request adapters with in-memory responses.
requestModule.request = originalNoteRequest;
const photoTransfers = [];
const photoPosts = [];
const photoCleanups = [];
const noteSaveStorage = global.wx;
let openedSavedHistory = 0;
global.wx = {
  ...originalWx,
  getAccountInfoSync: () => ({ miniProgram: { envVersion: "develop" } }),
  uploadFile: (options) => photoTransfers.push(options),
  request(options) {
    if (options.method === "DELETE") {
      assert.match(options.url, /\/api\/uploads\/notes$/);
      photoCleanups.push(options);
      options.success({ statusCode: 200, data: { ok: true, data: { deleted: options.data.urls.length } } });
    } else {
      assert.equal(options.method, "POST");
      assert.match(options.url, /\/api\/notes$/);
      photoPosts.push(options);
    }
  }
};
const createPhotoPage = () => {
  const page = createNotePage();
  page.openSavedHistory = () => { openedSavedHistory += 1; };
  page.onLoad({});
  page.onShow();
  return page;
};
const startPhoto = async (page, text, suffix) => {
  const path = `/user-data/photo-${suffix}.jpg`;
  const before = photoTransfers.length;
  page.setData({ mediaItems: [{ type: "image", url: path, thumbUrl: path }], hasMedia: true, mediaCount: 1 });
  page.onInput({ detail: { value: text } });
  page.saveNote();
  await settleSearch();
  assert.equal(photoTransfers.length, before + 1);
  const url = `https://manliaoxiaoji.com/api/uploads/notes/fixture-${suffix}?token=fixture`;
  photoTransfers.at(-1).success({ statusCode: 200, data: JSON.stringify({ ok: true, data: { items: [{ url }] } }) });
  await settleSearch();
  return photoPosts.at(-1);
};
const finishPhoto = (request) => request.success({ statusCode: 200, data: { ok: true, data: {
  id: "persisted-note", content: request.data.content, mediaUrls: request.data.mediaUrls, recordDate: request.data.recordDate
} } });
const originalNoteClock = Date.now;
try {
  signInForSearch("photo-a");
  Date.now = () => Date.parse("2026-11-26T15:59:00.000Z");
  const beforeTimeout = createPhotoPage();
  const committedRequest = await startPhoto(beforeTimeout, "合成照片小记", "first");
  assert.equal(committedRequest.data.recordDate, "2026-11-26");
  committedRequest.fail({ errMsg: "request:fail timeout" });
  await settleSearch();
  assert.match(beforeTimeout.data.statusText, /保存结果暂时无法确认/);
  assert.equal(photoCleanups.length, 0, "Never discard media after an unconfirmed save");
  beforeTimeout.onUnload();

  Date.now = () => Date.parse("2026-11-26T16:01:00.000Z");
  const reopened = createPhotoPage();
  reopened.saveNote();
  await settleSearch();
  const replay = photoPosts.at(-1);
  assert.notEqual(replay, committedRequest);
  assert.deepEqual(replay.data, committedRequest.data, "Reopening across midnight retries the original photo payload verbatim");
  assert.equal(photoTransfers.length, 1, "Do not upload the snapshot again");
  replay.success({ statusCode: 400, data: { ok: false, error: { code: "VALIDATION_ERROR", message: "图片已被使用" } } });
  await settleSearch();
  assert.match(reopened.data.statusText, /保存结果暂时无法确认/);
  assert.equal(photoCleanups.length, 0, "An older server's validation reply can race with the original commit");
  reopened.saveNote();
  await settleSearch();
  const finalReplay = photoPosts.at(-1);
  assert.notEqual(finalReplay, replay);
  assert.deepEqual(finalReplay.data, committedRequest.data);
  assert.equal(photoTransfers.length, 1);
  finishPhoto(finalReplay);
  await settleSearch();
  assert.equal(openedSavedHistory, 1);
  assert.equal(local.readNoteDraft("authenticated:photo-a"), null);
  assert.equal(photoCleanups.length, 0);

  const falseResponsePage = createPhotoPage();
  const falseResponse = await startPhoto(falseResponsePage, "合成回执损坏的照片小记", "false-response");
  falseResponse.success({ statusCode: 400, data: "<html>intermediary</html>" });
  await settleSearch();
  assert.match(falseResponsePage.data.statusText, /保存结果暂时无法确认/);
  assert.equal(photoCleanups.length, 0, "HTML 400 cannot authorize cleanup");
  falseResponsePage.saveNote();
  await settleSearch();
  photoPosts.at(-1).success({ statusCode: 200, data: { ok: true, data: { id: "unrelated" } } });
  await settleSearch();
  assert.match(falseResponsePage.data.statusText, /保存结果暂时无法确认/);
  falseResponsePage.saveNote();
  await settleSearch();
  photoPosts.at(-1).success({ statusCode: 409, data: { ok: false, error: { code: "CONFLICT", message: "该保存请求已用于另一份小记" } } });
  await settleSearch();
  assert.match(falseResponsePage.data.statusText, /该保存请求已用于另一份小记/);
  assert.equal(photoCleanups.length, 0, "A conflicting request cannot authorize deleting media");
  assert.deepEqual(photoPosts.at(-1).data, falseResponse.data);
  assert.equal(photoTransfers.length, 2);

  signInForSearch("photo-b");
  const other = createPhotoPage();
  assert.equal(other.data.hasContent, false);
  assert.notEqual(other.data.clientRequestId, falseResponse.data.clientRequestId);
  const rejected = await startPhoto(other, "合成明确被拒的小记", "rejected");
  rejected.success({ statusCode: 400, data: { ok: false, error: { code: "VALIDATION_ERROR", message: "图片不属于当前用户" } } });
  await settleSearch();
  assert.deepEqual(photoCleanups.at(-1).data.urls, rejected.data.mediaUrls);
  assert.equal(photoCleanups.at(-1).header.Authorization, "Bearer photo-b");
  assert.equal(other.data.content, "合成明确被拒的小记");
  assert.equal(local.readNoteDraft("authenticated:photo-b").pendingSave, undefined);

  const editedPage = createPhotoPage();
  const beforeEdit = await startPhoto(editedPage, "照片原草稿", "edited");
  editedPage.onInput({ detail: { value: "继续编辑的草稿" } });
  finishPhoto(beforeEdit);
  await settleSearch();
  assert.equal(openedSavedHistory, 1, "Confirming the submitted version must not navigate away from new edits");
  assert.equal(editedPage.data.content, "继续编辑的草稿");
  assert.notEqual(editedPage.data.clientRequestId, beforeEdit.data.clientRequestId);
  assert.equal(local.readNoteDraft("authenticated:photo-b").content, "继续编辑的草稿");

  const changingAccounts = await startPhoto(editedPage, "换号前的小记", "late-account");
  const beforeSwitchCleanup = photoCleanups.length;
  signInForSearch("photo-c");
  editedPage.onShow();
  changingAccounts.success({ statusCode: 400, data: { ok: false, error: { code: "VALIDATION_ERROR", message: "图片不属于当前用户" } } });
  await settleSearch();
  assert.equal(editedPage.data.content, "");
  assert.equal(photoCleanups.length, beforeSwitchCleanup, "An older account receipt cannot clear or clean a draft after switching accounts");
  assert.equal(local.readNoteDraft("authenticated:photo-c"), null);
  signInForSearch("photo-b");
  assert.equal(local.readNoteDraft("authenticated:photo-b").pendingSave.clientRequestId, changingAccounts.data.clientRequestId);

  signInForSearch("photo-two-composers");
  const firstComposer = createPhotoPage();
  const firstComposerPost = await startPhoto(firstComposer, "第一个页面提交的原稿", "first-composer");
  firstComposer.onHide();
  const secondComposer = createPhotoPage();
  secondComposer.onInput({ detail: { value: "第二个页面里的新草稿" } });
  finishPhoto(firstComposerPost);
  await settleSearch();
  const sameOwner = "authenticated:photo-two-composers";
  assert.equal(local.readNoteDraft(sameOwner)?.content, "第二个页面里的新草稿", "A hidden composer cannot erase newer edits in another page for the same account");
  secondComposer.onHide();
  firstComposer.onShow();
  assert.equal(firstComposer.data.content, "第二个页面里的新草稿", "Returning to an older composer reads the current account draft");
  firstComposer.onHide();
  firstComposer.onUnload();
  assert.equal(local.readNoteDraft(sameOwner)?.content, "第二个页面里的新草稿", "Unloading a hidden composer cannot overwrite the current draft");
  secondComposer.onShow();
  const transfersBeforeReplay = photoTransfers.length;
  secondComposer.saveNote();
  await settleSearch();
  const secondComposerPost = photoPosts.at(-1);
  assert.notEqual(secondComposerPost, firstComposerPost);
  assert.deepEqual(secondComposerPost.data, firstComposerPost.data);
  assert.equal(photoTransfers.length, transfersBeforeReplay);
  finishPhoto(secondComposerPost);
  await settleSearch();
  assert.equal(local.readNoteDraft(sameOwner)?.content, "第二个页面里的新草稿");
  assert.notEqual(local.readNoteDraft(sameOwner)?.clientRequestId, firstComposerPost.data.clientRequestId);
} finally {
  Date.now = originalNoteClock;
  global.wx = noteSaveStorage;
}

const { getShareableSlip } = require("../miniprogram-project/utils/note-slip.js");
const { WALLPAPER_COPIES } = require("../miniprogram-project/utils/note-wallpaper-state.js");
const approvedCopy = WALLPAPER_COPIES[0];
assert.deepEqual(getShareableSlip(approvedCopy), { quote: approvedCopy.quote, caption: approvedCopy.caption });
assert.equal(getShareableSlip({ ...approvedCopy, quote: "合成原始小记" }), null);

const { requestWallpaper } = require("../miniprogram-project/utils/wallpaper-client.js");
storage.clear();
auth.enterGuest();
const guestWallpaperNote = local.createNote({ content: "很累的一天" }, "guest");
assert.ok(guestWallpaperNote);
const guestWallpaper = await requestWallpaper(guestWallpaperNote.id, "guest", { action: "initialize" });
assert.deepEqual(guestWallpaper.copy, {
  copyId: "default-v1",
  quote: "这一页，留给自己。",
  caption: "把这一刻记下来，就已经很好了。",
});
assert.deepEqual(getShareableSlip(guestWallpaper.copy), {
  quote: guestWallpaper.copy.quote,
  caption: guestWallpaper.copy.caption,
});
const guestSwitch = await requestWallpaper(guestWallpaperNote.id, "guest", {
  action: "switch", requestId: "guest-theme", expectedRevision: 0
});
assert.notEqual(guestSwitch.templateId, guestWallpaper.templateId);
assert.deepEqual(guestSwitch.copy, guestWallpaper.copy);

auth.saveAuth({ token: "wallpaper-capability-token", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "wallpaper-user" } });
const wallpaperRequest = wx.request;
const priorRequestStub = requestModule.request;
const wallpaperClientPath = require.resolve("../miniprogram-project/utils/wallpaper-client.js");
const wallpaperClientModule = require.cache[wallpaperClientPath];
const advertisedMethods = [];
wx.request = ({ method, header, success }) => {
  advertisedMethods.push(method);
  assert.equal(header["X-Wallpaper-Copy-Version"], "default-v1");
  assert.equal(header.Authorization, "Bearer wallpaper-capability-token");
  success({ statusCode: 200, data: { ok: true, data: { noteId: "wallpaper-note", wallpaper: guestWallpaper } } });
};
try {
  // Earlier note fixtures stub the request module; inspect the real transport here.
  requestModule.request = originalNoteRequest;
  delete require.cache[wallpaperClientPath];
  const { requestWallpaper: requestAuthenticatedWallpaper } = require(wallpaperClientPath);
  const owner = "authenticated:wallpaper-user";
  assert.deepEqual(await requestAuthenticatedWallpaper("wallpaper-note", owner, null), guestWallpaper);
  assert.deepEqual(await requestAuthenticatedWallpaper("wallpaper-note", owner, { action: "initialize" }), guestWallpaper);
  assert.deepEqual(advertisedMethods, ["GET", "POST"]);
} finally {
  wx.request = wallpaperRequest;
  requestModule.request = priorRequestStub;
  require.cache[wallpaperClientPath] = wallpaperClientModule;
}


// Exercise detail, local persistence and explicit wallpaper/album controls through actual page handlers.
const detailRequests = [];
const detailNotices = [];
const detailModals = [];
const detailNavigation = [];
const detailPreviews = [];
let detailPageDefinition;
let failGuestRead = false;
let failGuestWrite = false;
let albumError = "";
global.Page = (page) => { detailPageDefinition = page; };
require("../miniprogram-project/pages/note-detail/note-detail.js");
const imageUrl = "https://example.invalid/fixture-image";
const detailFixture = { id: "note-a", content: "A 的合成小记", mediaUrls: [imageUrl], moodName: "晴朗", moodIcon: "sunny" };
const createDetailPage = (id = detailFixture.id) => {
  const page = { ...detailPageDefinition, data: { ...detailPageDefinition.data } };
  page.setData = (next) => Object.assign(page.data, next);
  page.onLoad({ id });
  page.onShow();
  return page;
};
const completeDetailRequest = (method, expectedUser, response = detailFixture) => {
  const pending = detailRequests.shift();
  assert.equal(pending.method, method);
  assert.equal(pending.header.Authorization, `Bearer ${expectedUser}`);
  pending.success({ statusCode: 200, data: { ok: true, data: response } });
};
global.getCurrentPages = () => [{}, {}];
global.wx = {
  ...originalWx,
  getStorageSync(key) {
    if (failGuestRead && key === "xinqingMiniGuestNotes") throw new Error("simulated local read failure");
    return originalWx.getStorageSync(key);
  },
  setStorageSync(key, value) {
    if (failGuestWrite && key === "xinqingMiniGuestNotes") throw new Error("simulated local write failure");
    originalWx.setStorageSync(key, value);
  },
  getSystemInfoSync: () => ({ windowWidth: 375, windowHeight: 800, screenHeight: 812 }),
  request: (request) => detailRequests.push(request),
  showToast: ({ title }) => detailNotices.push(title),
  showModal: (options) => detailModals.push(options),
  navigateBack: () => detailNavigation.push("back"),
  previewImage: (options) => detailPreviews.push(options),
  navigateTo: ({ url }) => detailNavigation.push(url),
  getFileSystemManager: () => ({ accessSync() {} }),
  saveImageToPhotosAlbum: ({ success, fail }) => albumError ? fail({ errMsg: albumError }) : success(),
};

signInForSearch("note-a-owner");
const lateDetail = createDetailPage();
lateDetail.onHide();
signInForSearch("note-b-owner");
lateDetail.onShow();
completeDetailRequest("GET", "note-a-owner");
await settleSearch();
assert.equal(lateDetail.data.note, null);
assert.match(lateDetail.data.statusText, /身份已变化/);
assert.equal(detailRequests.length, 0, "Returning to an old detail must not fetch A's note using B's credential");

signInForSearch("note-a-owner");
const editingDetail = createDetailPage();
completeDetailRequest("GET", "note-a-owner");
await settleSearch();
assert.equal(editingDetail.data.note.mood.desc, "轻松");
editingDetail.previewImage({ currentTarget: { dataset: { url: imageUrl } } });
assert.deepEqual(detailPreviews.pop(), { current: imageUrl, urls: [imageUrl] });
editingDetail.openWallpaper();
assert.match(detailNavigation.pop(), /wallpaperId=note-a/);
editingDetail.onHide();
editingDetail.onShow();
const oldDetailRefresh = detailRequests.shift();
assert.equal(oldDetailRefresh.method, "GET");
editingDetail.startEditing();
editingDetail.onEditInput({ detail: { value: "同一账号编辑" } });
editingDetail.saveEdit();
editingDetail.onHide();
editingDetail.onShow();
assert.equal(editingDetail.data.isUpdating, true, "Briefly hiding the same detail does not release the pending PATCH");
editingDetail.saveEdit();
assert.equal(detailRequests.length, 1, "Resume must not start a stale GET or duplicate the PATCH");
completeDetailRequest("PATCH", "note-a-owner", { ...detailFixture, content: "同一账号编辑" });
oldDetailRefresh.success({ statusCode: 200, data: { ok: true, data: detailFixture } });
await settleSearch();
assert.equal(editingDetail.data.note.content, "同一账号编辑", "An older GET cannot replace the saved edit");
assert.deepEqual(editingDetail.data.note.images, [{ url: imageUrl }]);
assert.equal(editingDetail.data.isUpdating, false);
editingDetail.startEditing();
editingDetail.onEditInput({ detail: { value: "同账号在隐藏期间保存成功" } });
editingDetail.saveEdit();
editingDetail.onHide();
const hiddenEditReceipt = { ...detailFixture, content: "同账号在隐藏期间保存成功" };
completeDetailRequest("PATCH", "note-a-owner", hiddenEditReceipt);
await settleSearch();
assert.equal(editingDetail.data.isUpdating, false);
editingDetail.onShow();
completeDetailRequest("GET", "note-a-owner", hiddenEditReceipt);
await settleSearch();
assert.equal(editingDetail.data.note.content, hiddenEditReceipt.content);
editingDetail.startEditing();
editingDetail.onEditInput({ detail: { value: "迟到的旧账号编辑" } });
editingDetail.saveEdit();
signInForSearch("note-b-owner");
completeDetailRequest("PATCH", "note-a-owner");
await settleSearch();
assert.equal(editingDetail.data.note, null);
assert.equal(editingDetail.data.editContent, "");
editingDetail.saveEdit();
editingDetail.previewImage({ currentTarget: { dataset: { url: imageUrl } } });
editingDetail.openWallpaper();
assert.equal(detailRequests.length + detailPreviews.length + detailNavigation.length, 0);

signInForSearch("note-a-owner");
const deletingDetail = createDetailPage();
completeDetailRequest("GET", "note-a-owner");
await settleSearch();
deletingDetail.deleteCurrentNote();
detailModals.shift().success({ confirm: false });
assert.equal(detailRequests.length, 0);
deletingDetail.deleteCurrentNote();
detailModals.shift().success({ confirm: true });
completeDetailRequest("DELETE", "note-a-owner", {});
await settleSearch();
signInForSearch("note-b-owner");
await new Promise((resolve) => setTimeout(resolve, 370));
assert.equal(detailNavigation.length, 0, "An old deletion must never navigate the new viewer");
assert.equal(deletingDetail.data.note, null);
assert.equal(deletingDetail.data.isDeleting, false);

signInForSearch("note-a-owner");
const pendingModalDetail = createDetailPage();
completeDetailRequest("GET", "note-a-owner");
await settleSearch();
pendingModalDetail.deleteCurrentNote();
signInForSearch("note-b-owner");
detailModals.shift().success({ confirm: true });
assert.equal(detailRequests.length, 0, "A confirmation opened under A must never send DELETE using B's credential");
assert.equal(pendingModalDetail.data.note, null);

auth.clearAuth();
auth.enterGuest();
const guestUnwrittenNote = local.createNote({ content: "删除失败时仍可读的小记" });
const guestCompanionNote = { ...guestUnwrittenNote, id: "guest-other-note", content: "用户未选择删除的另一条" };
const allGuestNotes = [guestCompanionNote, ...local.readNotes()];
assert(local.writeNotes(allGuestNotes));
const guestDetail = createDetailPage(guestUnwrittenNote.id);
for (const legacyNotes of [undefined, [{ ...guestUnwrittenNote, content: "旧游客缓存中的同 ID" }]]) {
  storage.set("xinqingMiniNotes", legacyNotes);
  failGuestRead = true;
  guestDetail.deleteCurrentNote();
  detailModals.shift().success({ confirm: true });
  await settleSearch();
  failGuestRead = false;
  assert.deepEqual(local.readNotes(), allGuestNotes, "A transient read failure must not replace the note collection");
  assert.deepEqual(storage.get("xinqingMiniNotes"), legacyNotes, "A read fault must not trigger legacy migration");
  assert.equal(guestDetail.data.note.id, guestUnwrittenNote.id);
  assert.equal(guestDetail.data.isDeleting, false);
  assert.match(detailNotices.at(-1), /暂时读不到/);
}
storage.delete("xinqingMiniNotes");
failGuestWrite = true;
guestDetail.deleteCurrentNote();
detailModals.shift().success({ confirm: true });
await settleSearch();
assert.match(detailNotices.at(-1), /原记录还在/);
assert.equal(guestDetail.data.isDeleting, false);
assert.equal(guestDetail.data.note.id, guestUnwrittenNote.id);
assert(local.readNotes().some(({ id }) => id === guestUnwrittenNote.id));

const wallpaperPage = createNotePage();
wallpaperPage.createSlipImage = async (forShare) => forShare ? "/user-data/share.png" : "/user-data/wallpaper.png";
await wallpaperPage.onLoad({ wallpaperId: guestUnwrittenNote.id });
assert.match(wallpaperPage.data.shareError, /重试/);
failGuestWrite = false;
await wallpaperPage.prepareSlipShare();
assert.equal(wallpaperPage.data.shareReady, true, "A failed first generation can be retried without reopening");
assert.equal(wallpaperPage.data.wallpaperRevision, 0);
assert.equal(local.readNotes().find(({ id }) => id === guestUnwrittenNote.id).wallpaperState.schemaVersion, 1);
albumError = "saveImageToPhotosAlbum:fail cancel";
await wallpaperPage.saveImage();
assert.equal(wallpaperPage.data.slipFeedback, "已取消保存");
albumError = "saveImageToPhotosAlbum:fail auth deny";
await wallpaperPage.saveImage();
assert.equal(detailModals.pop().title, "需要相册权限");
albumError = "saveImageToPhotosAlbum:fail I/O error";
await wallpaperPage.saveImage();
assert.equal(detailNotices.at(-1), "保存失败");
albumError = "";
await wallpaperPage.saveImage();
assert.equal(detailNotices.at(-1), "已保存到相册");

guestDetail.deleteCurrentNote();
detailModals.shift().success({ confirm: true });
await settleSearch();
assert.equal(detailNotices.at(-1), "已删除");
assert.deepEqual(local.readNotes(), allGuestNotes.filter(({ id }) => id !== guestUnwrittenNote.id),
  "After recovery only the original target is removed");
await new Promise((resolve) => setTimeout(resolve, 370));
assert.deepEqual(detailNavigation, ["back"], "A successful same-identity deletion returns to the list");

const { moods, getSavedNoteMood } = require("../miniprogram-project/utils/note-mood.js");
for (const mood of moods) assert.deepEqual(getSavedNoteMood(mood.name, mood.icon), mood);
assert.equal(getSavedNoteMood("阴天", "cloud").desc, "压抑", "Legacy web icon names use the same Chinese description");

console.log("Miniapp note release check passed.");
