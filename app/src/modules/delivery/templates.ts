import { config } from '../../config';
import { fromMicros } from '../../shared/money';
import type { Mail } from './mailer';

// The two emails a cardholder gets, as HTML with a plain text twin. The cardholder is the buyer, or someone a buyer or a
// payroll file named, so the words must be true for all of them. The address is never repeated in the body: whoever
// orders types it, and a mail program would turn a web address hidden in it into a link. No card number and no last digits.
// Tables and inline styles: mail programs drop the rest.

type Content = Omit<Mail, 'to' | 'idemKey'>;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** `visa_online` or `visa-us-virtual` -> Visa; an unknown product stays a plain "prepaid". */
const network = (productId: string) =>
  /mastercard/i.test(productId) ? 'Mastercard' : /visa/i.test(productId) ? 'Visa' : '';

const dollars = (micros: bigint) =>
  Number(fromMicros(micros)).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

const FONT = "font-family:Inter,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";
const P = `margin:0 0 20px;${FONT}font-size:16px;line-height:25px;color:#d5cfc6;`;
const SMALL = `margin:0 0 12px;${FONT}font-size:13px;line-height:20px;color:#a7a099;`;

function page(o: { title: string; preview: string; hero: boolean; body: string; why: string }): string {
  const site = config.CARD_LINK_ORIGIN;
  const host = new URL(site).host;
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>${escapeHtml(o.title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#090b0a;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${escapeHtml(o.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#090b0a" style="background-color:#090b0a;">
<tr><td align="center" style="padding:32px 12px;">
<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#141514" style="max-width:560px;background-color:#141514;border:1px solid #34302b;border-radius:16px;overflow:hidden;">
<tr><td style="padding:22px 32px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td><img src="${site}/brand/apple-touch-icon.png" width="32" height="32" alt="" style="display:block;border:0;border-radius:8px;"></td>
<td style="padding-left:12px;${FONT}font-size:19px;font-weight:600;color:#f8f5f0;">Kestrel</td>
</tr></table>
</td></tr>
${o.hero ? `<tr><td><img src="${site}/brand/kestrel-email.jpg" width="560" alt="" style="display:block;width:100%;max-width:560px;height:auto;border:0;"></td></tr>\n` : ''}<tr><td style="padding:32px 32px 16px;">
<h1 style="margin:0 0 16px;${FONT}font-size:26px;line-height:33px;font-weight:600;color:#f8f5f0;">${escapeHtml(o.title)}</h1>
${o.body}
</td></tr>
<tr><td style="padding:22px 32px 20px;border-top:1px solid #34302b;">
<p style="${SMALL}">${escapeHtml(o.why)}</p>
<p style="${SMALL}">Kestrel never asks for your card number, a password or a wallet key.</p>
<p style="${SMALL}"><a href="${site}" style="color:#ffa366;text-decoration:none;">${host}</a></p>
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}

export function cardReadyMail(o: {
  orderId: string;
  productId: string;
  amountMicros: bigint;
  link: string;
}): Content {
  const card = `${dollars(o.amountMicros)} prepaid ${network(o.productId) || 'card'}`;
  const title = 'Your Kestrel card is ready';
  const intro = `The order is complete: the ${card} ordered on Kestrel with this email address is paid, loaded and ready to use.`;
  const next = `To keep it safe, we ask for this email address and send you a 6-digit code before we show the card. Keep the link private: you can open it again whenever you need the card.`;
  const why =
    'You got this email because this address was given for the card when it was ordered on Kestrel.';
  const rows: [string, string][] = [
    ['Card', `Prepaid ${network(o.productId) || 'card'}, virtual`],
    ['Loaded', `${dollars(o.amountMicros)} USD`],
    ['Order', o.orderId.slice(0, 12)],
  ];
  const cell = `padding:12px 0;border-top:1px solid #34302b;${FONT}font-size:15px;line-height:22px;`;
  return {
    subject: `Kestrel order complete: your ${network(o.productId) || 'prepaid'} card is ready`,
    text: [
      `${title}.`,
      '',
      intro,
      '',
      ...rows.map(([k, v]) => `${k}: ${v}`),
      '',
      'View your card:',
      o.link,
      '',
      next,
      '',
      why,
      'Kestrel never asks for your card number, a password or a wallet key.',
    ].join('\n'),
    html: page({
      title,
      preview: `Your ${card} is loaded and ready to use.`,
      hero: true,
      why,
      body: `<p style="${P}">${escapeHtml(intro)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 26px;border-bottom:1px solid #34302b;">
${rows.map(([k, v]) => `<tr><td style="${cell}color:#a7a099;">${k}</td><td align="right" style="${cell}color:#f8f5f0;font-weight:600;">${escapeHtml(v)}</td></tr>`).join('\n')}
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 26px;"><tr><td align="center" bgcolor="#ffa366" style="border-radius:10px;background-color:#ffa366;mso-padding-alt:15px 24px;"><a href="${escapeHtml(o.link)}" style="display:block;padding:15px 24px;${FONT}font-size:16px;line-height:22px;font-weight:600;color:#1a120b;text-decoration:none;">View your card</a></td></tr></table>
<p style="${P}">${escapeHtml(next)}</p>`,
    }),
  };
}

export function cardCodeMail(code: string): Content {
  const title = 'Your code to view your card';
  const use =
    'Enter it only on the Kestrel card page you opened from our email. It works for 10 minutes, once.';
  const why =
    'You got this email because someone entered this address on your card page. If it was not you, ignore it: the card stays hidden without the code.';
  return {
    subject: 'Your Kestrel card code',
    text: [`Your code is ${code}.`, '', use, '', why].join('\n'),
    html: page({
      title,
      preview: 'It works for 10 minutes.',
      hero: false,
      why,
      body: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;"><tr><td align="center" bgcolor="#1f1d1a" style="padding:20px 12px;border:1px solid #34302b;border-radius:10px;background-color:#1f1d1a;font-family:'JetBrains Mono',Menlo,Consolas,monospace;font-size:32px;line-height:40px;font-weight:600;letter-spacing:8px;color:#ffa366;">${escapeHtml(code)}</td></tr></table>
<p style="${P}">${use}</p>`,
    }),
  };
}
