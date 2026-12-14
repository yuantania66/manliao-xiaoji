import path from "path";

export const STAGING_MEDIA_ISOLATION_ID = "isolated-test-20261111-01";
export const STAGING_ISOLATED_MEDIA_ROOT =
  "/var/www/manliaoxiaoji-staging/shared/isolated-test-20261111-01/uploads";
const ISOLATED_PARENT = path.dirname(STAGING_ISOLATED_MEDIA_ROOT);
const STAGING_MODE = "first-trial-20cny-29-v1";

// Only this new copy is selectable. This does not grant arbitrary UPLOAD_DIR
// authority or create/rename/link any root. The deployment binding provisions
// the exact directory; deletion still uses its existing no-follow FD guard.
// The old root and ordinary non-isolated production behavior are unchanged.
export const validateStagingMediaIsolationRoot = (root: string) => {
  const isolationId = process.env.STAGING_MEDIA_ISOLATION_ID;
  const normalized = path.resolve(root);
  const reservedRoot = normalized === ISOLATED_PARENT ||
    normalized.startsWith(`${ISOLATED_PARENT}${path.sep}`);
  if (isolationId === undefined && !reservedRoot) return root;
  if (
    isolationId !== STAGING_MEDIA_ISOLATION_ID ||
    root !== STAGING_ISOLATED_MEDIA_ROOT ||
    process.env.APP_ENV !== "production" ||
    process.env.NODE_ENV !== "production" ||
    process.env.STAGING_MODEL_BUDGET_MODE !== STAGING_MODE ||
    process.env.STAGING_NOTE_DELETE_TEST_ROOT !== undefined
  ) {
    throw Object.assign(new Error("staging_media_isolation_invalid"), {
      code: "STAGING_MEDIA_ISOLATION_INVALID",
    });
  }
  return root;
};
