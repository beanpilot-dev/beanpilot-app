import { createWriteStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export class UploadTooLargeError extends Error {
  readonly statusCode = 413;
  readonly code = "UPLOAD_TOO_LARGE";

  constructor() {
    super("Attachment exceeds the upload size limit");
    this.name = "UploadTooLargeError";
  }
}

/** Only accepts a generated destination inside the server upload directory. */
export async function storeUploadedFile(stream: Readable & { truncated?: boolean }, destination: string): Promise<number> {
  try {
    await pipeline(stream, createWriteStream(destination));
    if (stream.truncated) throw new UploadTooLargeError();
    return (await stat(destination)).size;
  } catch (error) {
    await unlink(destination).catch(() => undefined);
    throw error;
  }
}
