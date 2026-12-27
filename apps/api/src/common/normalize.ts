const LEGAL = new Set(['sa', 'sarl', 'suarl', 'sas', 'sasu', 'spa', 'ltd', 'limited', 'llc', 'inc', 'plc', 'gmbh', 'eurl', 'snc', 'sprl', 'societe', 'ste', 'company', 'co', 'شركة']);

/** Clé de comparaison : sans accents, ponctuation ni forme juridique. Les lettres arabes sont conservées. */
export function normalizeName(name: string): string {
  const words = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/\b(?:\p{L}\.){2,}/gu, (m) => m.replaceAll('.', ''))
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  const kept = words.filter((w) => !LEGAL.has(w));
  return (kept.length ? kept : words).join(' ').slice(0, 255);
}

export function domainOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}

export const normalizePhone = (p: string) => p.replace(/^\s*00/, '+').replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');
