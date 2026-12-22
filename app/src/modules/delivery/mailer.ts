import { config, secrets } from '../../config';

// Mail through Resend's HTTP API. Errors carry a status only: never the address, the link or a code.

export type Mail = { to: string; subject: string; text: string; html: string; idemKey?: string };

export class MailError extends Error {}

/** Injectable for tests. */
export const mailSettings = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  apiKey: (): string => secrets.MAIL_API_KEY,
  from: (): string => config.MAIL_FROM,
  timeoutMs: 5_000,
};

export const mailConfigured = (): boolean => mailSettings.apiKey() !== '' && mailSettings.from() !== '';

export async function sendMail(m: Mail): Promise<void> {
  if (!mailConfigured()) throw new MailError('mail is not configured');
  let res: Response;
  try {
    res = await mailSettings.fetch('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${mailSettings.apiKey()}`,
        'content-type': 'application/json',
        ...(m.idemKey ? { 'idempotency-key': m.idemKey } : {}),
      },
      body: JSON.stringify({
        from: mailSettings.from(),
        to: [m.to],
        subject: m.subject,
        text: m.text,
        html: m.html,
      }),
      signal: AbortSignal.timeout(mailSettings.timeoutMs),
    });
  } catch {
    throw new MailError('mail service did not answer');
  }
  await res.body?.cancel();
  if (!res.ok) throw new MailError(`mail service answered ${res.status}`);
}
