// Tunnel TLS from the control plane to the two catalog destinations. The
// tunnel has no access to the private runtime, database or credentials.
import { createServer } from "node:http";
import { connect } from "node:net";

const hosts = new Map([
  ["api.openai.com:443", "api.openai.com"],
  ["api.deepseek.com:443", "api.deepseek.com"],
]);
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
