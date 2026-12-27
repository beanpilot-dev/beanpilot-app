import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChatAttachmentError,
  discardChatAttachments,
  readChatAttachments,
  safeUploadExtension,
  validateAttachmentContent,
} from "../src/services/chat-attachments.js";

const tempRoot = await mkdtemp(join(tmpdir(), "beanpilot-chat-attachments-"));
const uploads = join(tempRoot, "uploads");
const outside = join(tempRoot, "outside.txt");
await mkdir(uploads);

try {
  assert.equal(safeUploadExtension("statement.txt"), ".txt");
  assert.equal(safeUploadExtension("statement.csv"), ".csv");
  assert.equal(safeUploadExtension("notes.md"), ".md");
  assert.equal(safeUploadExtension("../../outside"), "");
  assert.equal(safeUploadExtension("../../outside.txt"), ".txt");

  const valid = join(uploads, "generated-upload.txt");
  await writeFile(valid, "date,amount\n2026-09-01,10.00\n");
  const [attachment] = await readChatAttachments([valid], uploads);
  assert.equal(attachment.filename, "generated-upload.txt");
  assert.equal(Buffer.from(attachment.content_base64, "base64").toString("utf8"), "date,amount\n2026-09-01,10.00\n");
  await assert.rejects(stat(valid));

  const validCsv = join(uploads, "bank-statement.csv");
  const validMd = join(uploads, "reconciliation.md");
  await writeFile(validCsv, "date,payee,amount\n2026-09-01,Coffee,-4.50\n");
  await writeFile(validMd, "# Monthly Notes\n- Checked checking account\n");
  const [csvAttachment, mdAttachment] = await readChatAttachments([validCsv, validMd], uploads);
  assert.equal(csvAttachment.filename, "bank-statement.csv");
  assert.equal(Buffer.from(csvAttachment.content_base64, "base64").toString("utf8"), "date,payee,amount\n2026-09-01,Coffee,-4.50\n");
  assert.equal(mdAttachment.filename, "reconciliation.md");
  assert.equal(Buffer.from(mdAttachment.content_base64, "base64").toString("utf8"), "# Monthly Notes\n- Checked checking account\n");
  await assert.rejects(stat(validCsv));
  await assert.rejects(stat(validMd));

  await writeFile(outside, "must stay outside uploads");
  await assert.rejects(
    readChatAttachments([outside], uploads),
    (error: unknown) => error instanceof ChatAttachmentError && error.code === "INVALID_PATH",
  );
  assert.equal(await readFile(outside, "utf8"), "must stay outside uploads");

  const discarded = join(uploads, "discarded.txt");
  await writeFile(discarded, "synthetic upload");
  await discardChatAttachments([discarded, outside], uploads);
  await assert.rejects(stat(discarded));
  assert.equal(await readFile(outside, "utf8"), "must stay outside uploads");

  const symlinkPath = join(uploads, "linked.txt");
  await symlink(outside, symlinkPath);
  await assert.rejects(
    readChatAttachments([symlinkPath], uploads),
    (error: unknown) => error instanceof ChatAttachmentError && error.code === "INVALID_PATH",
  );
  assert.equal(await readFile(outside, "utf8"), "must stay outside uploads");
  await rm(symlinkPath);

  const oversized = join(uploads, "oversized.txt");
  await writeFile(oversized, Buffer.alloc(2 * 1024 * 1024 + 1));
  await assert.rejects(
    readChatAttachments([oversized], uploads),
    (error: unknown) => error instanceof ChatAttachmentError && error.code === "FILE_TOO_LARGE",
  );
  await assert.rejects(stat(oversized));

  const tooMany = Array.from({ length: 6 }, (_, index) => join(uploads, `small-${index}.txt`));
  await Promise.all(tooMany.map((path) => writeFile(path, "x")));
  await assert.rejects(
    readChatAttachments(tooMany, uploads),
    (error: unknown) => error instanceof ChatAttachmentError && error.code === "TOO_MANY_FILES",
  );
  await Promise.all(tooMany.map((path) => assert.rejects(stat(path))));

  for (const [name, bytes] of [
    ["input.py", Buffer.from("print(1)")],
    ["input.txt", Buffer.from([255])],
    ["input.csv", Buffer.from([0x80, 0x81, 0xff])],
    ["nul.csv", Buffer.from("date,amount\0\n")],
    ["input.md", Buffer.from([0xfe, 0xff])],
    ["nul.md", Buffer.from("# title\0")],
    ["input.png", Buffer.from("fake")],
  ] as const) {
    assert.throws(() => validateAttachmentContent(name, bytes), ChatAttachmentError);
    const path = join(uploads, name);
    await writeFile(path, bytes);
    await assert.rejects(readChatAttachments([path], uploads), ChatAttachmentError);
    await assert.rejects(stat(path));
  }
  validateAttachmentContent("image.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  validateAttachmentContent("input.JSON", Buffer.from('{"test":1}'));
  validateAttachmentContent("statement.CSV", Buffer.from("a,b\n1,2\n"));
  validateAttachmentContent("notes.MD", Buffer.from("# Notes\n"));
  console.log("Chat attachment transfer verification passed.");
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
