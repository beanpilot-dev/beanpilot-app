import assert from "node:assert/strict";
import {
  InMemoryRateLimiter,
  rateLimitSubjectHash,
} from "../dist/services/rate-limit.js";
import { redactForLog } from "../dist/lib/logging.js";

const limiter = new InMemoryRateLimiter();
const policy = { max: 2, windowSeconds: 10, failClosed: true };
const userSubject = { type: "user", key: "user-rate-limit-test" };
const ipSubject = { type: "ip", key: "203.0.113.42" };
const start = new Date("2026-07-11T00:00:00.000Z");

const first = await limiter.check({ policyName: "chat", policy, subject: userSubject, now: start });
assert.equal(first.allowed, true, "first user request is allowed");
assert.equal(first.remaining, 1, "first request decrements remaining quota");

const second = await limiter.check({ policyName: "chat", policy, subject: userSubject, now: start });
assert.equal(second.allowed, true, "second user request is allowed");
assert.equal(second.remaining, 0, "second request consumes quota");

const denied = await limiter.check({ policyName: "chat", policy, subject: userSubject, now: start });
assert.equal(denied.allowed, false, "third user request is denied");
assert.equal(denied.retryAfterSeconds, 10, "denied request receives Retry-After window");

const anonymous = await limiter.check({ policyName: "auth", policy, subject: ipSubject, now: start });
assert.equal(anonymous.allowed, true, "anonymous IP subject has an independent bucket");

const afterReset = await limiter.check({
  policyName: "chat",
  policy,
  subject: userSubject,
  now: new Date(start.getTime() + 10_001),
});
assert.equal(afterReset.allowed, true, "quota resets after the window");
assert.equal(afterReset.remaining, 1, "reset window starts a fresh bucket");
assert.equal(limiter.size(), 2, "expired user bucket is replaced and anonymous bucket remains");

limiter.clear();
const concurrent = await Promise.all([
  limiter.check({ policyName: "pendingAction", policy, subject: userSubject, now: start }),
  limiter.check({ policyName: "pendingAction", policy, subject: userSubject, now: start }),
  limiter.check({ policyName: "pendingAction", policy, subject: userSubject, now: start }),
]);
assert.equal(concurrent.filter((decision) => decision.allowed).length, 2, "concurrent checks allow only quota count");
assert.equal(concurrent.filter((decision) => !decision.allowed).length, 1, "concurrent checks deny overflow");

const logPayload = redactForLog({
  event: "rate_limit.denied",
  rate_limit_policy: "chat",
  subject_type: userSubject.type,
  subject_hash: rateLimitSubjectHash(userSubject),
  user_id: userSubject.key,
  query: "Record 123.45 USD to Expenses:Secret",
  repo_url: "https://github.com/user/private-ledger.git",
  retry_after_seconds: denied.retryAfterSeconds,
});
assert.equal(logPayload.query, "[REDACTED_FINANCIAL_CONTENT]");
assert.equal(logPayload.repo_url, "[REDACTED_FINANCIAL_CONTENT]");
assert.equal(String(logPayload.subject_hash).includes(userSubject.key), false);
assert.equal(logPayload.retry_after_seconds, denied.retryAfterSeconds);

console.log("rate limiting verification passed");
