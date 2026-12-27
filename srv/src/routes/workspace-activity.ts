import type { FastifyInstance } from "fastify";
import { requireOwnerWorkspace } from "../db/workspaces.js";
import { listWorkspaceActivity } from "../db/workspace-activity.js";
import { requireAuth } from "../middleware/auth.js";

export default async function workspaceActivityRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { limit?: string } }>("/workspace/activity", { preHandler: requireAuth }, async (request, reply) => {
    const workspace = await requireOwnerWorkspace(request.user!.id);
    if (!workspace) return reply.code(404).send({ detail: "Workspace not found" });
    const parsedLimit = request.query.limit === undefined ? 20 : Number(request.query.limit);
    const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(Math.trunc(parsedLimit), 1), 20) : 20;
    return { events: await listWorkspaceActivity(request.user!.id, workspace.id, limit) };
  });
}
