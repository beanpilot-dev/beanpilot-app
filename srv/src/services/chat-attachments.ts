import { realpath, readFile, stat, unlink } from "node:fs/promises";
import { basename, sep } from "node:path";

const MAX_ATTACHMENT_COUNT = 5;
const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface AgentUploadedFile {
  filename: string;
  content_base64: string;
}

export class ChatAttachmentError extends Error {
  constructor(readonly code: "INVALID_PATH" | "TOO_MANY_FILES" | "FILE_TOO_LARGE" | "UNSUPPORTED_FORMAT" | "TEXT_ONLY") {
    super("Chat attachment could not be processed");
    this.name = "ChatAttachmentError";
  }
}

export function safeUploadExtension(filename: string): string {
  return filename.match(/\.[A-Za-z0-9]{1,10}$/)?.[0] ?? "";
}

const TEXT_EXTENSIONS = new Set([".txt", ".json", ".xml", ".csv", ".md"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export function validateAttachmentContent(filename: string, content: Buffer): void {
  const extension = safeUploadExtension(filename).toLowerCase();
  if (TEXT_EXTENSIONS.has(extension)) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
      if (text.includes("\0")) throw new Error("Invalid text");
      return;
    } catch {
      throw new ChatAttachmentError("UNSUPPORTED_FORMAT");
    }
  }
  const validImage = IMAGE_EXTENSIONS.has(extension) && (
    extension === ".png" && content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || [".jpg", ".jpeg"].includes(extension) && content.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
    || extension === ".webp" && content.subarray(0, 4).toString("ascii") === "RIFF" && content.subarray(8, 12).toString("ascii") === "WEBP"
  );
  if (!validImage) throw new ChatAttachmentError("UNSUPPORTED_FORMAT");
}

export async function discardChatAttachments(
  filePaths: string[],
  uploadDir: string,
): Promise<void> {
  if (filePaths.length === 0) return;
  let root: string;
  try {
    root = await realpath(uploadDir);
  } catch {
    return;
  }
  await Promise.all(filePaths.map(async (filePath) => {
    try {
      const resolved = await realpath(filePath);
      if (!resolved.startsWith(`${root}${sep}`) || resolved === root) return;
      if (!(await stat(resolved)).isFile()) return;
      await unlink(resolved);
    } catch {
      // Missing, invalid, or already-consumed uploads need no further cleanup.
    }
  }));
}

/** Invalid uploads are consumed immediately. Chat can defer removal of valid
 * uploads until the final selection check has accepted the message. */
export async function readChatAttachments(
  filePaths: string[],
  uploadDir: string,
  options: { textOnly?: boolean; deferConsumption?: boolean } = {},
): Promise<AgentUploadedFile[]> {
  if (filePaths.length === 0) return [];

  let root: string;
  try {
    root = await realpath(uploadDir);
  } catch {
    throw new ChatAttachmentError("INVALID_PATH");
  }

  const resolvedPaths: string[] = [];
  let validated = false;
  try {
    for (const filePath of filePaths) {
      let resolved: string;
      try {
        resolved = await realpath(filePath);
      } catch {
        throw new ChatAttachmentError("INVALID_PATH");
      }
      if (!resolved.startsWith(`${root}${sep}`) || resolved === root) {
        throw new ChatAttachmentError("INVALID_PATH");
      }
      if (resolvedPaths.includes(resolved)) {
        throw new ChatAttachmentError("INVALID_PATH");
      }
      resolvedPaths.push(resolved);
    }
    if (resolvedPaths.length > MAX_ATTACHMENT_COUNT) {
      throw new ChatAttachmentError("TOO_MANY_FILES");
    }
    // Check the entire set before reading any bytes. Rejected temporary
    // uploads still follow the same deletion policy as all other failures.
    if (options.textOnly && resolvedPaths.some(path => !TEXT_EXTENSIONS.has(safeUploadExtension(path).toLowerCase()))) {
      throw new ChatAttachmentError("TEXT_ONLY");
    }
    for (const resolved of resolvedPaths) {
      const fileStat = await stat(resolved);
      if (!fileStat.isFile()) throw new ChatAttachmentError("INVALID_PATH");
      if (fileStat.size > MAX_ATTACHMENT_BYTES) {
        throw new ChatAttachmentError("FILE_TOO_LARGE");
      }
    }

    const totalBytes = (await Promise.all(resolvedPaths.map(async (path) => (await stat(path)).size)))
      .reduce((total, size) => total + size, 0);
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new ChatAttachmentError("FILE_TOO_LARGE");
    }

    const files = await Promise.all(resolvedPaths.map(async (path) => {
      const content = await readFile(path);
      if (content.length > MAX_ATTACHMENT_BYTES) throw new ChatAttachmentError("FILE_TOO_LARGE");
      validateAttachmentContent(path, content);
      return { filename: basename(path), content_base64: content.toString("base64") };
    }));
    validated = true;
    return files;
  } catch (error) {
    if (error instanceof ChatAttachmentError) throw error;
    throw new ChatAttachmentError("INVALID_PATH");
  } finally {
    if (!validated || !options.deferConsumption) {
      await Promise.all(resolvedPaths.map((path) => unlink(path).catch(() => undefined)));
    }
  }
}
