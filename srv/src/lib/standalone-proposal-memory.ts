/** The single srv process is the only owner of pending standalone bodies.
 * Keep sealed copies, never references to the caller's mutable action or review. */
import { randomBytes } from "node:crypto";
import type { ReviewStats } from "../services/approval-preview.js";

export const STANDALONE_TTL_MS = 30 * 60_000;
const MAX_ENTRIES = 32;
const MAX_BYTES = 8 * 1024 * 1024;

interface Entry {
  issuerId: string;
  stats?: ReviewStats;
  body: string;
  bytes: number;
  expires: number;
  timer: NodeJS.Timeout;
}

export class ProposalMemory {
  readonly key = randomBytes(32);
  private readonly entries = new Map<string, Entry>();
  // Only a nonsecret issuer identifier survives publication or rejection, for
  // checking whether an open browser may still display its own preview.
  private readonly decisions = new Map<string, Pick<Entry, "issuerId" | "expires" | "timer">>();
  private bytes = 0;

  reserve(id: string, body: string, expires: number, issuerId: string, stats?: ReviewStats): boolean {
    const ttl = expires - Date.now();
    const bytes = Buffer.byteLength(body);
    // A pending approval is never evicted to make room for another request.
    if (ttl <= 0 || ttl > STANDALONE_TTL_MS || this.entries.has(id)
      || this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_BYTES) return false;
    const timer = setTimeout(() => this.drop(id), ttl);
    timer.unref();
    this.entries.set(id, { body, bytes, expires, timer, issuerId, stats });
    this.bytes += bytes;
    return true;
  }

  issuer(id: string): string | undefined {
    return this.entries.get(id)?.issuerId;
  }

  rememberDecision(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.expires <= Date.now() || this.decisions.size >= MAX_ENTRIES || this.decisions.has(id)) return;
    const timer = setTimeout(() => this.decisions.delete(id), entry.expires - Date.now());
    timer.unref();
    this.decisions.set(id, { issuerId: entry.issuerId, expires: entry.expires, timer });
  }

  reviewIssuer(id: string): string | undefined {
    const entry = this.entries.get(id) ?? this.decisions.get(id);
    return entry && entry.expires > Date.now() ? entry.issuerId : undefined;
  }

  issuedBy(issuerId: string): string[] {
    return [...this.entries.keys()].filter(id => this.issuer(id) === issuerId);
  }

  // Bounded by MAX_ENTRIES. The inbox never reads a body or extends its TTL.
  liveReviews() {
    const now = Date.now();
    return Array.from(this.entries).flatMap(([id, entry]) => entry.expires > now
      ? [{ id, issuer: entry.issuerId, expires: entry.expires, ...entry.stats }] : []);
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
    for (const entry of this.decisions.values()) clearTimeout(entry.timer);
    this.decisions.clear();
  }
}

export const pendingBodies = new ProposalMemory();
