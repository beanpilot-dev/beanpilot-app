/** Real PostgreSQL, Fastify routes and Better Auth; no external email delivery. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";

const adminUrl = process.env.AUTH_FLOW_TEST_ADMIN_URL;
if (!adminUrl) throw new Error("AUTH_FLOW_TEST_ADMIN_URL required; refusing application database");
const admin = new pg.Pool({ connectionString: adminUrl });
const database = `account_activation_${process.pid}_${randomBytes(5).toString("hex")}`;
let created = false;
let pool: pg.Pool | undefined;
let closePool: (() => Promise<void>) | undefined;
let app: ReturnType<typeof Fastify> | undefined;
try {
  await admin.query(`CREATE DATABASE "${database}"`);
  created = true;
  const target = new URL(adminUrl);
  target.pathname = `/${database}`;
  Object.assign(process.env, {
    DATABASE_URL: target.toString(),
    BETTER_AUTH_URL: "http://localhost:9000",
    FRONTEND_URL: "http://localhost:3000",
    SITE_URL: "https://site.example.test",
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    ALLOW_OPEN_REGISTRATION: "false",
    MCP_ENABLED: "false",
    RATE_LIMIT_AUTH_MAX: "300", RATE_LIMIT_ACTIVATION_MAX: "300", RATE_LIMIT_INVITE_REQUEST_MAX: "300",
    SMTP_HOST: "", SMTP_USER: "", SMTP_PASS: "", EMAIL_FROM: "",
  });
  const { migrateDatabase } = await import("../src/db/migrate.js");
  closePool = (await import("../src/db/pool.js")).closePool;
  await migrateDatabase();
  pool = new pg.Pool({ connectionString: target.toString() });
  const { auth } = await import("../src/lib/auth.js");
  const { createActivationToken, verifyActivationToken } = await import("../src/db/activation-tokens.js");
  const { registerActivatedUser } = await import("../src/db/activation-registration.js");
  const { hashPassword } = await import("better-auth/crypto");
  const { copyAuthResponseHeaders } = await import("../src/lib/auth-response.js");
  const { isUniqueConstraintViolation } = await import("../src/db/errors.js");
  const { default: activationRoutes } = await import("../src/routes/activation.js");
  const { default: inviteRoutes } = await import("../src/routes/invite-requests.js");
  const { default: authRoutes } = await import("../src/routes/auth.js");
  let fakeNow = Date.now();
  let failNextSend = false;
  const sentEmails: Array<{ email: string; token: string }> = [];
  app = Fastify({ logger: false });
  const { config } = await import("../src/config.js");
  const { registerBrowserOrigins } = await import("../src/lib/cors-origins.js");
  await registerBrowserOrigins(app, config);
  await app.register(activationRoutes);
  await app.register(inviteRoutes, {
    now: () => fakeNow,
    resendCooldownMs: 60_000,
    sendActivationEmail: async (email, token) => {
      if (failNextSend) {
        failNextSend = false;
        throw new Error("smtp_send_failed");
      }
      sentEmails.push({ email, token });
    },
  });
  await app.register(authRoutes);
  app.get("/test-auth-cookies", async (_request, reply) => {
    const headers = new Headers();
    headers.append("set-cookie", "first=value; Path=/; HttpOnly");
    headers.append("set-cookie", "second=value; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/");
    copyAuthResponseHeaders(headers, reply);
    return { ok: true };
  });
  const headers = { host: "untrusted.test", origin: config.frontendUrl, "x-forwarded-host": "untrusted.test" };
  const password = randomBytes(18).toString("hex");
  async function register(token: string) {
    return app!.inject({ method: "POST", url: "/activation/register", headers, payload: { token, name: "Fixture", password } });
  }
  async function invite(email: string) {
    return app!.inject({ method: "POST", url: "/invite-requests", headers,
      payload: { email, getting_started: "new_to_beancount", agreed_terms: true } });
  }

  // Activation really reaches Better Auth, signs in and issues usable cookies.
  const { token } = await createActivationToken("registered@example.test");
  const registered = await register(token);
  assert.equal(registered.statusCode, 200);
  assert.equal((await verifyActivationToken(token)).reason, "used");
  const cookies = registered.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  assert.ok(cookies);
  const session = await app.inject({ method: "GET", url: "/api/auth/get-session", headers: { ...headers, cookie: cookies } });
  assert.equal(session.statusCode, 200);
  assert.equal(session.json().user.email, "registered@example.test");
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM workspace_members")).rows[0].count, 1);
  const reused = await register(token);
  assert.equal(reused.statusCode, 400);
  assert.equal(reused.json().code, "used");
  assert.ok(reused.json().request_id);
  const invalidVerification = await app.inject({ method: "GET", url: `/activation/verify?token=${token}`, headers });
  assert.equal(invalidVerification.json().reason, "used");
  assert.equal(invalidVerification.json().email, undefined);
  const expired = await createActivationToken("expired@example.test");
  await pool.query("UPDATE activation_tokens SET expires_at=NOW()-INTERVAL '1 second' WHERE token=$1", [expired.token]);
  assert.equal((await register(expired.token)).json().code, "expired");
  assert.equal((await register("synthetic-missing-token")).json().code, "not_found");
  const short = await createActivationToken("short@example.test");
  const shortResponse = await app.inject({ method: "POST", url: "/activation/register", headers,
    payload: { token: short.token, name: "Fixture", password: "short" } });
  assert.equal(shortResponse.json().code, "password_too_short");
  assert.equal((await verifyActivationToken(short.token)).valid, true);

  // Existing users are rejected before invite/token persistence, even without a prior invite.
  const countsBefore = await pool.query("SELECT (SELECT COUNT(*) FROM invite_requests) AS invites, (SELECT COUNT(*) FROM activation_tokens) AS tokens");
  const existing = await invite("  REGISTERED@EXAMPLE.TEST  ");
  assert.equal(existing.statusCode, 409);
  assert.equal(existing.json().code, "email_taken");
  assert.ok(existing.json().request_id);
  assert.deepEqual((await pool.query("SELECT (SELECT COUNT(*) FROM invite_requests) AS invites, (SELECT COUNT(*) FROM activation_tokens) AS tokens")).rows, countsBefore.rows);
  await pool.query("INSERT INTO invite_requests (id,email,getting_started,agreed_terms) VALUES ('prior','registered@example.test','new_to_beancount',true)");
  assert.equal((await invite("registered@example.test")).json().code, "email_taken");

  // SMTP failures return 503 without recording resend cooldown, so immediate retry succeeds with the same token.
  failNextSend = true;
  const failedInitial = await invite("retry-after-smtp@example.test");
  assert.equal(failedInitial.statusCode, 503);
  assert.equal(failedInitial.json().code, "activation_email_failed");
  assert.ok(failedInitial.json().request_id);
  const retriedInitial = await invite("retry-after-smtp@example.test");
  assert.equal(retriedInitial.statusCode, 201);
  assert.equal(sentEmails.filter((entry) => entry.email === "retry-after-smtp@example.test").length, 1);

  assert.equal((await invite("new@example.test")).statusCode, 201);
  const firstToken = sentEmails.find((entry) => entry.email === "new@example.test")?.token;
  assert.ok(firstToken);
  const immediateRepeat = await invite("NEW@example.test");
  assert.equal(immediateRepeat.statusCode, 429);
  assert.equal(immediateRepeat.json().code, "resend_cooldown");
  assert.ok(immediateRepeat.headers["retry-after"]);
  fakeNow += 61_000;
  const resentAfterCooldown = await invite("NEW@example.test");
  assert.equal(resentAfterCooldown.statusCode, 201);
  const sentForNew = sentEmails.filter((entry) => entry.email === "new@example.test");
  assert.equal(sentForNew.length, 2);
  assert.equal(sentForNew[1].token, firstToken);

  const concurrentInvites = await Promise.all(Array.from({ length: 5 }, () => invite("concurrent@example.test")));
  assert.equal(concurrentInvites.filter((r) => r.statusCode === 201).length, 1);
  for (const r of concurrentInvites.filter((r) => r.statusCode !== 201)) {
    assert.equal(r.statusCode, 429);
    assert.equal(r.json().code, "resend_cooldown");
  }
  // An expired invitation can actually recover through the form without duplicate rows.
  assert.equal((await invite("renew@example.test")).statusCode, 201);
  await pool.query("UPDATE activation_tokens SET expires_at=NOW()-INTERVAL '1 second' WHERE email='renew@example.test'");
  fakeNow += 61_000;
  const renewals = await Promise.all(Array.from({ length: 3 }, () => invite("RENEW@example.test")));
  assert.equal(renewals.filter((r) => r.statusCode === 201).length, 1);
  for (const r of renewals.filter((r) => r.statusCode !== 201)) {
    assert.equal(r.statusCode, 429);
    assert.equal(r.json().code, "resend_cooldown");
  }
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM invite_requests WHERE email='renew@example.test'")).rows[0].count, 1);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM activation_tokens WHERE email='renew@example.test' AND expires_at>NOW() AND used_at IS NULL")).rows[0].count, 1);
  const { renewExpiredActivationToken } = await import("../src/db/activation-tokens.js");
  assert.equal(await renewExpiredActivationToken("registered@example.test"), null);
  assert.equal((await invite("failure-renew@example.test")).statusCode, 201);
  await pool.query("UPDATE activation_tokens SET expires_at=NOW()-INTERVAL '1 second' WHERE email='failure-renew@example.test'");
  fakeNow += 61_000;
  await pool.query(`CREATE FUNCTION reject_fixture_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.email='failure-renew@example.test' THEN
      RAISE EXCEPTION 'private fixture SQL parameters: % %', NEW.email, NEW.token;
    END IF; RETURN NEW; END $$`);
  await pool.query("CREATE TRIGGER reject_fixture_renewal BEFORE INSERT ON activation_tokens FOR EACH ROW EXECUTE FUNCTION reject_fixture_renewal()");
  const failedRenewal = await invite("failure-renew@example.test");
  assert.equal(failedRenewal.statusCode, 500);
  assert.equal(failedRenewal.json().code, "invite_request_failed");
  assert.ok(failedRenewal.json().request_id);
  assert.equal(failedRenewal.body.includes("private fixture"), false);
  assert.equal(failedRenewal.body.includes("failure-renew@example.test"), false);
  await pool.query("DROP TRIGGER reject_fixture_renewal ON activation_tokens");
  await pool.query("DROP FUNCTION reject_fixture_renewal()");

  const { getPool } = await import("../src/db/pool.js");
  const routePool = getPool();
  const originalQuery = routePool.query;
  routePool.query = (async () => { throw new Error("private fixture database parameters"); }) as typeof routePool.query;
  try {
    const lookupFailures = [
      [await invite("lookup-failure@example.test"), "invite_request_failed"],
      [await app.inject({ method: "GET", url: "/activation/verify?token=synthetic-fixture", headers }), "verification_failed"],
      [await register("synthetic-fixture"), "registration_failed"],
    ] as const;
    for (const [response, code] of lookupFailures) {
      assert.equal(response.statusCode, 500);
      assert.equal(response.json().code, code);
      assert.ok(response.json().request_id);
      assert.equal(response.body.includes("private fixture"), false);
    }
  } finally { routePool.query = originalQuery; }

  // Unique-email registration races roll back token consumption rather than returning 500.
  const raceToken = await createActivationToken("registered@example.test");
  const duplicateRegistration = await registerActivatedUser({ token: raceToken.token, expectedEmail: "registered@example.test",
    userId: "duplicate", accountId: "duplicate-account", name: "Fixture", passwordHash: await hashPassword(password) });
  assert.equal(duplicateRegistration, "email_taken");
  assert.equal((await verifyActivationToken(raceToken.token)).valid, true);
  assert.equal((await register(raceToken.token)).json().code, "email_taken");
  const sameToken = await createActivationToken("race@example.test");
  const concurrentRegistrations = await Promise.all([register(sameToken.token), register(sameToken.token)]);
  assert.equal(concurrentRegistrations.filter((r) => r.statusCode === 200).length, 1);
  const loser = concurrentRegistrations.find((r) => r.statusCode !== 200)!;
  assert.ok([400, 409].includes(loser.statusCode));
  assert.ok(["used", "email_taken"].includes(loser.json().code));
  const mismatched = await createActivationToken("mismatch@example.test");
  assert.equal(await registerActivatedUser({ token: mismatched.token, expectedEmail: "other@example.test",
    userId: "mismatch", accountId: "mismatch-account", name: "Fixture", passwordHash: await hashPassword(password) }), "invalid_token");
  assert.equal((await verifyActivationToken(mismatched.token)).valid, true);

  // Once an account exists, an upstream failure returns a stable recovery contract.
  const originalHandler = auth.handler;
  try {
    for (const failure of ["response", "exception"] as const) {
      auth.handler = async () => {
        if (failure === "exception") throw new Error("synthetic failure");
        return new Response("private upstream response", { status: 404, headers: { "set-cookie": "invalid=value" } });
      };
      const recovery = await createActivationToken(`${failure}@example.test`);
      const response = await register(recovery.token);
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().code, "auto_login_failed");
      assert.ok(response.json().request_id);
      assert.equal(response.headers["set-cookie"], undefined);
      assert.equal(response.body.includes("private upstream"), false);
      assert.equal((await verifyActivationToken(recovery.token)).reason, "used");
      assert.equal((await invite(`${failure}@example.test`)).json().code, "email_taken");
    }
  } finally { auth.handler = originalHandler; }

  const cookieResponse = await app.inject({ method: "GET", url: "/test-auth-cookies" });
  assert.equal(cookieResponse.cookies.length, 2);
  assert.equal((cookieResponse.headers["set-cookie"] as string[]).length, 2);
  assert.equal(isUniqueConstraintViolation({ cause: { code: "23505", constraint: "other" } }, "user_email_key"), false);

  // Neighboring endpoints use the real public auth path and retain invite-only signup.
  assert.equal((await app.inject({ method: "GET", url: "/api/auth/registration-status" })).json().openRegistration, false);
  const closedSignup = await app.inject({ method: "POST", url: "/api/auth/sign-up/email", headers,
    payload: { email: "closed@example.test", name: "Fixture", password } });
  assert.equal(closedSignup.statusCode, 400);
  assert.equal(closedSignup.json().code, "EMAIL_PASSWORD_SIGN_UP_DISABLED");
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers,
    payload: { email: "registered@example.test", password } })).statusCode, 200);
  const redirectTo = config.frontendUrl + "/reset-password";
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/request-password-reset", headers,
    payload: { email: "absent@example.test", redirectTo } })).statusCode, 200);
  for (const unsafe of ["https://site.example.test/", "//untrusted.test", "/\\untrusted.test"]) {
    const denied = await app.inject({ method: "POST", url: "/api/auth/request-password-reset", headers,
      payload: { email: "absent@example.test", redirectTo: unsafe } });
    assert.equal(denied.statusCode, 403);
  }
  const badReset = await app.inject({ method: "POST", url: "/api/auth/reset-password", headers,
    payload: { token: "synthetic-invalid-token", newPassword: password } });
  assert.equal(badReset.statusCode, 400);
  assert.equal(badReset.json().code, "INVALID_TOKEN");

  // Capture delivery only; generate, validate and consume the real password-reset token.
  const context = await auth.$context;
  const emailOptions = context.options.emailAndPassword!;
  const originalSend = emailOptions.sendResetPassword;
  let resetToken = "";
  let resetUrl = "";
  emailOptions.sendResetPassword = async ({ token, url }) => { resetToken = token; resetUrl = url; };
  try {
    const requestReset = await app.inject({ method: "POST", url: "/api/auth/request-password-reset", headers,
      payload: { email: "registered@example.test", redirectTo } });
    assert.equal(requestReset.statusCode, 200);
    assert.ok(resetToken);
    const { frontendResetPasswordLink } = await import("../src/services/email.js");
    const link = new URL(frontendResetPasswordLink(resetUrl));
    assert.equal(link.origin, config.frontendUrl);
    assert.equal(link.pathname, "/reset-password");
    assert.ok(link.searchParams.get("token") === resetToken);
    const newPassword = randomBytes(18).toString("hex");
    const reset = await app.inject({ method: "POST", url: "/api/auth/reset-password", headers,
      payload: { token: resetToken, newPassword } });
    assert.equal(reset.statusCode, 200);
    const replay = await app.inject({ method: "POST", url: "/api/auth/reset-password", headers,
      payload: { token: resetToken, newPassword } });
    assert.equal(replay.statusCode, 400);
    const login = await app.inject({ method: "POST", url: "/api/auth/sign-in/email", headers,
      payload: { email: "registered@example.test", password: newPassword } });
    assert.equal(login.statusCode, 200);
  } finally { emailOptions.sendResetPassword = originalSend; }
  console.log("Account activation, invitation, cookies and neighboring auth regressions passed.");
} finally {
  await app?.close();
  await closePool?.();
  await pool?.end();
  if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
  await admin.end();
}
