import "server-only";
import nodemailer from "nodemailer";

function settings() {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASSWORD;
  const from = process.env.MAIL_FROM?.trim();
  const port = Number(process.env.SMTP_PORT ?? "587");
  if (!host || !user || !pass || !from || !Number.isInteger(port)) {
    throw new Error("Email delivery is unavailable: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and MAIL_FROM are required");
  }
  return { host, user, pass, from, port };
}

export async function sendAuthEmail(input: { to: string; subject: string; text: string; html: string }) {
  const { host, user, pass, from, port } = settings();
  const transport = nodemailer.createTransport({
    host, port, secure: port === 465, auth: { user, pass },
    disableFileAccess: true, disableUrlAccess: true,
  });
  await transport.sendMail({ from, to: input.to, subject: input.subject, text: input.text, html: input.html });
}
