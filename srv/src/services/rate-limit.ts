import { createHash } from "node:crypto";
import type { RateLimitPolicyConfig, RateLimitPolicyName } from "../config.js";

export type RateLimitSubjectType = "user" | "ip";

export interface RateLimitSubject {
  type: RateLimitSubjectType;
  key: string;
}

export interface RateLimitCheck {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: Date;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(input: {
    policyName: RateLimitPolicyName;
    policy: RateLimitPolicyConfig;
    subject: RateLimitSubject;
    now?: Date;
  }): Promise<RateLimitCheck>;
}

interface WindowState {
  count: number;
  resetAtMs: number;
}

const SWEEP_INTERVAL_CHECKS = 1_000;
const MAX_WINDOWS = 50_000;

export class InMemoryRateLimiter implements RateLimiter {
  private windows = new Map<string, WindowState>();
  private checksSinceSweep = 0;

  async check(input: {
    policyName: RateLimitPolicyName;
    policy: RateLimitPolicyConfig;
    subject: RateLimitSubject;
    now?: Date;
    checkOnly?: boolean;
  }): Promise<RateLimitCheck> {
    const nowMs = input.now?.getTime() ?? Date.now();
    this.sweepIfNeeded(nowMs);

    const windowMs = input.policy.windowSeconds * 1000;
    const key = `${input.policyName}:${input.subject.type}:${input.subject.key}`;
    const current = this.windows.get(key);
    const window = current && current.resetAtMs > nowMs
      ? current
      : { count: 0, resetAtMs: nowMs + windowMs };

    const allowed = window.count < input.policy.max;
    if (allowed && !input.checkOnly) {
      window.count += 1;
      this.windows.set(key, window);
    }

    return {
      allowed,
      limit: input.policy.max,
      remaining: Math.max(input.policy.max - window.count, 0),
      resetAt: new Date(window.resetAtMs),
      retryAfterSeconds: allowed ? 0 : Math.max(Math.ceil((window.resetAtMs - nowMs) / 1000), 1),
    };
  }

  clear(): void {
    this.windows.clear();
    this.checksSinceSweep = 0;
  }

  size(): number {
    return this.windows.size;
  }

  private sweepIfNeeded(nowMs: number): void {
    this.checksSinceSweep += 1;
    if (this.checksSinceSweep < SWEEP_INTERVAL_CHECKS && this.windows.size < MAX_WINDOWS) {
      return;
    }
    this.checksSinceSweep = 0;
    for (const [key, value] of this.windows) {
      if (value.resetAtMs <= nowMs || this.windows.size > MAX_WINDOWS) {
        this.windows.delete(key);
      }
    }
  }
}

export function rateLimitSubjectHash(subject: RateLimitSubject): string {
  return createHash("sha256")
    .update(`${subject.type}:${subject.key}`)
    .digest("hex")
    .slice(0, 16);
}
