/** The single srv process is the only owner of pending standalone bodies.
 * Keep sealed copies, never references to the caller's mutable action or review. */
import { randomBytes } from "node:crypto";

export const STANDALONE_TTL_MS = 30 * 60_000;
const MAX_ENTRIES = 32;
const MAX_BYTES = 8 * 1024 * 1024;

interface Entry {
  issuerId: string;
  body: string;
  bytes: number;
  expires: number;
  timer: NodeJS.Timeout;
}

export class ProposalMemory {
  readonly key = randomBytes(32);
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;

  reserve(id: string, body: string, expires: number, issuerId: string): boolean {
    const ttl = expires - Date.now();
    const bytes = Buffer.byteLength(body);
    // A pending approval is never evicted to make room for another request.
    if (ttl <= 0 || ttl > STANDALONE_TTL_MS || this.entries.has(id)
      || this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_BYTES) return false;
    const timer = setTimeout(() => this.drop(id), ttl);
    timer.unref();
    this.entries.set(id, { body, bytes, expires, timer, issuerId });
    this.bytes += bytes;
    return true;
  }

  issuer(id: string): string | undefined {
    return this.entries.get(id)?.issuerId;
  }

  issuedBy(issuerId: string): string[] {
    return [...this.entries.keys()].filter(id => this.issuer(id) === issuerId);
  }

  read(id: string): string | undefined {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.expires > Date.now()) return entry.body;
    this.drop(id);
  }

  drop(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(id);
    this.bytes -= entry.bytes;
  }

  clear(): void {
    for (const id of this.entries.keys()) this.drop(id);
  }
}

export const pendingBodies = new ProposalMemory();
