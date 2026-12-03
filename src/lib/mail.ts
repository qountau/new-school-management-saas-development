import "server-only";
import nodemailer from "nodemailer";
import {mailConfigurationReadiness} from "@/lib/mail-config";

function settings() {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASSWORD;
  const from = process.env.MAIL_FROM?.trim();
  const port = Number(process.env.SMTP_PORT);
  if (!mailConfigurationReadiness().ok || !host || !user || !pass || !from) {
    throw new Error("Email delivery is unavailable: SMTP configuration is missing or invalid");
  }
  return { host, user, pass, from, port };
}

export async function sendAuthEmail(input: { to: string; subject: string; text: string; html: string }) {
  const { host, user, pass, from, port } = settings();
  const transport = nodemailer.createTransport({
    host, 
    port, 
    secure: port === 465, 
    requireTLS: port !== 465, // 🟢 PERMANENT FIX: Forces STARTTLS on port 587
    auth: { user, pass },
    disableFileAccess:true,disableUrlAccess:true,
    connectionTimeout:10_000,greetingTimeout:10_000,socketTimeout:20_000,
  });
  try{await transport.sendMail({from,to:input.to,subject:input.subject,text:input.text,html:input.html});}
  finally{transport.close();}
}