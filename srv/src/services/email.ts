import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FastifyBaseLogger } from "fastify";
import nodemailer from "nodemailer";
import { config } from "../config.js";
import { logOperationalEvent } from "../lib/logging.js";

export interface SendEmailOptions {
  to: string;
  subject: string;
  html: string;
  logger?: FastifyBaseLogger;
}

export type SupportedEmailLocale = "en" | "zh-CN";

export interface RenderedEmail {
  subject: string;
  html: string;
  locale: SupportedEmailLocale;
}

const templateDir = join(dirname(fileURLToPath(import.meta.url)), "..", "email-templates");

const emailCopy = {
  en: {
    activation: {
      subject: "Activate your BeanPilot account",
      title: "Activate your BeanPilot account",
      eyebrow: "Private beta invitation",
      body: "Welcome to BeanPilot. Use this secure link to activate your account and finish registration.",
      button: "Activate account",
      fallback: "If the button does not work, copy and paste this link into your browser:",
      note: "This invitation link is personal to this email address.",
    },
    resetPassword: {
      subject: "Reset your BeanPilot password",
      title: "Reset your BeanPilot password",
      eyebrow: "Account security",
      body: "We received a request to reset your BeanPilot password. Use this secure link to choose a new password.",
      button: "Reset password",
      fallback: "If the button does not work, copy and paste this link into your browser:",
      note: "If you did not request this, you can ignore this email.",
    },
  },
  "zh-CN": {
    activation: {
      subject: "激活你的 BeanPilot 账户",
      title: "激活你的 BeanPilot 账户",
      eyebrow: "内测邀请",
      body: "欢迎使用 BeanPilot。请使用这个安全链接激活账户并完成注册。",
      button: "激活账户",
      fallback: "如果按钮无法打开，请复制以下链接到浏览器：",
      note: "此邀请链接仅供这个邮箱地址使用。",
    },
    resetPassword: {
      subject: "重置你的 BeanPilot 密码",
      title: "重置你的 BeanPilot 密码",
      eyebrow: "账户安全",
      body: "我们收到了重置 BeanPilot 密码的请求。请使用这个安全链接设置新密码。",
      button: "重置密码",
      fallback: "如果按钮无法打开，请复制以下链接到浏览器：",
      note: "如果这不是你本人发起的请求，可以忽略这封邮件。",
    },
  },
} as const;

export function createTransport() {
  return nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    auth: {
      user: config.smtpUser,
      pass: config.smtpPass,
    },
    requireTLS: true,
  });
}

export async function sendEmail(options: SendEmailOptions) {
  try {
    validateEmailConfig();
    const transport = createTransport();
    const result = await transport.sendMail({
      from: config.emailFrom,
      replyTo: config.emailReplyTo || undefined,
      to: options.to,
      subject: options.subject,
      html: options.html,
    });
    if (options.logger) {
      logOperationalEvent(options.logger, "info", "email.sent", {
        recipient: redactEmailRecipient(options.to),
        accepted_count: result.accepted.length,
        rejected_count: result.rejected.length,
      });
    }
    return result;
  } catch (error) {
    if (options.logger) {
      logOperationalEvent(options.logger, "error", "email.send.failed", {
        recipient: redactEmailRecipient(options.to),
        error_type: error instanceof Error ? error.name || "Error" : "UnknownError",
        reason: emailFailureReason(error),
      });
    }
    throw error;
  }
}

export async function loadTemplate(name: "activation.html" | "reset-password.html"): Promise<string> {
  return readFile(join(templateDir, name), "utf8");
}

export function fillTemplate(html: string, vars: Record<string, string>): string {
  let rendered = html;
  for (const [key, value] of Object.entries(vars)) {
    rendered = rendered.replaceAll(`{{${key}}}`, escapeHtml(value));
  }
  return rendered;
}

export async function renderActivationEmail(
  activationLink: string,
  requestedLocale?: string | null,
): Promise<RenderedEmail> {
  const locale = normalizeEmailLocale(requestedLocale);
  const copy = emailCopy[locale].activation;
  const html = fillTemplate(await loadTemplate("activation.html"), {
    productName: "BeanPilot",
    lang: locale,
    title: copy.title,
    eyebrow: copy.eyebrow,
    body: copy.body,
    button: copy.button,
    fallback: copy.fallback,
    note: copy.note,
    activationLink,
  });
  return { subject: copy.subject, html, locale };
}

export async function renderResetPasswordEmail(
  resetLink: string,
  requestedLocale?: string | null,
): Promise<RenderedEmail> {
  const locale = normalizeEmailLocale(requestedLocale);
  const copy = emailCopy[locale].resetPassword;
  const html = fillTemplate(await loadTemplate("reset-password.html"), {
    productName: "BeanPilot",
    lang: locale,
    title: copy.title,
    eyebrow: copy.eyebrow,
    body: copy.body,
    button: copy.button,
    fallback: copy.fallback,
    note: copy.note,
    resetLink,
  });
  return { subject: copy.subject, html, locale };
}

export async function sendResetPasswordEmail(
  email: string,
  resetLink: string,
  locale?: string | null,
  logger?: FastifyBaseLogger,
): Promise<void> {
  const rendered = await renderResetPasswordEmail(frontendResetPasswordLink(resetLink), locale);
  await sendEmail({
    to: email,
    subject: rendered.subject,
    html: rendered.html,
    logger,
  });
}

export function normalizeEmailLocale(locale?: string | null): SupportedEmailLocale {
  const normalized = locale?.trim().toLowerCase();
  if (normalized === "zh" || normalized === "zh-cn" || normalized?.startsWith("zh-cn-")) {
    return "zh-CN";
  }
  return "en";
}

export function frontendResetPasswordLink(resetLink: string): string {
  const token = extractResetPasswordToken(resetLink);
  if (!token) return resetLink;
  const url = new URL("/reset-password", config.frontendUrl);
  url.searchParams.set("token", token);
  return url.toString();
}

export function redactEmailRecipient(email: string): string {
  const [localPart, domain] = email.split("@", 2);
  if (!localPart || !domain) return "[REDACTED_EMAIL]";
  return `***@${domain.toLowerCase()}`;
}

function extractResetPasswordToken(resetLink: string): string | null {
  try {
    const url = new URL(resetLink);
    const queryToken = url.searchParams.get("token");
    if (queryToken) return queryToken;
    const segments = url.pathname.split("/").filter(Boolean);
    const resetIndex = segments.lastIndexOf("reset-password");
    if (resetIndex >= 0 && segments[resetIndex + 1]) {
      return segments[resetIndex + 1];
    }
  } catch {
    return null;
  }
  return null;
}

function validateEmailConfig(): void {
  const missing = [
    ["SMTP_HOST", config.smtpHost],
    ["SMTP_USER", config.smtpUser],
    ["SMTP_PASS", config.smtpPass],
    ["EMAIL_FROM", config.emailFrom],
  ].filter(([, value]) => !value);

  if (missing.length > 0) {
    throw new Error("smtp_configuration_missing");
  }
}

function emailFailureReason(error: unknown): string {
  if (error instanceof Error && error.message === "smtp_configuration_missing") {
    return "smtp_configuration_missing";
  }
  return "smtp_send_failed";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
