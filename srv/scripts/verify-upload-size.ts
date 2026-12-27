import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { storeUploadedFile, UploadTooLargeError } from "../src/services/upload-storage.js";

const root = await mkdtemp(join(tmpdir(), "beanpilot-upload-size-"));
const app = Fastify();
await app.register(multipart, { limits: { fileSize: 2 * 1024 * 1024 } });
let sequence = 0;
app.post("/upload", async (request, reply) => {
  const file = await request.file();
  assert(file);
  const destination = join(root, `upload-${sequence++}`);
  try { return { size: await storeUploadedFile(file.file, destination) }; }
  catch (error) { assert(error instanceof UploadTooLargeError); return reply.code(413).send({ code: error.code }); }
});
const body = (size: number) => Buffer.concat([
  Buffer.from('--boundary\r\nContent-Disposition: form-data; name="file"; filename="synthetic.txt"\r\nContent-Type: text/plain\r\n\r\n'),
  Buffer.alloc(size, 65), Buffer.from('\r\n--boundary--\r\n'),
]);
try {
  for (const size of [1, 2 * 1024 * 1024]) {
    const response = await app.inject({ method: "POST", url: "/upload", headers: { "content-type": "multipart/form-data; boundary=boundary" }, payload: body(size) });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().size, size);
    assert.equal((await stat(join(root, `upload-${sequence - 1}`))).size, size);
  }
  const before = (await readdir(root)).length;
  const oversized = await app.inject({ method: "POST", url: "/upload", headers: { "content-type": "multipart/form-data; boundary=boundary" }, payload: body(2 * 1024 * 1024 + 1) });
  assert.equal(oversized.statusCode, 413);
  assert.equal(oversized.json().code, "UPLOAD_TOO_LARGE");
  assert.equal((await readdir(root)).length, before);
  const failure = new Error("synthetic stream failure");
  const stream = Readable.from((async function* () { yield "partial"; throw failure; })());
  await assert.rejects(storeUploadedFile(stream, join(root, "partial")), (error) => error === failure);
  assert.equal((await readdir(root)).length, before);
  console.log("Upload boundary, truncation and stream cleanup verification passed.");
} finally { await app.close(); await rm(root, { recursive: true, force: true }); }
