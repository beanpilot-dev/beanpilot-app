/** Bounded, memory-only reuse. Authorization is reloaded before every use. */
export class ScopedTokenCache {
  private readonly entries = new Map<string, { token: string; expiresAt: number }>();
  private readonly pending = new Map<string, Promise<string>>();
  constructor(private readonly limit = 128, private readonly marginMs = 300_000, private readonly now = Date.now) {}

  invalidateToken(token: string): void {
    for (const [key, value] of this.entries) if (value.token === token) this.entries.delete(key);
  }

  async get(key: string, mint: () => Promise<{ token: string; expiresAt: number }>, valid: () => Promise<boolean>, decision: (value: "hit" | "shared" | "miss") => void = () => {}): Promise<string> {
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt - this.now() > this.marginMs) {
      if (!await valid()) { this.entries.delete(key); throw new Error("authorization_changed"); }
      decision("hit");
      return cached.token;
    }
    this.entries.delete(key);
    const running = this.pending.get(key);
    if (running) {
      decision("shared");
      const token = await running;
      if (!await valid()) throw new Error("authorization_changed");
      return token;
    }
    // Bound outstanding mints as well as retained tokens.
    if (this.pending.size >= this.limit) throw new Error("token_preparation_busy");
    decision("miss");
    const operation = (async () => {
      const result = await mint();
      if (!await valid()) throw new Error("authorization_changed");
      if (Number.isFinite(result.expiresAt) && result.expiresAt - this.now() > this.marginMs) {
        while (this.entries.size >= this.limit) this.entries.delete(this.entries.keys().next().value!);
        this.entries.set(key, result);
      }
      return result.token;
    })();
    this.pending.set(key, operation);
    try { return await operation; } finally { this.pending.delete(key); }
  }
}
