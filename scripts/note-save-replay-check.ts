import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const url = new URL(process.env.NOTE_REPLAY_TEST_DATABASE_URL ?? "");
assert(["postgresql:", "postgres:"].includes(url.protocol) && ["127.0.0.1", "[::1]"].includes(url.hostname));
assert.match(url.pathname, /^\/[\w-]+_test$/u);
assert(![...url.searchParams.keys()].some(key => /^host(addr)?$/iu.test(key)));
process.env.DATABASE_URL = url.href;

async function check() {
  const uploadDir = await mkdtemp(path.join(tmpdir(), "xinqing-note-replay-"));
  process.env.UPLOAD_DIR = uploadDir;
  const { prisma } = await import("../lib/prisma");
  const { createSession } = await import("../lib/auth");
  const notes = await import("../app/api/notes/route");
  const uploads = await import("../app/api/uploads/notes/route");
  const id = `note-replay-${randomUUID()}`;
  const delegate = prisma.note;
  const original = delegate.findUnique;
  const descriptor = Object.getOwnPropertyDescriptor(delegate, "findUnique");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXQAAAAASUVORK5CYII=", "base64");
  try {
    await prisma.user.create({ data: { id } });
    const { token } = await createSession(id);
    const headers = { authorization: `Bearer ${token}` };
    const upload = new FormData();
    upload.append("file", new Blob([png], { type: "image/png" }), "synthetic.png");
    const uploaded = await uploads.POST(new NextRequest("http://127.0.0.1/api/uploads/notes", { method: "POST", headers, body: upload }));
    assert.equal(uploaded.status, 200);
    const { data: { items: [{ url: image }] } } = await uploaded.json();
    const payload = { clientRequestId: randomUUID(), content: "", recordDate: "2026-07-02", mediaUrls: [image] };
    const send = (input = payload) => notes.POST(new NextRequest("http://127.0.0.1/api/notes", {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(input),
    }));
    const created = await send();
    assert.equal(created.status, 201);
    const { data: saved } = await created.json();

    let lookups = 0;
    // Simulate a first read just before the original transaction commits. The real upload is already bound when the new transaction reads it.
    Object.defineProperty(delegate, "findUnique", {
      configurable: true,
      value: (params: Parameters<typeof original>[0]) => ++lookups === 1 ? Promise.resolve(null) : original(params),
    });
    const raced = await send();
    assert.equal(raced.status, 200, "A replay that sees the already-bound image still returns the committed note");
    assert.deepEqual((await raced.json()).data, saved);
    assert.equal(lookups, 2);
    assert.equal(await prisma.note.count({ where: { userId: id, clientRequestId: payload.clientRequestId } }), 1);
    lookups = 0;
    assert.equal((await send({ ...payload, content: "Different payload" })).status, 409);
    assert.equal(lookups, 2);
    const uploadId = new URL(image).pathname.split("/").at(-1);
    assert(uploadId);
    const media = await prisma.noteUpload.findUniqueOrThrow({ where: { id: uploadId } });
    assert.equal(media.noteId, saved.id);
    console.log("Authenticated note replay retained the same date, image and row across a stale first read.");
  } finally {
    if (descriptor) Object.defineProperty(delegate, "findUnique", descriptor);
    else Reflect.deleteProperty(delegate, "findUnique");
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
    await rm(uploadDir, { recursive: true, force: true });
  }
}

void check().catch(error => { console.error(error); process.exitCode = 1; });
