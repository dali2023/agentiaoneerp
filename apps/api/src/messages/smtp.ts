import { isIP } from 'node:net';
import MailComposer from 'nodemailer/lib/mail-composer';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { isPublicAddress, publicLookup } from '../ai/fetcher.js';
import { config } from '../common/config.js';

export type MailErrorCode = 'smtp_host' | 'smtp_connect' | 'smtp_auth' | 'smtp_refused' | 'smtp_uncertain';
export class MailError extends Error {
  /** transient : refus certain mais passager, un nouvel essai est sans risque de doublon. */
  constructor(readonly code: MailErrorCode, detail: string, readonly transient = false) { super(detail); }
}
export interface SmtpConfig { host: string; port: number; security: 'tls' | 'starttls' | 'none'; username: string | null; password: string | null }
export interface Mail { from: { name: string; address: string }; to: { name: string; address: string }; replyTo: string | null; subject: string; text: string; messageId: string; unsubscribeUrl: string | null }

export const ALLOWED_PORTS = [25, 465, 587, 2525];

/** L'adresse vérifiée est celle qui est jointe : une organisation ne peut pas viser le réseau interne. */
export async function resolveHost(host: string): Promise<string> {
  if (config().smtpAllowPrivateHosts) return host;
  if (isIP(host)) { if (isPublicAddress(host)) return host; throw new MailError('smtp_host', 'adresse non publique'); }
  return new Promise((resolve, reject) => publicLookup(host, {}, (e, address) => {
    if (!e) return resolve(address);
    const transient = e.code === 'EAI_AGAIN';
    reject(new MailError(transient ? 'smtp_connect' : 'smtp_host', e.code ?? 'adresse non publique', transient));
  }));
}

export async function sendMail(cfg: SmtpConfig, mail: Mail): Promise<void> {
  const clean = (e: any) => {
    const text = String(e?.response || e?.message || e).replace(/\s+/g, ' ');
    return (cfg.password ? text.replaceAll(cfg.password, '***') : text).slice(0, 300);
  };
  const raw = await new MailComposer({
    from: mail.from, to: mail.to, replyTo: mail.replyTo ?? undefined, subject: mail.subject, text: mail.text, messageId: mail.messageId,
    disableFileAccess: true, disableUrlAccess: true,
    headers: mail.unsubscribeUrl ? { 'List-Unsubscribe': `<${mail.unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {},
  }).compile().build();
  const address = await resolveHost(cfg.host);
  const conn = new SMTPConnection({
    host: address, port: cfg.port, secure: cfg.security === 'tls', requireTLS: cfg.security === 'starttls', ignoreTLS: cfg.security === 'none',
    servername: isIP(cfg.host) ? undefined : cfg.host, name: mail.from.address.split('@')[1],
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  });
  let broken!: (e: unknown) => void;
  const failure = new Promise<never>((_, reject) => { broken = reject; });
  failure.catch(() => {});
  conn.on('error', broken);
  conn.on('end', () => broken(new Error('connexion fermée')));
  const step = <T>(run: (cb: (e?: any, r?: T) => void) => void) => Promise.race([failure, new Promise<T>((resolve, reject) => run((e, r) => (e ? reject(e) : resolve(r as T))))]);
  try {
    try { await step((cb) => conn.connect(cb)); } catch (e) { throw new MailError('smtp_connect', clean(e), true); }
    if (cfg.username) {
      try { await step((cb) => conn.login({ user: cfg.username!, pass: cfg.password ?? '' }, cb)); } catch (e: any) {
        if (e?.responseCode >= 400 && e.responseCode < 500) throw new MailError('smtp_connect', clean(e), true);
        throw e?.code === 'EAUTH' ? new MailError('smtp_auth', clean(e)) : new MailError('smtp_connect', clean(e), true);
      }
    }
    // À partir d'ici, seule une réponse explicite du serveur prouve que le message n'est pas parti.
    try { await step((cb) => conn.send({ from: mail.from.address, to: [mail.to.address] }, raw, cb)); } catch (e: any) {
      if (e?.responseCode >= 400) throw new MailError('smtp_refused', clean(e), e.responseCode < 500);
      throw new MailError('smtp_uncertain', clean(e));
    }
    conn.quit();
  } finally { conn.close(); }
}
