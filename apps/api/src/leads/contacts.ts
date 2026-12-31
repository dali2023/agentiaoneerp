import { Corpus } from '../ai/grounding.js';
import { type Page, siteOf } from '../ai/fetcher.js';
import { normalizeName, normalizePhone } from '../common/normalize.js';
import { FREE_MAIL } from './leads.js';

/** Coordonnées lues telles quelles sur le site d'une entreprise, sans IA. Rien n'est déduit ni complété. */
export interface SiteContacts { name: string; emails: string[]; phones: string[]; directory: boolean }

const GENERIC = /^(contact|info|infos|commercial|sales|vente|ventes|direction|accueil|hello|bonjour|office|admin|administration)\b/i;
const TEMPLATE = /@(example|exemple|domain|domaine|email|votredomaine|sentry|wixpress|yoursite|monsite)\.|\.(png|jpe?g|gif|webp|svg|css|js)$|^(noreply|no-reply|nepasrepondre)@/i;
const LABELLED = /(t[ée]l(?:[ée]phone)?s?|phone|mobile|gsm|portable|fixe|whats ?app|appelez|هاتف|الهاتف|جوال|fax|فاكس)([^\d+\n]{0,20})([+\d][\d ().\-]{5,20}\d)/giu;
const INTERNATIONAL = /(?:^|[^\d+])((?:\+|00)[1-9][\d ().\-]{6,20}\d)/g;
/** « alpha » pour www.alpha.com.tn : une entreprise écrit souvent depuis une autre extension que son site. */
const label = (host: string) => { const p = host.toLowerCase().replace(/^www\./, '').split('.'); return p[Math.max(0, p.length - (p.length > 2 && p.at(-2)!.length <= 3 ? 3 : 2))]!; };
const compact = (s: string) => normalizeName(s).replace(/ /g, '');
const tail = (p: string) => p.replace(/\D/g, '').slice(-8);

function phonesOf(pages: Page[]): string[] {
  const found = new Map<string, string>();
  const add = (raw: string) => {
    const p = normalizePhone(raw.replace(/\(0\)/, '')), n = p.replace('+', '').length;
    if (n < 8 || n > 15 || /^(\d)\1+$/.test(tail(p))) return;
    const known = found.get(tail(p));
    if (!known || (p.startsWith('+') && !known.startsWith('+'))) found.set(tail(p), p); // même numéro : la forme internationale est gardée
  };
  for (const page of pages) {
    const faxes = new Set<string>();
    for (const m of page.text.matchAll(LABELLED)) if (/^(fax|فاكس)/i.test(m[1]!)) faxes.add(tail(m[3]!));
    page.tel?.forEach((t) => { if (!faxes.has(tail(t))) add(t); });
    for (const m of page.text.matchAll(LABELLED)) if (!/fax|فاكس/i.test(m[1]! + m[2]!) && !faxes.has(tail(m[3]!))) add(m[3]!);
    for (const m of page.text.matchAll(INTERNATIONAL)) if (!faxes.has(tail(m[1]!))) add(m[1]!);
  }
  return [...found.values()];
}

export function readContacts(pages: Page[], knownName: string | null = null): SiteContacts {
  const home = pages[0]!, site = siteOf(home.url), brand = label(site);
  const all = new Set(pages.flatMap((p) => p.text.toLowerCase().match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []).map((e) => e.replace(/^[.+-]+/, '')).filter((e) => e.length <= 254 && !TEMPLATE.test(e)));
  const host = (e: string) => e.split('@')[1]!;
  const own = [...all].filter((e) => host(e) === site || label(host(e)) === brand), free = [...all].filter((e) => !own.includes(e) && FREE_MAIL.test(e));
  // Une adresse d'un autre domaine est souvent celle de l'agence qui a fait le site : elle est ignorée.
  const others = new Set([...all].filter((e) => !own.includes(e) && !free.includes(e)).map(host));
  const phones = phonesOf(pages);
  return {
    name: nameOf(home, pages, brand, knownName),
    emails: [...own.sort((a, b) => Number(GENERIC.test(b)) - Number(GENERIC.test(a))), ...free].slice(0, 5), phones: phones.slice(0, 5),
    directory: others.size + free.length >= 5 || phones.length >= 10,
  };
}

const PAGE_WORDS = /^(accueil|home|homepage|page d'accueil|welcome|bienvenue|index|contact|contactez-nous|contact us|site officiel|official site|الرئيسية|اتصل بنا)$/i;
/** Un nom n'est repris que s'il est écrit sur le site ; à défaut, le nom de domaine. */
function nameOf(home: Page, pages: Page[], brand: string, known: string | null): string {
  if (known && new Corpus(pages.map((p) => `${p.title}\n${p.text}`).join('\n')).has(known)) return known.slice(0, 200);
  const parts = home.title.split(/\s[|–—•·:»-]\s|\s*[|»]\s*|\s:\s?/).map((p) => p.trim().replace(/^(bienvenue (chez|sur|à)|welcome to)\s+/i, '')).filter((p) => p.length >= 2 && p.length <= 80 && !PAGE_WORDS.test(p));
  return parts.find((p) => compact(p) === brand.replace(/-/g, '')) ?? parts.find((p) => compact(p).length >= 3 && (brand.replace(/-/g, '').includes(compact(p)) || compact(p).includes(brand.replace(/-/g, '')))) ?? parts[0] ?? siteOf(home.url);
}
