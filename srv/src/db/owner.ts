import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { requireStandaloneConfig } from "../config.js";
import { checkDatabaseConnection, closePool, verifyDatabaseSchema } from "./pool.js";
import { configureStandaloneOwner } from "./standalone.js";

async function readCredentials(command: "init" | "rebind"): Promise<unknown> {
  if (!process.stdin.isTTY) {
    let data = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) {
      data += chunk;
      if (data.length > 4096) return null;
    }
    try { return JSON.parse(data); } catch { return null; }
  }
  // Keep the terminal in readline's raw mode and suppress credential echo.
  const prompt = createInterface({
    input: process.stdin,
    output: new Writable({ write(_chunk, _encoding, done) { done(); } }),
    terminal: true,
  });
  try {
    process.stderr.write("Owner email (hidden) > ");
    const email = await prompt.question("");
    process.stderr.write("\nOwner password (hidden) > ");
    const password = await prompt.question("");
    if (command === "init") {
      process.stderr.write("\nConfirm password (hidden) > ");
      if (password !== await prompt.question("")) return null;
    }
    return { email, password };
  } finally {
    process.stderr.write("\n");
    prompt.close();
  }
}

async function run() {
  const command = process.argv[2];
  if (process.argv.length !== 3 || (command !== "init" && command !== "rebind")) {
    return { ok: false, code: "expected_init_or_rebind" };
  }
  requireStandaloneConfig();
  await checkDatabaseConnection();
  await verifyDatabaseSchema();
  return configureStandaloneOwner(command, await readCredentials(command));
}

try {
  const result = await run();
  if (result.ok) {
    console.log("Owner configured. Ledger status", result.code);
  } else {
    console.error("Owner configuration failed", result.code);
    process.exitCode = 1;
  }
} catch {
  console.error("Owner configuration failed", "initialization_failed");
  process.exitCode = 1;
} finally {
  await closePool();
}
