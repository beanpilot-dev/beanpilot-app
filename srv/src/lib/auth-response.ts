import type { FastifyReply } from "fastify";

/** Fetch combines Set-Cookie in forEach; browsers require separate headers. */
export function copyAuthResponseHeaders(headers: Headers, reply: FastifyReply): void {
  headers.forEach((value, key) => {
    if (key.toLowerCase() !== "set-cookie") reply.header(key, value);
  });
  const cookies = headers.getSetCookie();
  if (cookies.length > 0) reply.header("set-cookie", cookies);
}
