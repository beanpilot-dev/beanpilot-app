// A networkless, one-shot job. Each service mounts only its own volumes.
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";

const hex = () => randomBytes(32).toString("hex");
const source = process.env.STANDALONE_SOURCE_ID || "";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const fields = [
  ["db/password", hex, 0o400, /^[0-9a-f]{64}$/],
  ["control/session", hex, 0o400, /^[0-9a-f]{64}$/],
  ["control/model.key", () => randomBytes(32), 0o400, null],
  ["runtime/secret", hex, 0o444, /^[0-9a-f]{64}$/],
  ["runtime/source", () => source || randomUUID(), 0o444, uuid],
];
try {
  if (source && (!uuid.test(source) || /^[-0]+$/.test(source))) throw new Error();
  process.chdir("/run/beanpilot");
  const { LEDGER_UID: uid, LEDGER_GID: gid } = process.env;
  for (const id of [uid, gid]) {
    if (!/^[1-9][0-9]{0,9}$/.test(id) || Number(id) >= 4294967295) throw new Error();
  }
  const passwd = `root:x:0:0:root:/root:/bin/sh\nledger:x:${uid}:${gid}::/tmp:/bin/false\n`;
  if (!existsSync("runtime/passwd")) {
    writeFileSync("runtime/passwd", passwd, { flag: "wx", mode: 0o444 });
  }
  if (readFileSync("runtime/passwd", "utf8") !== passwd) throw new Error();
  // An incomplete restore must never silently rotate a key or bind a different ledger.
  const fresh = fields.every(([name]) => !existsSync(name));
  for (const [name, create, mode, pattern] of fields) {
    if (fresh) {
      writeFileSync(name, create(), { flag: "wx", mode: 0o400 });
      chmodSync(name, mode);
    }
    const stat = lstatSync(name);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== mode) throw new Error();
    const value = readFileSync(name);
    if (pattern ? !pattern.test(value.toString()) : value.length !== 32) throw new Error();
    if (source && name === "runtime/source" && value.toString() !== source) throw new Error();
  }
} catch {
  console.error("Installation keys incomplete or inconsistent. Restore the matching key volumes.");
  process.exitCode = 1;
}
