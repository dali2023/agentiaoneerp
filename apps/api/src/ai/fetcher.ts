import { type LookupAddress, lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { SAXParser } from 'parse5-sax-parser';
import { Agent, type Dispatcher, ProxyAgent, request } from 'undici';
import { config } from '../common/config.js';
import { PageError } from './errors.js';

// Module CommonJS dont les types n'ont pas d'export par défaut exploitable en ESM.
const robotsParser: (url: string, txt: string) => { isAllowed(url: string, ua: string): boolean | undefined; getCrawlDelay(ua: string): number | undefined } = createRequire(import.meta.url)('robots-parser');

export interface Page { url: string; title: string; text: string; links: { url: string; label: string }[]; documents: { url: string; label: string }[]; tel?: string[] }

const MAX_BYTES = 2_000_000;
const TIMEOUT_MS = 20_000;
const ROBOTS_NAME = 'OneAISalesIntelligence';

// Plages non publiques : jamais jointes, pour qu'une page ne puisse pas viser le réseau interne.
const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) blocked.addSubnet(net, bits, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked.check(ip, 'ipv4');
  return v === 6 && globalV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
}

/** Contrôle fait à la résolution utilisée par la connexion : pas de contournement par DNS rebinding. */
export const publicLookup = (host: string, options: any, cb: (e: any, a?: any, f?: number) => void) =>
  dnsLookup(host, { ...options, all: true as const }, (e: Error | null, addresses: LookupAddress[]) => {
    if (e) return cb(e);
    if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) return cb(new PageError('private_address'));
    return options.all ? cb(null, addresses) : cb(null, addresses[0]!.address, addresses[0]!.family);
  });

const defaultDispatcher = (): Dispatcher => (config().outboundProxyUrl
  ? new ProxyAgent(config().outboundProxyUrl!) // le proxy résout les noms : il doit refuser les adresses internes
  : new Agent({ connect: { lookup: publicLookup as any, timeout: 10_000 } }));

export const siteOf = (url: string) => new URL(url).hostname.toLowerCase().replace(/^www\./, '');

export function checkUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new PageError('invalid_url'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.port || u.username || u.password) throw new PageError('invalid_url');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) ? !isPublicAddress(host) : !host.includes('.') || /\.(local|internal|localhost|lan|home|arpa)\.?$/i.test(host)) throw new PageError('private_address');
  u.hash = '';
  return u;
}

/** Lecture d'une page publique : robots.txt, cadence, taille, type et périmètre vérifiés à chaque redirection. */
export class PageFetcher {
  private readonly robots = new Map<string, Promise<ReturnType<typeof robotsParser>>>();
  private readonly nextSlot = new Map<string, number>();
  constructor(private readonly dispatcher: Dispatcher = defaultDispatcher(), private readonly delayMs = 1000) {}

  async get(raw: string, allowed: (site: string) => boolean): Promise<Page> {
    const { url, res } = await this.load(raw, allowed);
    if (!/^(text\/html|application\/xhtml\+xml)/i.test(res.type)) throw new PageError('not_html');
    const page = htmlToPage(decode(res.body, res.type), url.href);
    if (page.text.length < 40) throw new PageError('empty'); // souvent un site rendu en JavaScript
    return page;
  }

  /** Document public (PDF, Word), avec les mêmes contrôles qu'une page. Son type est vérifié par l'appelant. */
  async file(raw: string, allowed: (site: string) => boolean, maxBytes: number): Promise<Buffer> {
    const { res } = await this.load(raw, allowed, { maxBytes, timeoutMs: 60_000 });
    if (/^text\/html/i.test(res.type)) throw new PageError('not_document');
    return res.body;
  }

  private async load(raw: string, allowed: (site: string) => boolean, limits?: { maxBytes: number; timeoutMs: number }) {
    let url = checkUrl(raw);
    for (let hop = 0; hop < 5; hop++) {
      if (!allowed(siteOf(url.href))) throw new PageError('outside_source');
      const robots = await this.robotsFor(url.origin);
      if (robots.isAllowed(url.href, ROBOTS_NAME) === false) throw new PageError('robots');
      await this.wait(url.host, robots.getCrawlDelay(ROBOTS_NAME));
      const res = await this.raw(url, limits);
      if (res.location) { url = checkUrl(new URL(res.location, url).href); continue; }
      if (res.status !== 200) throw new PageError('http_error', `HTTP ${res.status}`);
      return { url, res };
    }
    throw new PageError('too_many_redirects');
  }

  close() { return this.dispatcher.close(); }

