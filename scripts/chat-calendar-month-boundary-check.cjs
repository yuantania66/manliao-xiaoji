/* eslint-disable @typescript-eslint/no-require-imports -- This CommonJS fixture loads the transpiled route in a VM with mocked modules. */
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const ts = require("typescript");

const userId = "calendar-test-user";
const fixtures = {
  note: [
    { id: "november-note", recordDate: new Date("2026-11-30T00:00:00Z") },
    { id: "december-note", recordDate: new Date("2026-12-01T00:00:00Z") }
  ],
  chatMessage: [
    { sessionId: "november-chat", createdAt: new Date("2026-11-30T15:59:59Z") },
    { sessionId: "shanghai-december-chat", createdAt: new Date("2026-11-30T16:30:00Z") },
    { sessionId: "los-angeles-december-chat", createdAt: new Date("2027-01-01T07:30:00Z") }
  ],
  chatSession: [
    { id: "los-angeles-unread-chat", lastMessageAt: new Date("2027-01-01T07:15:00Z") },
    { id: "los-angeles-next-month-chat", lastMessageAt: new Date("2027-01-01T08:00:00Z") }
  ],
  event: [],
  emotionSlice: []
};

const read = (name, timestamp) => ({
  findMany: async ({ where }) => {
    assert.equal(where.userId, userId);
    const { gte, lt } = where[timestamp];
    return fixtures[name].filter((row) => row[timestamp] >= gte && row[timestamp] < lt);
  }
});

const modules = {
  "@prisma/client": { MessageStatus: { BLOCKED: "BLOCKED" } },
  "@/lib/api-response": { ok: (body) => JSON.parse(JSON.stringify(body)), failFromError: (error) => { throw error; } },
  "@/lib/auth": { requireUser: async () => ({ id: userId }) },
  "@/lib/errors": { AppError: Error },
  "@/lib/prisma": {
    prisma: {
      $transaction: (queries) => Promise.all(queries),
      note: read("note", "recordDate"),
      chatMessage: read("chatMessage", "createdAt"),
      chatSession: read("chatSession", "lastMessageAt"),
      event: read("event", "eventDate"),
      emotionSlice: read("emotionSlice", "date")
    }
  },
  "@/lib/chat-terminal-support": { excludeTerminalChatSupport: {} }
};

const source = readFileSync("app/api/calendar/route.ts", "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const exportsStub = {};
runInNewContext(code, {
  exports: exportsStub,
  URL,
  require(id) {
    assert.ok(Object.hasOwn(modules, id), `Unexpected dependency ${id}`);
    return modules[id];
  }
});

const load = async (month, timeZone) => {
  const query = new URLSearchParams({ month, ...(timeZone ? { timeZone } : {}) });
  const body = await exportsStub.GET(new Request(`http://fixture.invalid/api/calendar?${query}`));
  return Object.fromEntries(body.days.map((day) => [day.date, day]));
};

(async () => {
  const shanghaiNovember = await load("2026-11");
  const shanghaiDecember = await load("2026-12");
  const losAngelesDecember = await load("2026-12", "America/Los_Angeles");
  const losAngelesJanuary = await load("2027-01", "America/Los_Angeles");
  assert.deepEqual(shanghaiNovember["2026-11-30"].chatSessionIds, ["november-chat"]);
  assert.deepEqual(shanghaiDecember["2026-12-01"].chatSessionIds, ["shanghai-december-chat"]);
  assert.deepEqual(shanghaiDecember["2026-12-01"].noteIds, ["december-note"]);
  assert.deepEqual(losAngelesDecember["2026-12-01"].noteIds, ["december-note"], "Date-only notes retain their UTC-date key");
  assert.deepEqual(losAngelesDecember["2026-12-31"].chatSessionIds, ["los-angeles-december-chat", "los-angeles-unread-chat"]);
  assert.deepEqual(losAngelesJanuary["2027-01-01"].chatSessionIds, ["los-angeles-next-month-chat"]);
  console.log("Chat calendar route passes local-month boundaries and preserves date-only notes.");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
