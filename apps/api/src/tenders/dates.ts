import { Corpus, fold } from '../ai/grounding.js';

// Noms de mois sous leur forme repliée : français, anglais, arabe tunisien et maghrébin, égyptien, levantin.
const MONTHS: string[][] = [
  ['janvier', 'janv', 'january', 'jan', 'جانفي', 'يناير', 'كانون الثاني'], ['fevrier', 'fevr', 'fev', 'february', 'feb', 'فيفري', 'فبراير', 'شباط'],
  ['mars', 'march', 'mar', 'مارس', 'اذار'], ['avril', 'avr', 'april', 'apr', 'افريل', 'ابريل', 'نيسان'], ['mai', 'may', 'ماي', 'مايو', 'ايار'],
  ['juin', 'june', 'jun', 'جوان', 'يونيو', 'حزيران'], ['juillet', 'juil', 'july', 'jul', 'جويلية', 'يوليوز', 'يوليو', 'تموز'], ['aout', 'august', 'aug', 'اوت', 'غشت', 'اغسطس', 'اب'],
  ['septembre', 'sept', 'september', 'sep', 'سبتمبر', 'شتنبر', 'ايلول'], ['octobre', 'oct', 'october', 'اكتوبر', 'تشرين الاول'],
  ['novembre', 'nov', 'november', 'نوفمبر', 'نونبر', 'تشرين الثاني'], ['decembre', 'dec', 'december', 'ديسمبر', 'دجنبر', 'كانون الاول'],
];
const BY_NAME = new Map(MONTHS.flatMap((names, i) => names.map((n): [string, number] => [fold(n), i + 1])));
const NAME = [...BY_NAME.keys()].sort((a, b) => b.length - a.length).join('|');

function iso(y: number, m: number, d: number) {
  const s = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = new Date(`${s}T00:00:00Z`);
  return y >= 2000 && y < 2100 && !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === s ? s : null;
}

/** Dates lisibles dans un passage. Le format chiffré est lu jour/mois, usage de la région ; le reste n'est pas deviné. */
export function datesIn(text: string): string[] {
  const s = fold(text), out: (string | null)[] = [];
  for (const m of s.matchAll(/(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g)) out.push(iso(+m[1]!, +m[2]!, +m[3]!));
  for (const m of s.matchAll(/(?<![\d/.-])(\d{1,2})\s?[/.-]\s?(\d{1,2})\s?[/.-]\s?(\d{4})(?!\d)/g)) out.push(iso(+m[3]!, +m[2]!, +m[1]!));
  for (const m of s.matchAll(new RegExp(`(?<!\\d)(\\d{1,2})(?:er|st|nd|rd|th)?\\.?\\s+(?:of\\s+)?(${NAME})\\.?,?\\s+(\\d{4})(?!\\d)`, 'gu'))) out.push(iso(+m[3]!, BY_NAME.get(m[2]!)!, +m[1]!));
  for (const m of s.matchAll(new RegExp(`(?<!\\p{L})(${NAME})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})(?!\\d)`, 'gu'))) out.push(iso(+m[3]!, BY_NAME.get(m[1]!)!, +m[2]!));
  return [...new Set(out.filter((x): x is string => !!x))];
}
export function timesIn(text: string): string[] {
  const out: string[] = [];
  for (const m of fold(text).matchAll(/(?<![\d/.:-])(\d{1,2})\s?(?:h|:|heures?)\s?(\d{2})?(?!\d)\s?(am|pm|a\.m|p\.m)?/g)) {
    let h = +m[1]!;
    if (m[3]?.startsWith('p') && h < 12) h += 12; else if (m[3]?.startsWith('a') && h === 12) h = 0;
    if (h < 24 && +(m[2] ?? 0) < 60) out.push(`${String(h).padStart(2, '0')}:${m[2] ?? '00'}`);
  }
  return out;
}

/** Une date n'est retenue que si son passage figure dans le texte et se relit, sans IA, comme cette date. */
export function groundDate(v: { date: string; time?: string | null; quote: string } | null, corpus: Corpus): { on: string; time: string | null; quote: string } | null {
  if (!v || !corpus.has(v.quote, 6) || !datesIn(v.quote).includes(v.date)) return null;
  return { on: v.date, time: v.time && timesIn(v.quote).includes(v.time) ? v.time : null, quote: v.quote.replace(/\s+/g, ' ').trim().slice(0, 500) };
}
