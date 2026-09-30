/**
 * Selorg workforce (Rider / Picker) — email verification (OTP) template.
 *
 * Table-based, inline-styled markup for broad email-client support
 * (Outlook/mso conditionals included). Supports 4–6 digit codes; the code is
 * kept as a string so leading zeros survive.
 */

const OTP_MAX_DIGITS = 6;

export type WorkforceEmailApp = "Rider" | "Picker";

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface WorkforceVerificationEmail {
  subject: string;
  html: string;
  text: string;
}

export function renderWorkforceVerificationEmail(params: {
  app: WorkforceEmailApp;
  otp: string;
  expiresInMinutes: number;
  year?: number;
}): WorkforceVerificationEmail {
  const label = params.app;
  const brand = `Selorg ${label}`;
  const safeOtp = escapeHtml(String(params.otp).slice(0, OTP_MAX_DIGITS));
  const safeExpiry = escapeHtml(String(params.expiresInMinutes));
  const year = params.year ?? new Date().getFullYear();

  return {
    subject: `${brand} — Your verification code`,
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${brand} — Your verification code</title>
<style>
body,table,td,p{margin:0;padding:0}table{border-collapse:collapse;mso-table-lspace:0;mso-table-rspace:0}body{-webkit-text-size-adjust:100%}
@media only screen and (max-width:620px){.outer{padding:20px 12px!important}.content{padding:36px 24px!important}.brand{padding-bottom:36px!important}.title{font-size:25px!important;line-height:33px!important}.otp{font-size:36px!important;letter-spacing:5px!important;padding-left:5px!important}.footer{padding-top:36px!important}}
</style>
</head>
<body style="margin:0;padding:0;background-color:#f1f6f3;font-family:Arial,Helvetica,sans-serif;color:#1c1e1d;">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">Use your verification code to continue in the ${brand} app.</div>
<table role="presentation" width="100%" bgcolor="#f1f6f3" style="width:100%;background-color:#f1f6f3;">
<tr><td class="outer" align="center" style="padding:40px 20px;">
<!--[if mso]><table role="presentation" width="640" align="center"><tr><td><![endif]-->
<table role="presentation" width="100%" bgcolor="#ffffff" style="width:100%;max-width:640px;background-color:#ffffff;border:1px solid #dce9e1;border-top:5px solid #178457;border-radius:22px;border-collapse:separate;">
<tr><td class="content" align="center" style="padding:40px 48px 32px;">
<table role="presentation" width="100%">
<tr><td class="brand" align="center" style="padding-bottom:32px;">
<p style="font-size:32px;line-height:40px;letter-spacing:-1.2px;font-weight:700;color:#145c3c;">Selorg<span style="color:#28a76f;">.</span><span style="font-size:21px;letter-spacing:-0.5px;font-weight:400;color:#557260;"> ${label}</span></p>
</td></tr>
<tr><td align="center">
<p style="margin:0 0 14px;"><span style="display:inline-block;padding:7px 12px;border-radius:20px;background-color:#eaf6ee;color:#28714d;font-size:10px;line-height:14px;font-weight:700;letter-spacing:1.5px;">EMAIL VERIFICATION</span></p>
<h1 class="title" style="margin:0 0 20px;font-size:30px;line-height:38px;font-weight:700;letter-spacing:-0.6px;color:#173c2a;">Verify your email</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:24px;color:#4f5451;">Use the verification code below to continue.<br>Enter it in the ${brand} app.</p>
<table role="presentation" width="100%" bgcolor="#edf8f1" style="width:100%;background-color:#edf8f1;border:1px solid #cfe8d9;border-radius:16px;border-collapse:separate;">
<tr><td align="center" style="padding:24px 12px;">
<p style="margin:0 0 12px;color:#48745b;font-size:10px;line-height:16px;font-weight:700;letter-spacing:1.8px;">YOUR ONE-TIME CODE</p>
<p class="otp" style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:42px;line-height:52px;font-weight:700;letter-spacing:7px;padding-left:7px;color:#145c3c;">${safeOtp}</p>
<p style="margin:14px 0 0;color:#4f705a;font-size:12px;line-height:20px;">Expires in <strong>${safeExpiry} minutes</strong></p>
</td></tr></table>
<p style="margin:22px 0 0;font-size:12px;line-height:21px;color:#68776d;">If you didn’t request this code, you can ignore this email.</p>
<p style="margin:12px 0 0;font-size:12px;line-height:20px;color:#68776d;">For your security, never share this code.</p>
</td></tr>
<tr><td class="footer" align="center" style="padding-top:32px;">
<table role="presentation" width="88%" style="width:88%;"><tr><td align="center" style="border-top:1px solid #e0ebe4;padding-top:22px;">
<p style="font-size:13px;line-height:21px;color:#346348;font-weight:700;">${brand}</p>
<p style="margin:6px 0 0;font-size:11px;line-height:18px;color:#758579;">This is an automated account verification email.</p>
<p style="margin:20px 0 0;font-size:11px;line-height:18px;color:#758579;">&copy; ${year} ${brand}. All rights reserved.</p>
</td></tr></table>
</td></tr>
</table>
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body>
</html>`,
    text: [
      `${brand} — Verify your email`,
      "",
      `Your verification code is ${safeOtp}.`,
      `It expires in ${safeExpiry} minutes.`,
      "",
      "If you did not request this code, you can ignore this email.",
      "For your security, never share this code.",
      "",
      `(c) ${year} ${brand}. All rights reserved.`,
    ].join("\n"),
  };
}
