import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { config } from "../config.js";
import { getPool } from "../db/pool.js";
import { getStandaloneOwner } from "../db/standalone.js";
import { sendResetPasswordEmail } from "../services/email.js";
import { getMcpConnection } from "../db/mcp-connections.js";

const mcpScopes = ["openid", "profile", "email", "offline_access", "ledger:read", "ledger:propose", "ledger:execute"];

export const AUTH_BASE_PATH = "/api/auth";

export const auth = betterAuth({
  baseURL: config.betterAuthUrl,
  database: getPool(),
  secret: config.betterAuthSecret,
  databaseHooks: config.standalone ? {
    session: {
      create: {
        async before(session) {
          if ((await getStandaloneOwner())?.userId !== session.userId) return false as const;
        },
      },
    },
  } : undefined,
  emailAndPassword: {
    enabled: true,
    // Guest mode uses internal sign-up only. It never registers the public auth router.
    disableSignUp: !config.allowOpenRegistration && !config.demo,
    sendResetPassword: config.standalone ? undefined : async ({ user, url }) => {
      const locale = await findUserLocale(user.email);
      await sendResetPasswordEmail(user.email, url, locale);
    },
  },
  // Fastify exposes Better Auth under /api/auth/* and the browser client
  // uses the same public path. Keeping this aligned is also required by the
  // MCP OAuth metadata endpoints.
  basePath: AUTH_BASE_PATH,
  trustedOrigins: [...config.authOrigins],
  // Provider diagnostics can include raw callback URLs. The Fastify adapter
  // logs only request IDs, status codes and sanitized failure reasons.
  logger: { disabled: true },
  plugins: config.mcpEnabled && config.mcpOAuthEnabled
    ? [
      jwt(),
      mcp({
        loginPage: `${config.frontendUrl}/login`,
        consentPage: `${config.frontendUrl}/mcp/consent`,
        resource: config.mcpPublicBaseUrl,
        scopes: mcpScopes,
        accessTokenExpiresIn: 15 * 60,
        refreshTokenExpiresIn: 30 * 24 * 60 * 60,
        refreshTokenReuseInterval: 30,
        allowDynamicClientRegistration: false,
        allowPublicClientPrelogin: true,
        clientRegistrationRequirePKCE: true,
        customAccessTokenClaims: async ({ resources, metadata }) => {
          const resource = resources?.find((value) => value.startsWith(`${config.mcpPublicBaseUrl.replace(/\/$/, "")}/c/`));
          if (!resource) return {};
          const row = await getMcpConnection(resource.slice(resource.lastIndexOf("/c/") + 3));
          return row?.status === "active" && row.resource === resource
            ? { "https://beanpilot.dev/mcp_connection_id": row.id,
              ...(typeof metadata?.token_generation === "string" ? { "https://beanpilot.dev/mcp_token_generation": metadata.token_generation } : {}) }
            : {};
        },
      }),
    ]
    : [],
});

async function findUserLocale(email: string): Promise<string | null> {
  const result = await getPool().query<{ locale: string | null }>(
    `SELECT locale FROM "user" WHERE LOWER(email) = LOWER($1) LIMIT 1`,
    [email],
  );
  return result.rows[0]?.locale ?? null;
}
