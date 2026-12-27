import { config } from "../config.js";
import { FastifyInstance } from "fastify";

export default async function healthRoutes(app: FastifyInstance) {
  app.get("/health", async () => {
    return { status: "ok", ...(config.demo && { model: Boolean(config.llmApiKey) }) };
  });
}
