import { readFile, unlink } from "node:fs/promises";
import { mkdirSync } from "fs";
import { FastifyInstance } from "fastify";
import { v4 as uuid } from "uuid";
import { config } from "../config.js";
import { recordRequestUsage } from "../db/usage-events.js";
import { getOrCreateRequestId, logOperationalEvent, safeError } from "../lib/logging.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { ChatAttachmentError, safeUploadExtension, validateAttachmentContent } from "../services/chat-attachments.js";
import { storeUploadedFile, UploadTooLargeError } from "../services/upload-storage.js";

export default async function uploadRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  app.post("/upload", { preHandler: rateLimit("upload") }, async (request, reply) => {
    const requestId = getOrCreateRequestId(request, reply);
    const userId = request.user!.id;
    const file = await request.file();
    if (!file) {
      await recordUploadUsage(app, requestId, userId, "failed");
      reply.code(400);
      return { detail: "No file provided" };
    }

    mkdirSync(config.uploadDir, { recursive: true });

    const ext = file.filename ? safeUploadExtension(file.filename) : "";
    const dest = `${config.uploadDir}/${uuid().replace(/-/g, "")}${ext}`;

    let size: number;
    try {
      size = await storeUploadedFile(file.file, dest);
      validateAttachmentContent(file.filename, await readFile(dest));
    } catch (error) {
      await recordUploadUsage(app, requestId, userId, "failed");
      await unlink(dest).catch(() => undefined);
      const unsupported = error instanceof ChatAttachmentError;
      const oversized = error instanceof UploadTooLargeError;
      reply.code(unsupported ? 415 : oversized ? 413 : 500);
      return {
        detail: unsupported ? "Use UTF-8 CSV, TXT, MD, JSON, XML or PNG, JPEG, WebP images" : oversized ? "Attachment exceeds the upload size limit" : "Attachment upload failed",
        code: unsupported ? "UNSUPPORTED_ATTACHMENT_FORMAT" : oversized ? "UPLOAD_TOO_LARGE" : "UPLOAD_FAILED",
        request_id: requestId,
      };
    }

    await recordUploadUsage(app, requestId, userId, "succeeded");
    return { path: dest, filename: file.filename, size };
  });
}

async function recordUploadUsage(
  app: FastifyInstance,
  requestId: string,
  userId: string,
  status: string,
): Promise<void> {
  try {
    await recordRequestUsage({
      userId,
      requestId,
      eventType: "upload.request",
      status,
      metadata: { source: "upload" },
    });
  } catch (error) {
    logOperationalEvent(app.log, "warn", "usage.upload.persist_failed", {
      request_id: requestId,
      user_id: userId,
      ...safeError(error),
    });
  }
}
