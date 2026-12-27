const LOCAL_APP = "http://localhost:3000";
const LOCAL_ORIGINS = [LOCAL_APP, "http://127.0.0.1:3000", "http://[::1]:3000"];

export function isLoopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

// URL also accepts inputs such as https:host, backslashes, empty credentials
// and shortened numeric IPs. Public addresses must be unambiguous HTTP URLs.
export function parseWebUrl(value: string): URL | null {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || /[@%*,]/.test(authority) || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port === "0") return null;
    if (isLoopback(url) && authority.toLowerCase().replace(/:\d+$/, "") !== url.hostname) return null;
    return url;
  } catch {
    return null;
  }
}

function publicOrigin(name: string, value: string, insecureHttp: boolean): string {
  const url = parseWebUrl(value);
  if (!url || !/^https?:\/\/[^/?#]+\/?$/i.test(value)) {
    throw new Error(name + " must be an HTTP(S) origin without credentials, path, query, or fragment");
  }
  if (url.protocol === "http:" && !isLoopback(url) && !insecureHttp) {
    throw new Error(name + " requires HTTPS outside loopback unless ALLOW_INSECURE_HTTP is enabled");
  }
  return url.origin;
}

export function resolvePublicUrls(env: NodeJS.ProcessEnv) {
  const insecureHttp = env.ALLOW_INSECURE_HTTP === "true";
  const auth = env.BETTER_AUTH_URL && publicOrigin("BETTER_AUTH_URL", env.BETTER_AUTH_URL, insecureHttp);
  const frontendUrl = env.FRONTEND_URL ? publicOrigin("FRONTEND_URL", env.FRONTEND_URL, insecureHttp) : auth || LOCAL_APP;
  const betterAuthUrl = auth || frontendUrl;
  const siteUrl = env.SITE_URL ? publicOrigin("SITE_URL", env.SITE_URL, insecureHttp) : null;
  const browserOrigins = new Set(!env.FRONTEND_URL && !env.BETTER_AUTH_URL ? LOCAL_ORIGINS : [frontendUrl]);
  const authOrigins = new Set([...browserOrigins, betterAuthUrl]);
  // Better Auth also appends this variable to its callback allowlist.
  if (env.BETTER_AUTH_TRUSTED_ORIGINS && env.BETTER_AUTH_TRUSTED_ORIGINS.split(",").some(value => !authOrigins.has(value))) {
    throw new Error("BETTER_AUTH_TRUSTED_ORIGINS must contain only configured app and auth origins");
  }

  const resource = env.MCP_PUBLIC_BASE_URL || frontendUrl + "/api/mcp";
  const mcp = parseWebUrl(resource);
  if (!mcp || /[?#]/.test(resource)) {
    throw new Error("MCP_PUBLIC_BASE_URL must be an absolute HTTP(S) URL without credentials, query, or fragment");
  }
  const secureResource = mcp.protocol === "https:" || isLoopback(mcp);
  if (env.MCP_ENABLED === "true" && !secureResource && env.MCP_ALLOW_INSECURE_HTTP !== "true") {
    throw new Error("MCP_PUBLIC_BASE_URL requires HTTPS outside loopback unless MCP_ALLOW_INSECURE_HTTP is enabled");
  }
  return {
    frontendUrl, betterAuthUrl, siteUrl, browserOrigins, authOrigins,
    mcpPublicBaseUrl: mcp.href.replace(/\/$/, ""),
    mcpOAuthEnabled: secureResource && [frontendUrl, betterAuthUrl].every(value =>
      value.startsWith("https:") || isLoopback(new URL(value))),
  };
}
