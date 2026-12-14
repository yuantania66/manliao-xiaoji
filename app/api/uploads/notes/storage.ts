import { createHash, timingSafeEqual } from "crypto";
import { execFile } from "child_process";
import { unlink } from "fs/promises";
import path from "path";
import { validateStagingMediaIsolationRoot } from "../../../../lib/staging-media-isolation";

export const getNoteUploadRoot = () =>
  validateStagingMediaIsolationRoot(
    process.env.UPLOAD_DIR?.trim() || path.join(process.cwd(), "private-uploads"),
  );

export const hashUploadToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export const tokenMatches = (token: string, expectedHash: string) => {
  const actual = Buffer.from(hashUploadToken(token));
  const expected = Buffer.from(expectedHash);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

export const uploadIdFromUrl = (value: string) => {
  try {
    const url = new URL(value, "https://local.invalid");
    const match = url.pathname.match(/^\/api\/uploads\/notes\/([0-9a-f-]{36})$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
};

const STAGING_UPLOAD_ROOT = "/var/www/manliaoxiaoji-staging/uploads";
const guardedDeleteError = (code: string) => Object.assign(
  new Error("staging_note_file_delete_failed"), { code },
);
const guardedDeleteCodes = new Set([
  "EACCES", "EPERM", "EROFS", "EBUSY", "ENOSPC", "EIO",
  "CLEANUP_INVALID_KEY", "CLEANUP_ROOT_REQUIRED", "CLEANUP_UNSAFE_PATH",
  "CLEANUP_HELPER_UNAVAILABLE",
]);

// Node has no unlinkat/dir_fd API. The bundled POSIX helper walks directory
// descriptors without following links, then unlinks relative to that descriptor.
// Any staging indication selects this guard, including invalid configuration.
// A missing or failed helper never falls back to pathname-based deletion.
const removeStagingNoteUploadFile = (storageKey: string, root: string) =>
  new Promise<void>((resolve, reject) => {
    const child = execFile(
      "/usr/bin/python3",
      ["-I", path.join(process.cwd(), "scripts/staging-note-file-delete.py")],
      { timeout: 10_000, maxBuffer: 1024, env: {} as NodeJS.ProcessEnv },
      (error, stdout) => {
        if (error) {
          reject(guardedDeleteError("CLEANUP_HELPER_UNAVAILABLE"));
          return;
        }
        try {
          const result: unknown = JSON.parse(stdout);
          if (result && typeof result === "object" && "ok" in result && result.ok === true) {
            resolve();
            return;
          }
          const code = result && typeof result === "object" && "code" in result &&
            typeof result.code === "string" && guardedDeleteCodes.has(result.code)
            ? result.code : "CLEANUP_HELPER_UNAVAILABLE";
          reject(guardedDeleteError(code));
        } catch {
          reject(guardedDeleteError("CLEANUP_HELPER_UNAVAILABLE"));
        }
      },
    );
    // Only non-secret deletion policy is sent. No runtime credentials or full
    // process environment are inherited by the child.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify({
      root, storageKey,
      mode: process.env.STAGING_MODEL_BUDGET_MODE,
      appEnv: process.env.APP_ENV,
      nodeEnv: process.env.NODE_ENV,
      testRoot: process.env.STAGING_NOTE_DELETE_TEST_ROOT,
      isolationId: process.env.STAGING_MEDIA_ISOLATION_ID,
    }));
  });

export const removeNoteUploadFile = async (storageKey: string) => {
  if (
    process.env.APP_ENV !== "production" &&
    process.env.ACCOUNT_CANCEL_TEST_FAIL_FILE_DELETE_ONCE === "1"
  ) {
    delete process.env.ACCOUNT_CANCEL_TEST_FAIL_FILE_DELETE_ONCE;
    const error = new Error("account_cancel_test_file_delete_failure") as NodeJS.ErrnoException;
    error.code = "EACCES";
    throw error;
  }
  if (
    process.env.APP_ENV !== "production" &&
    process.env.PROFILE_AVATAR_TEST_FAIL_FILE_DELETE_ONCE === "1" &&
    /\/profile\//u.test(storageKey)
  ) {
    delete process.env.PROFILE_AVATAR_TEST_FAIL_FILE_DELETE_ONCE;
    const error = new Error("profile_avatar_test_file_delete_failure") as NodeJS.ErrnoException;
    error.code = "EACCES";
    throw error;
  }
  const root = getNoteUploadRoot();
  if (
    process.env.STAGING_MODEL_BUDGET_MODE !== undefined ||
    process.env.STAGING_MEDIA_ISOLATION_ID !== undefined ||
    process.env.STAGING_NOTE_DELETE_TEST_ROOT !== undefined ||
    path.resolve(process.cwd()).startsWith("/var/www/manliaoxiaoji-staging/releases/") ||
    root.startsWith("/var/www/manliaoxiaoji-staging/") ||
    path.resolve(root) === STAGING_UPLOAD_ROOT
  ) {
    await removeStagingNoteUploadFile(storageKey, root);
    return;
  }
  await unlink(path.join(root, storageKey)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
};