  private async raw(url: URL, { maxBytes, timeoutMs } = { maxBytes: MAX_BYTES, timeoutMs: TIMEOUT_MS }) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const res = await request(url, { dispatcher: this.dispatcher, signal, headers: { 'user-agent': config().userAgent, accept: 'text/html,application/xhtml+xml,application/pdf,*/*;q=0.5', 'accept-encoding': 'identity' } });
      const location = [301, 302, 303, 307, 308].includes(res.statusCode) ? String(res.headers.location ?? '') : '';
      if (location || res.statusCode !== 200) {
        res.body.on('error', () => {}).destroy();
        return { status: res.statusCode, location, type: '', body: Buffer.alloc(0) };
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of res.body) {
        size += c.length;
        if (size > maxBytes) throw new PageError('too_large');
        chunks.push(c);
      }
      return { status: 200, location: '', type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks) };
    } catch (e: any) {
      const cause = [e, e?.cause].find((x) => x instanceof PageError);
      throw cause ?? new PageError('network', e?.code ?? e?.name);
    }
  }

  /** RFC 9309 : absence (4xx) = autorisé ; serveur en erreur ou injoignable = on s'abstient. */
  private robotsFor(origin: string) {
    let p = this.robots.get(origin);
    if (!p) {
      p = (async () => {
        let url = new URL('/robots.txt', origin);
        for (let hop = 0; hop < 5; hop++) {
          const r = await this.raw(url);
          if (r.location) { url = checkUrl(new URL(r.location, url).href); continue; }
          if (r.status >= 500) throw new PageError('robots', 'robots.txt indisponible');
          return robotsParser(`${origin}/robots.txt`, r.status === 200 ? r.body.toString('utf8') : '');
        }
        throw new PageError('robots');
      })();
      this.robots.set(origin, p);
    }
    return p;
  }

  private async wait(host: string, crawlDelay = 0) {
    const gap = Math.max(this.delayMs, Math.min(crawlDelay, 10) * 1000);
    const at = Math.max(Date.now(), this.nextSlot.get(host) ?? 0);
    this.nextSlot.set(host, at + gap);
    if (at > Date.now()) await sleep(at - Date.now());
  }
}

function decode(body: Buffer, type: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString('latin1'))?.[1] ?? 'utf-8';
  try { return new TextDecoder(charset).decode(body); } catch { return new TextDecoder().decode(body); }
}

export function decodeName(u: URL): string { const n = u.pathname.split('/').pop()!; try { return decodeURIComponent(n); } catch { return n; } }

const SKIP = new Set(['script', 'style', 'noscript', 'svg', 'template', 'iframe']);
const INLINE = new Set(['a', 'b', 'i', 'em', 'strong', 'span', 'small', 'u', 'font', 'abbr', 'sup', 'sub', 'mark', 'bdi', 'bdo', 'wbr']);

/** Texte lisible, sans arbre DOM : coût linéaire même sur une page hostile. */
export function htmlToPage(html: string, base: string): Page {
  const parser = new SAXParser();
  const site = siteOf(base);
  const links = new Map<string, string>(), documents = new Map<string, string>();
  const tel: string[] = [];
  let text = '', title = '', skip = 0, inTitle = false;
  let anchor: { href: string; label: string } | null = null;

  const closeAnchor = () => {
    if (!anchor) return;
    const { href, label } = anchor;
    anchor = null;
    if (/^(mailto|tel):/i.test(href)) {
      let value = href.replace(/^\w+:/, '').split('?')[0]!;
      try { value = decodeURIComponent(value); } catch { /* valeur brute */ }
      if (/^tel:/i.test(href)) tel.push(value);
      if (!label.includes(value)) text += ` (${value}) `;
      return;
    }
    let u: URL;
    try { u = new URL(href, base); } catch { return; }
    if (!/^https?:$/.test(u.protocol)) return;
    u.hash = '';
    if (siteOf(u.href) === site && /\.(pdf|docx)$/i.test(u.pathname)) documents.set(u.href, (label.replace(/\s+/g, ' ').trim() || decodeName(u)).slice(0, 200));
    else if (siteOf(u.href) !== site) text += ` (${u.href}) `;
    else if (label.trim() && !/\.(pdf|docx?|xlsx?|zip|jpe?g|png|gif|mp4)$/i.test(u.pathname) && !links.has(u.href)) links.set(u.href, label.replace(/\s+/g, ' ').trim().slice(0, 120));
  };
  parser.on('startTag', (t) => {
    if (SKIP.has(t.tagName)) { if (!t.selfClosing) skip++; return; }
    if (t.tagName === 'title') inTitle = true;
    if (t.tagName === 'a') { closeAnchor(); const href = t.attrs.find((a) => a.name === 'href')?.value; if (href) anchor = { href: href.trim(), label: '' }; }
    if (!INLINE.has(t.tagName)) text += t.tagName === 'td' || t.tagName === 'th' ? ' | ' : '\n';
  });
  parser.on('endTag', (t) => {
    if (SKIP.has(t.tagName)) { skip = Math.max(0, skip - 1); return; }
    if (t.tagName === 'title') inTitle = false;
    if (t.tagName === 'a') closeAnchor();
    if (!INLINE.has(t.tagName)) text += '\n';
  });
  parser.on('text', (t) => {
    if (skip) return;
    if (inTitle) { title += t.text; return; }
    text += t.text;
    if (anchor) anchor.label += t.text;
  });
  parser.end(html);
  return {
    url: base, title: title.replace(/\s+/g, ' ').trim().slice(0, 300),
    text: text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\s]*/g, '\n').trim(), links: [...links].map(([url, label]) => ({ url, label })), documents: [...documents].map(([url, label]) => ({ url, label })), tel,
  };
}
