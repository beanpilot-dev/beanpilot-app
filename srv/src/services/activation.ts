import { FastifyBaseLogger } from "fastify";
import { config } from "../config.js";
import { renderActivationEmail, sendEmail } from "./email.js";

export async function sendActivationEmail(
  email: string,
  token: string,
  locale?: string | null,
  logger?: FastifyBaseLogger,
): Promise<void> {
  const activationLink = new URL("/activate", config.frontendUrl);
  activationLink.searchParams.set("token", token);
  const rendered = await renderActivationEmail(activationLink.toString(), locale);

  await sendEmail({
    to: email,
    subject: rendered.subject,
    html: rendered.html,
    logger,
  });
}
