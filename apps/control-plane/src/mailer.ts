import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

export interface MagicLinkEmail {
  readonly to: string;
  readonly magicUrl: string;
  readonly appSlug?: string;
}

export interface MailSendResult {
  readonly provider: "ses" | "resend" | "console";
  readonly devPreviewUrl?: string;
}

let sesClient: SESv2Client | null = null;

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export async function sendMagicLinkEmail(msg: MagicLinkEmail): Promise<MailSendResult> {
  const provider = process.env["EASIER_EMAIL_PROVIDER"];
  const resendKey = process.env["RESEND_API_KEY"];
  const fromEmail = process.env["EASIER_FROM_EMAIL"] ?? "Easier <auth@easier.sh>";
  const subject = msg.appSlug ? `Sign in to ${msg.appSlug} on Easier` : "Sign in to Easier";
  const html = `
    <div style="font-family:system-ui,sans-serif;max-width:480px;margin:0 auto;padding:24px;">
      <h2 style="margin:0 0 12px;">Sign in to ${escapeHtml(msg.appSlug ?? "Easier")}</h2>
      <p style="color:#4b5563;line-height:1.5;">Click the button below to finish signing in. This link expires in 10 minutes and can only be used once.</p>
      <p style="margin:24px 0;">
        <a href="${escapeHtml(msg.magicUrl)}" style="display:inline-block;background:#3b82f6;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600;">
          Sign in now
        </a>
      </p>
      <p style="color:#9ca3af;font-size:12px;">If you didn't request this email, you can safely ignore it.</p>
    </div>
  `;

  if (provider === "ses") {
    sesClient ??= new SESv2Client({ region: process.env["AWS_REGION"] ?? "eu-west-1" });
    await sesClient.send(
      new SendEmailCommand({
        FromEmailAddress: fromEmail,
        Destination: { ToAddresses: [msg.to] },
        Content: {
          Simple: {
            Subject: { Data: subject, Charset: "UTF-8" },
            Body: {
              Html: { Data: html, Charset: "UTF-8" },
              Text: { Data: `Sign in to ${msg.appSlug ?? "Easier"}: ${msg.magicUrl}`, Charset: "UTF-8" },
            },
          },
        },
      }),
    );
    return { provider: "ses" };
  }

  if (resendKey) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: fromEmail, to: [msg.to], subject, html }),
    });
    if (!res.ok) {
      throw new Error(`Resend API error (${res.status}): ${await res.text()}`);
    }
    return { provider: "resend" };
  }

  if (process.env["NODE_ENV"] === "production") {
    throw new Error("No email provider configured (set EASIER_EMAIL_PROVIDER=ses or RESEND_API_KEY)");
  }
  console.log(`\n[easier-auth] Magic Link for ${msg.to}${msg.appSlug ? ` (${msg.appSlug})` : ""}:\n  ${msg.magicUrl}\n`);
  return {
    provider: "console",
    devPreviewUrl: process.env["EASIER_DEV_MODE"] === "true" ? msg.magicUrl : undefined,
  };
}
