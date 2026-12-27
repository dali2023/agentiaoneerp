/** Vérifications sans IA : ce qui n'est pas littéralement dans la page n'est pas conservé. */
import { normalizePhone } from '../common/normalize.js';

const DIGITS: Record<string, string> = Object.fromEntries([...'٠١٢٣٤٥٦٧٨٩'].map((c, i) => [c, String(i)]));
export const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[٠-٩]/g, (c) => DIGITS[c]!).replace(/[’‘`´]/g, "'").toLowerCase().replace(/\s+/g, ' ').trim();

export class Corpus {
  private readonly folded: string;
  private readonly phones: string[];
  private readonly emails: Set<string>;
  constructor(readonly text: string) {
    this.folded = fold(text);
    this.phones = (this.folded.match(/[+\d][\d ().\-/]{5,}\d/g) ?? []).map(normalizePhone);
    this.emails = new Set(text.toLowerCase().match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []);
  }
  has(value: string | null | undefined, min = 2): value is string {
    const v = fold(value ?? '');
    if (v.length < min) return false;
    for (let i = this.folded.indexOf(v); i >= 0; i = this.folded.indexOf(v, i + 1)) {
      const before = this.folded[i - 1] ?? ' ', after = this.folded[i + v.length] ?? ' ';
      if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true; // mots entiers
    }
    return false;
  }
  email(v: string | null) { const e = v?.trim().toLowerCase(); return e && this.emails.has(e) ? e : null; }
  phone(v: string | null) {
    const p = normalizePhone(fold(v ?? ''));
    return /^\+?\d{6,15}$/.test(p) && this.phones.some((x) => x === p || (x.length >= 8 && p.length >= 8 && x.replace('+', '') === p.replace('+', ''))) ? p : null;
  }
  website(v: string | null): string | null {
    if (!v) return null;
    try {
      const u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      return host.includes('.') && !u.username && new RegExp(`(^|[^\\w.@-]|www\\.)${host.replace(/[.\\]/g, '\\$&')}(?![\\w-])`).test(this.text.toLowerCase()) ? u.href.slice(0, 2000) : null;
    } catch { return null; }
  }
  /** Passage autour de la première citation. */
  excerpt(value: string, radius = 180): string {
    const compact = this.text.replace(/\s+/g, ' ');
    const i = compact.toLowerCase().indexOf(value.toLowerCase());
    return i < 0 ? value : `${i > radius ? '…' : ''}${compact.slice(Math.max(0, i - radius), i + value.length + radius).trim()}${i + value.length + radius < compact.length ? '…' : ''}`;
  }
}
