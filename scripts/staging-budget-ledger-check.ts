import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  INITIAL_STAGING_BUDGET_LEDGER,
  STAGING_BUDGET_CAP_MICRO_CNY,
  STAGING_BUDGET_REQUEST_LIMIT,
  StagingBudgetError,
  type StagingBudgetLedger,
  readBudgetSnapshot,
  prepareApproved100CallLedger,
  reserveBudget,
  settleBudget,
  withBudgetReservation,
  withWelcomeBudgetReservation,
} from "../services/ai/stagingBudgetLedger";

const UPPER = 12_049_512;

// Only this local fixture performs initialization. Runtime never does.
async function initialize(path: string, value: unknown = INITIAL_STAGING_BUDGET_LEDGER) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(value)}\n`);
    await file.sync();
  } finally { await file.close(); }
}

async function rejectsCode(operation: Promise<unknown>, code: string) {
  await assert.rejects(operation, (error: unknown) => error instanceof StagingBudgetError && error.code === code);
}

function child(mode: string, path: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveResult, reject) => {
    const processChild = spawn(process.execPath, ["--import", "tsx", resolve("scripts/staging-budget-ledger-check.ts"), mode, path], {
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", NODE_ENV: "test" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    processChild.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
    processChild.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
    processChild.once("error", reject);
    processChild.once("close", (status) => resolveResult({ status, stdout, stderr }));
  });
}

async function charged(path: string, actual = 50_000) {
  return withBudgetReservation(path, UPPER, async (id) => {
    // This exclusive sentinel would fail if different processes entered their
    // synthetic transports concurrently. It is not used by the runtime lock.
    const sentinel = await open(`${path}.transport-active`, "wx", 0o600);
    try {
      await delay(25);
      await settleBudget(path, id, actual);
      return id;
    } finally {
      await sentinel.close();
      await unlink(`${path}.transport-active`);
    }
  });
}

async function main() {
  const [mode, path] = process.argv.slice(2);
  if (mode === "--child-charge" || mode === "--child-reserve") {
    try {
      const id = mode === "--child-charge" ? await charged(path) : (await reserveBudget(path, UPPER)).id;
      console.log(JSON.stringify({ id }));
    } catch (error) {
      if (!(error instanceof StagingBudgetError)) throw error;
      console.log(JSON.stringify({ rejected: error.code }));
    }
    return;
  }
  if (mode === "--child-crash-lock") {
    await mkdir(`${path}.lock`, { mode: 0o700 });
    process.kill(process.pid, "SIGKILL");
    return;
  }
  if (mode === "--child-crash-flight") {
    await withBudgetReservation(path, UPPER, async () => {
      process.kill(process.pid, "SIGKILL");
      return undefined;
    });
    return;
  }

  const legacy = {
    ...INITIAL_STAGING_BUDGET_LEDGER, requestLimit: 29, halted: true, haltReason: "request_limit",
    reservations: Array.from({ length: 29 }, (_, i) => ({ id: randomUUID(), upperMicroCny: UPPER, actualMicroCny: i === 0 ? 558_684 : 0 })),
  };
  const legacyBytes = JSON.stringify(legacy);
  const upgraded = prepareApproved100CallLedger(legacy);
  assert.equal(JSON.stringify(legacy), legacyBytes, "Pure migration must not mutate old data");
  assert.deepEqual(upgraded.reservations, legacy.reservations);
  assert.equal(upgraded.budgetId, legacy.budgetId);
  assert.equal(upgraded.capMicroCny, 20_000_000);
  assert.equal(upgraded.requestLimit, 100);
  assert.equal(upgraded.halted, false);
  assert.equal(upgraded.haltReason, null);
  for (const changed of [
    { ...legacy, requestLimit: 100 }, { ...legacy, capMicroCny: 21_000_000 },
    { ...legacy, haltReason: "unknown_result" }, { ...legacy, halted: false, haltReason: null },
    { ...legacy, reservations: legacy.reservations.slice(1) },
    { ...legacy, reservations: legacy.reservations.map((r, i) => i === 0 ? { ...r, actualMicroCny: 558_685 } : r) },
    { ...legacy, reservations: legacy.reservations.map((r, i) => i === 0 ? { ...r, actualMicroCny: null } : r) },
  ]) assert.throws(() => prepareApproved100CallLedger(changed), StagingBudgetError);
  const directory = await mkdtemp(join(tmpdir(), "staging-budget-ledger-"));
  try {
    const legacyPath = join(directory, "legacy.json");
    await initialize(legacyPath, legacy);
    await rejectsCode(reserveBudget(legacyPath, 1), "ledger_invalid");
    assert.equal((await readFile(legacyPath, "utf8")).trim(), legacyBytes);
    const upgradePath = join(directory, "upgraded.json");
    await initialize(upgradePath, upgraded);
    await rejectsCode(readBudgetSnapshot(upgradePath), "ledger_invalid");
    assert.equal((await readFile(upgradePath, "utf8")).trim(), JSON.stringify(upgraded));
    const normal = join(directory, "normal.json");
    await initialize(normal);
    const first = await reserveBudget(normal, UPPER);
    assert.equal((await readBudgetSnapshot(normal)).availableMicroCny, 7_950_488);
    await settleBudget(normal, first.id, 50_000);
    assert.equal((await readBudgetSnapshot(normal)).availableMicroCny, 19_950_000);
    await rejectsCode(settleBudget(normal, first.id, 0), "reservation_settled");
    await rejectsCode(settleBudget(normal, randomUUID(), 0), "reservation_missing");
    const restart = await child("--child-charge", normal);
    assert.equal(restart.status, 0, restart.stderr);
    assert.ok(JSON.parse(restart.stdout).id);
    assert.equal((await readBudgetSnapshot(normal)).committedMicroCny, 100_000);

    const insufficient = join(directory, "insufficient.json");
    await initialize(insufficient);
    await charged(insufficient, 7_950_489);
    let dispatches = 0;
    await rejectsCode(withBudgetReservation(insufficient, UPPER, async () => { dispatches += 1; }), "budget_exhausted");
    assert.equal(dispatches, 0);
    await rejectsCode(reserveBudget(insufficient, 1), "ledger_halted");
    assert.equal(JSON.parse((await child("--child-charge", insufficient)).stdout).rejected, "ledger_halted");
    assert.equal((await readBudgetSnapshot(insufficient)).ledger.haltReason, "budget_exhausted");

    const unknown = join(directory, "unknown.json");
    await initialize(unknown);
    await rejectsCode(withBudgetReservation(unknown, UPPER, async () => undefined), "unknown_result");
    const unknownSnapshot = await readBudgetSnapshot(unknown);
    assert.equal(unknownSnapshot.committedMicroCny, UPPER);
    assert.equal(unknownSnapshot.ledger.haltReason, "unknown_result");
    await rejectsCode(charged(unknown), "ledger_halted");
    assert.equal(JSON.parse((await child("--child-charge", unknown)).stdout).rejected, "ledger_halted");

    const failed = join(directory, "failed.json");
    await initialize(failed);
    await assert.rejects(withBudgetReservation(failed, UPPER, async () => { throw new Error("synthetic-timeout"); }), /synthetic-timeout/);
    assert.equal((await readBudgetSnapshot(failed)).ledger.haltReason, "unknown_result");
    assert.equal((await readBudgetSnapshot(failed)).ledger.reservations[0].actualMicroCny, null);

    const knownFailure = join(directory, "known-failure.json");
    await initialize(knownFailure);
    await assert.rejects(withBudgetReservation(knownFailure, UPPER, async (id) => {
      await settleBudget(knownFailure, id, 10);
      throw new Error("synthetic-business-validation");
    }), /synthetic-business-validation/);
    assert.equal((await readBudgetSnapshot(knownFailure)).ledger.halted, false);
    await charged(knownFailure);

    const pendingRestart = join(directory, "pending-restart.json");
    await initialize(pendingRestart);
    await reserveBudget(pendingRestart, UPPER);
    assert.equal(JSON.parse((await child("--child-reserve", pendingRestart)).stdout).rejected, "unknown_result");
    assert.equal((await readBudgetSnapshot(pendingRestart)).ledger.halted, true);

    const overrun = join(directory, "overrun.json");
    await initialize(overrun);
    await rejectsCode(withBudgetReservation(overrun, UPPER, async (id) => settleBudget(overrun, id, UPPER + 1)), "reservation_overrun");
    assert.equal((await readBudgetSnapshot(overrun)).ledger.haltReason, "reservation_overrun");
    assert.equal((await readBudgetSnapshot(overrun)).committedMicroCny, UPPER);
    await rejectsCode(charged(overrun), "ledger_halted");

    const previouslySettled = Array.from({ length: 100 }, () => ({ id: randomUUID(), upperMicroCny: UPPER, actualMicroCny: 500 }));
    const previousLimit = {
      ...INITIAL_STAGING_BUDGET_LEDGER, requestLimit: 100, halted: true, haltReason: "request_limit",
      reservations: previouslySettled,
    };
    const previousPath = join(directory, "previous-request-limit.json");
    await initialize(previousPath, previousLimit);
    await rejectsCode(reserveBudget(previousPath, 1), "ledger_invalid");
    assert.equal((await readFile(previousPath, "utf8")).trim(), JSON.stringify(previousLimit));

    const limited = join(directory, "request-limit.json");
    await initialize(limited, { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: previouslySettled });
    const opening = await readBudgetSnapshot(limited);
    assert.equal(opening.remainingRequests, 100);
    assert.equal(opening.committedMicroCny, 50_000);
    for (let index = 0; index < 100; index += 1) await charged(limited, 1);
    const beforeLimit = await readBudgetSnapshot(limited);
    assert.equal(beforeLimit.remainingRequests, 0);
    assert.equal(beforeLimit.committedMicroCny, 50_100);
    assert.deepEqual(beforeLimit.ledger.reservations.slice(0, 100), previouslySettled);
    await rejectsCode(charged(limited, 0), "request_limit");
    assert.equal((await readBudgetSnapshot(limited)).ledger.reservations.length, STAGING_BUDGET_REQUEST_LIMIT);
    assert.equal(JSON.parse((await child("--child-charge", limited)).stdout).rejected, "ledger_halted");

    const parallel = join(directory, "parallel.json");
    await initialize(parallel);
    const outcomes = await Promise.all(Array.from({ length: 12 }, () => child("--child-charge", parallel)));
    const ids = outcomes.map((outcome) => {
      assert.equal(outcome.status, 0, outcome.stderr);
      const parsed = JSON.parse(outcome.stdout) as { id?: string; rejected?: string };
      assert.ok(parsed.id, outcome.stdout);
      return parsed.id;
    });
    const concurrentSnapshot = await readBudgetSnapshot(parallel);
    assert.equal(concurrentSnapshot.committedMicroCny, 600_000);
    assert.equal(concurrentSnapshot.ledger.halted, false);
    assert.equal(new Set(ids).size, 12);
    assert.ok(concurrentSnapshot.ledger.reservations.every((entry) => entry.actualMicroCny === 50_000));

    for (const bad of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await rejectsCode(reserveBudget(normal, bad), "invalid_amount");
    }
    for (const bad of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await rejectsCode(settleBudget(normal, first.id, bad), "invalid_amount");
    }
    for (const bad of [0, 60_001, NaN]) await rejectsCode(withBudgetReservation(normal, UPPER, async () => undefined, bad), "invalid_queue_timeout");

    const missing = join(directory, "missing.json");
    await rejectsCode(charged(missing), "ledger_unavailable");
    await assert.rejects(lstat(missing), { code: "ENOENT" });
    const corrupt = join(directory, "corrupt.json");
    await writeFile(corrupt, "not-json");
    await rejectsCode(charged(corrupt), "ledger_unavailable");
    assert.equal(await readFile(corrupt, "utf8"), "not-json");
    const linked = join(directory, "linked.json");
    await symlink(normal, linked);
    await rejectsCode(charged(linked), "ledger_invalid");
    const hardlinked = join(directory, "hardlinked.json");
    await link(parallel, hardlinked);
    await rejectsCode(charged(hardlinked), "ledger_invalid");
    const nonregular = join(directory, "directory.json");
    await mkdir(nonregular);
    await rejectsCode(charged(nonregular), "ledger_invalid");

    const entry = { id: randomUUID(), upperMicroCny: 1, actualMicroCny: null };
    const badLedgers = [
      { ...INITIAL_STAGING_BUDGET_LEDGER, version: 2 },
      { ...INITIAL_STAGING_BUDGET_LEDGER, budgetId: "another-budget" },
      { ...INITIAL_STAGING_BUDGET_LEDGER, capMicroCny: 5_000_000 },
      { ...INITIAL_STAGING_BUDGET_LEDGER, requestLimit: 30 },
      { ...INITIAL_STAGING_BUDGET_LEDGER, halted: true },
      { ...INITIAL_STAGING_BUDGET_LEDGER, haltReason: "budget_exhausted" },
      { ...INITIAL_STAGING_BUDGET_LEDGER, halted: true, haltReason: "unknown" },
      { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: [entry, entry] },
      { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: [{ ...entry, id: "invalid" }] },
      { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: [{ ...entry, upperMicroCny: -1 }] },
      { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: [{ ...entry, upperMicroCny: Number.MAX_SAFE_INTEGER + 1 }] },
      { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: [{ ...entry, actualMicroCny: 0.5 }] },
      { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: [{ ...entry, actualMicroCny: 2 }] },
      { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: [{ ...entry, prompt: "disallowed-extra-field" }] },
      { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: [{ ...entry, upperMicroCny: STAGING_BUDGET_CAP_MICRO_CNY }, { ...entry, id: randomUUID() }] },
      { ...INITIAL_STAGING_BUDGET_LEDGER, reservations: Array.from({ length: STAGING_BUDGET_REQUEST_LIMIT + 1 }, () => ({ ...entry, id: randomUUID(), actualMicroCny: 0 })) },
    ];
    for (const [index, value] of badLedgers.entries()) {
      const invalid = join(directory, `invalid-${index}.json`);
      await initialize(invalid, value);
      const before = await readFile(invalid, "utf8");
      await rejectsCode(charged(invalid), "ledger_invalid");
      assert.equal(await readFile(invalid, "utf8"), before);
    }

    const locked = join(directory, "locked.json");
    await initialize(locked);
    assert.equal((await child("--child-crash-lock", locked)).status, null);
    const before = await readFile(locked, "utf8");
    await rejectsCode(reserveBudget(locked, 1), "ledger_locked");
    assert.ok((await lstat(`${locked}.lock`)).isDirectory());
    assert.equal(await readFile(locked, "utf8"), before);

    const flight = join(directory, "crashed-flight.json");
    await initialize(flight);
    assert.equal((await child("--child-crash-flight", flight)).status, null);
    const beforeFlight = await readFile(flight, "utf8");
    await rejectsCode(withBudgetReservation(flight, UPPER, async () => { dispatches += 1; }, 40), "queue_timeout");
    assert.equal(dispatches, 0);
    assert.ok((await lstat(`${flight}.flight`)).isDirectory());
    assert.ok((await lstat(`${flight}.lock`)).isDirectory());
    // The transport starts while the common admission lock is held. A crash
    // retains both fences; the other lane cannot start and the reader must decline access.
    await rejectsCode(withWelcomeBudgetReservation(flight, 1, UPPER, async () => { dispatches += 1; }, () => {}), "ledger_locked");
    assert.equal(dispatches, 0);
    await rejectsCode(readBudgetSnapshot(flight), "ledger_locked");
    const crashLedger = JSON.parse(beforeFlight) as StagingBudgetLedger;
    assert.equal(crashLedger.reservations.length, 1);
    assert.equal(crashLedger.reservations[0].upperMicroCny, UPPER);
    assert.equal(crashLedger.reservations[0].actualMicroCny, null);
    assert.equal(await readFile(flight, "utf8"), beforeFlight);

    console.log("PASS: CNY20 durable settlement; 200-call cumulative cap with 100 earlier charges retained; 12-process serialized transport; budget/unknown/overrun stops; restart, missing/corrupt/unsafe state and crash locks refuse. No network calls.");
  } finally { await rm(directory, { recursive: true, force: true }); }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
