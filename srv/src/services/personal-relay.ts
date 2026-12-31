import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import {
  invokePersonal, ModelError, modelStatus, personalMetadata, requireGrantLedger, type ModelScope, type PersonalSource,
} from "./personal-vault.js";

interface GrantInput extends PersonalSource {
  requestId: string;
  conversationId: string;
  purpose: "chat" | "title";
}

interface Grant {
  source: GrantInput;
  deadline: number;
  remaining: number;
  active: boolean;
  signal: AbortSignal;
  release: () => void;
}

// Process-local, single-run grants. Only the opaque handle goes to Core.
// Multiple tool rounds share a grant but cannot spend it concurrently.
const grants = new Map<string, Grant>();

export async function issueGrant(input: GrantInput) {
  if (!config.personalModels || config.demo) throw new ModelError("model_unavailable");
  const personal = await personalMetadata(input);
  if (!input.requestId || !input.conversationId || !personal?.available || personal.version !== input.version
    || personal.provider !== input.provider || personal.model !== input.model) {
    throw new ModelError("model_unauthorized");
  }
  await requireGrantLedger(input);
  if (grants.size >= 4096) throw new ModelError("model_quota");
  const grant = randomBytes(32).toString("base64url");
  const controller = new AbortController();
  const release = () => {
    clearTimeout(timer);
    grants.delete(grant);
    controller.abort();
  };
  const chat = input.purpose === "chat";
  const ttl = chat ? 300_000 : 25_000;
  const timer = setTimeout(release, ttl).unref();
  grants.set(grant, {
    source: { ...input }, deadline: Date.now() + ttl, remaining: chat ? 24 : 1,
    active: false, signal: controller.signal, release,
  });
  // Core configures the wire protocol. Only this process holds the actual
  // destination, exact model and key, pinned throughout this grant.
  const profile = input.provider === "openai" || input.provider === "deepseek" ? input.provider : "compatible";
  return { grant, release, profile };
}

export function revokeGrants(scope: ModelScope, version: string) {
  for (const grant of grants.values()) {
    const source = grant.source;
    if (source.workspaceId === scope.workspaceId && source.userId === scope.userId
      && source.bindingId === scope.bindingId && source.version === version) grant.release();
  }
}

const call = z.strictObject({ name: z.string(), arguments: z.string() });
const message = z.strictObject({
  role: z.enum(["user", "assistant", "system", "developer", "tool"]),
  name: z.string().optional(), tool_call_id: z.string().optional(),
  reasoning_content: z.string().nullable().optional(),
  content: z.union([z.string(), z.array(z.strictObject({ type: z.literal("text"), text: z.string() }))]).nullish(),
  tool_calls: z.array(z.strictObject({ type: z.literal("function"), id: z.string(), function: call })).optional(),
});
const completion = z.strictObject({
  model: z.string(), messages: z.array(message).min(1), stream: z.boolean().optional(),
  stream_options: z.strictObject({ include_usage: z.boolean() }).optional(),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().positive().max(16384).optional(),
  max_completion_tokens: z.number().int().positive().max(16384).optional(),
  tools: z.array(z.strictObject({
    type: z.literal("function"),
    function: z.strictObject({
      name: z.string(), description: z.string().optional(), strict: z.boolean().optional(),
      parameters: z.record(z.string(), z.unknown()).optional(),
    }),
  })).optional(),
  tool_choice: z.enum(["auto", "none", "required"]).optional(),
  parallel_tool_calls: z.boolean().optional(),
  thinking: z.strictObject({ type: z.literal("disabled") }).optional(),
});

function fail(reply: FastifyReply, error: unknown) {
  const code = error instanceof ModelError ? error.code : "model_unavailable";
  return reply.code(modelStatus[code]).send({ error: { code, type: "model_error", message: code } });
}

// Keep provider failures, headers and diagnostic text out of Core. A stream
// interrupted after the first response byte is terminated, never replayed.
async function* events(body: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = "";
  const reader = body.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    pending += decoder.decode(chunk, { stream: true });
    if (pending.length > 2_000_000) throw new ModelError("model_unavailable");
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") {
        yield "data: [DONE]\n\n";
        void reader.cancel().catch(() => undefined);
        return;
      }
      const frame = JSON.parse(data);
      if (frame.error || !Array.isArray(frame.choices)) throw new ModelError("model_unavailable");
      yield `data: ${JSON.stringify(frame)}\n\n`;
    }
  }
  throw new ModelError("model_unavailable");
}

export function createRelay(): FastifyInstance {
  const relay = Fastify({ logger: false, disableRequestLogging: true, bodyLimit: 4 * 1024 * 1024 });
  relay.setErrorHandler((_error, _request, reply) => fail(reply, new ModelError("model_invalid")));
  relay.setNotFoundHandler((_request, reply) => reply.code(404).send({}));
  relay.post("/v1/chat/completions", async (request, reply) => {
    const auth = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "");
    const grant = auth && grants.get(auth[1]);
    if (!config.personalModels || !grant || grant.deadline <= Date.now()) {
      return fail(reply, new ModelError("model_unauthorized"));
    }
    const { source } = grant;
    const chat = source.purpose === "chat";
    const parsed = completion.safeParse(request.body);
    const id = request.headers["x-request-id"];
    if (!parsed.success || parsed.data.model !== source.model || Boolean(parsed.data.stream) !== chat
      || id !== source.requestId || request.url !== "/v1/chat/completions"
      || request.headers["proxy-authorization"] || request.headers["x-api-key"] || request.headers.cookie
      || request.headers["openai-organization"] || request.headers["openai-project"]
      || (source.provider !== "deepseek" && parsed.data.thinking)
      || (!chat && (parsed.data.tools || parsed.data.tool_choice || parsed.data.parallel_tool_calls))) {
      return fail(reply, new ModelError("model_invalid"));
    }
    if (grant.active || grant.remaining <= 0) return fail(reply, new ModelError("model_quota"));
    grant.active = true;
    grant.remaining--;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, grant.signal, AbortSignal.timeout(chat ? 120_000 : 18_000)]);
    // ServerResponse emits close on successful completion too. Aborting a
    // completed pipeline would invalidate the grant before the next tool turn.
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    try {
      const response = await invokePersonal(source, source.requestId, parsed.data, signal);
      const contentType = response.headers.get("content-type")?.split(";")[0].trim();
      if (contentType !== (chat ? "text/event-stream" : "application/json")) {
        void response.body!.cancel().catch(() => undefined);
        throw new ModelError("model_unavailable");
      }
      if (!chat) {
        const body = await response.json() as { choices?: unknown[]; error?: unknown };
        if (body.error || !Array.isArray(body.choices)) throw new ModelError("model_unavailable");
        return reply.header("Cache-Control", "no-store").send(body);
      }
      reply.hijack();
      reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      await pipeline(Readable.from(events(response.body!)), reply.raw, { signal });
    } catch (error) {
      grant.release();
      if (!reply.sent) return fail(reply, error);
      reply.raw.destroy();
    } finally {
      grant.active = false;
      if (!grant.remaining) grant.release();
    }
  });
  return relay;
}
