// Tunnel TLS from the control plane to fixed catalog destinations. The
// tunnel has no access to the private runtime, database or credentials.
import { createServer } from "node:http";
import { connect } from "node:net";
import registry from "./model-providers.json" with { type: "json" };

const hosts = new Map(Object.values(registry.providers).map(({ domain }) => [domain + ":443", domain]));
const configured = process.env.BEANPILOT_MODEL_COMPAT_DOMAINS;
if (configured) {
  const extra = new Set(configured.split(",").map(host => host.trim().toLowerCase()));
  if (extra.size > 16) throw new Error("Too many configured model hosts");
  for (const host of extra) {
    if (host.length > 253 || !/^[a-z]{2,63}$/.test(host.split(".").at(-1))
      || !host.includes(".") || host.endsWith(".localhost")
      || !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      || ["openai", "deepseek", "mistral"].some(id => registry.providers[id].domain === host)) {
      throw new Error("Invalid configured model host");
    }
    hosts.set(host + ":443", host);
  }
}
const server = createServer({ headersTimeout: 5000, requestTimeout: 10000 },
  (_, res) => res.writeHead(403).end());
server.on("connect", (req, downstream, initial) => {
  const host = hosts.get(req.url);
  if (!host) return downstream.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  const upstream = connect({ host, port: 443, timeout: 10000 }, () => {
    upstream.setTimeout(150000);
    downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (initial.length) upstream.write(initial);
    downstream.pipe(upstream).pipe(downstream);
  });
  const close = () => { upstream.destroy(); downstream.destroy(); };
  upstream.on("timeout", close).on("error", close).on("close", close);
  downstream.on("error", close).on("close", close);
});
server.maxConnections = 32;
server.listen(8080, "tunnel-internal");
