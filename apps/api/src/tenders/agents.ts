import { z } from 'zod';
import { clip, RULES, untrusted } from '../ai/agents.js';
import type { Page } from '../ai/fetcher.js';
import { Corpus, fold } from '../ai/grounding.js';
import type { Llm } from '../ai/llm.js';
import type { Assessed } from '../modules/scoring.js';
import { groundDate } from './dates.js';
import type { DocPage } from './extract.js';

// Version à incrémenter à chaque modification : elle est tracée dans ai_runs.
const V = { watch: 'tender-watch-1', notice: 'tender-notice-1', requirements: 'tender-requirements-1', fit: 'tender-fit-1' };
export const TENDER_CRITERIA = ['functional', 'technical', 'references', 'geographic', 'financial', 'capacity', 'administrative'] as const;
export type TenderCriterion = (typeof TENDER_CRITERIA)[number];
export const TENDER_WEIGHTS: Record<TenderCriterion, number> = { functional: 30, technical: 20, references: 15, geographic: 10, financial: 10, capacity: 10, administrative: 5 };
export const KINDS = ['lot', 'administrative', 'technical', 'reference', 'qualification', 'guarantee', 'obligation', 'document'] as const;

export interface Watch { keywords: string[]; countries: string[]; businessProfile: string | null }
const nullable = z.string().nullable();
const dated = z.strictObject({ date: z.string(), time: nullable, quote: z.string() }).nullable();
const DATE_RULES = `date au format AAAA-MM-JJ, time au format HH:MM ou null, quote : passage court recopié mot pour mot où figurent la date et l'heure`;
const watched = (w: Watch) => JSON.stringify({ motsCles: w.keywords, pays: w.countries, offreDeNotreEntreprise: w.businessProfile });

/** Parmi les liens nouveaux d'un portail, ceux qui semblent mener à un avis utile. */
export async function pickNotices(llm: Llm, w: Watch, page: Page, links: { url: string; label: string }[]): Promise<number[]> {
  const r = await llm.call({
    agent: 'tender_watch', promptVersion: V.watch, tier: 'fast', schema: z.strictObject({ notices: z.array(z.number()) }),
    system: `Tu surveilles un portail d'appels d'offres. Parmi les liens numérotés, choisis ceux qui mènent à un avis précis (appel d'offres, consultation, appel à manifestation d'intérêt) pouvant correspondre à la surveillance demandée.
${RULES}
- Exclus menus, actualités, résultats et attributions, pages de liste. Dans le doute sur la pertinence d'un avis, garde-le.
- notices : numéros des liens retenus, sinon une liste vide.`,
    user: `Surveillance : ${watched(w)}\n\n${untrusted(`Portail : ${page.url}\n\nLiens :\n${links.map((l, i) => `${i}. ${l.label} -> ${l.url}`).join('\n')}`)}`,
  });
  return [...new Set(r.notices)].filter((i) => Number.isInteger(i) && i >= 0 && i < links.length);
}

const NOTICE_CHARS = 20_000;
export async function readNotice(llm: Llm, w: Watch, source: { url: string; title: string; text: string }, countries: string[]) {
  const text = source.text.slice(0, NOTICE_CHARS);
  const r = await llm.call({
    agent: 'tender_notice', promptVersion: V.notice, tier: 'fast',
    schema: z.strictObject({ isOpenTender: z.boolean(), matchesWatch: z.boolean(), title: z.string(), buyer: nullable, reference: nullable, countryCode: nullable, description: nullable, published: dated, deadline: dated }),
    system: `Tu relèves la fiche d'un avis d'appel d'offres.
${RULES}
- isOpenTender : true seulement si la page présente un avis précis de mise en concurrence, pas une liste ni un résultat. matchesWatch : true si son objet peut correspondre à la surveillance.
- title : objet de l'avis tel qu'il est écrit. buyer : organisme acheteur. reference : numéro de l'avis. countryCode : un code parmi ${countries.join(', ')}, seulement si la page permet de l'établir.
- description : une ou deux phrases factuelles en français.
- published : date de publication ; deadline : date limite de réception des offres, pas celle d'ouverture des plis ni de retrait du dossier. Pour chacune : ${DATE_RULES}. null si absente.`,
    user: `Surveillance : ${watched(w)}\n\n${untrusted(`URL : ${source.url}\nTitre : ${source.title}\n\n${text}`)}`,
  });
  if (!r.isOpenTender || !r.matchesWatch) return null;
  const corpus = new Corpus(`${source.title}\n${text}`);
  const title = corpus.has(r.title, 5) ? clip(r.title, 500) : clip(source.title, 500);
  if (!title) return null;
  const published = groundDate(r.published, corpus), deadline = groundDate(r.deadline, corpus);
  return {
    title, buyer: corpus.has(r.buyer) ? clip(r.buyer, 255) : null, reference: corpus.has(r.reference) ? clip(r.reference, 120) : null,
    countryCode: r.countryCode && countries.includes(r.countryCode) ? r.countryCode : null, description: clip(r.description, 2000),
    publishedOn: published?.on ?? null, deadline,
  };
}

export interface SourcePage extends DocPage { documentId: string; name: string }
export interface Requirement { kind: (typeof KINDS)[number]; label: string; quote: string; documentId: string; page: number | null; ocr: boolean; mandatory: boolean; hint: string | null }
const CHUNK = 24_000;
export const MAX_CHUNKS = 14, MAX_REQUIREMENTS = 250;

export function chunkPages(pages: SourcePage[]): SourcePage[][] {
  const out: SourcePage[][] = [];
  let size = Infinity;
  for (const p of pages) for (let i = 0; i < p.text.length; i += CHUNK - 500) {
    const part = { ...p, text: p.text.slice(i, i + CHUNK) };
    if (size + part.text.length > CHUNK) { out.push([]); size = 0; }
    out.at(-1)!.push(part); size += part.text.length;
    if (i + CHUNK >= p.text.length) break;
  }
  return out;
}

export async function extractRequirements(llm: Llm, chunk: SourcePage[]) {
  const r = await llm.call({
    agent: 'tender_requirements', promptVersion: V.requirements, tier: 'fast',
    schema: z.strictObject({ requirements: z.array(z.strictObject({ kind: z.enum(KINDS), label: z.string(), quote: z.string(), mandatory: z.boolean() })), deadline: dated }),
    system: `Tu relèves dans un dossier d'appel d'offres tout ce qu'un soumissionnaire doit savoir ou fournir.
${RULES}
- kind : lot (objet d'un lot), administrative (condition de participation), technical (exigence technique ou fonctionnelle), reference (marchés similaires demandés), qualification (agrément, certification, profil), guarantee (caution, garantie), obligation (délai, pénalité, maintenance, formation), document (pièce à joindre à l'offre).
- label : formulation courte en français, 200 caractères au maximum. quote : passage recopié mot pour mot, 300 caractères au maximum, pris sur une seule page.
- mandatory : true seulement si le texte l'impose (doit, obligatoire, sous peine de rejet).
- Une entrée par exigence, sans doublon. 40 au maximum, les plus importantes d'abord.
- deadline : date limite de réception des offres. ${DATE_RULES}. null si elle n'est pas dans cet extrait.`,
    user: untrusted(chunk.map((p) => `[${p.name}${p.n ? `, page ${p.n}` : ''}]\n${p.text}`).join('\n\n')),
  });
  const pages = chunk.map((p) => ({ p, corpus: new Corpus(p.text) }));
  const requirements: Requirement[] = [];
  let rejected = 0;
  for (const q of r.requirements) {
    const at = pages.find((x) => x.corpus.has(q.quote, 8)), label = clip(q.label, 500);
    if (!at || !label) { rejected++; continue; }
    requirements.push({ kind: q.kind, label, quote: q.quote.replace(/\s+/g, ' ').trim().slice(0, 1000), documentId: at.p.documentId, page: at.p.n, ocr: at.p.ocr, mandatory: q.mandatory, hint: null });
  }
  let deadline: ReturnType<typeof groundDate> = null;
  for (const x of pages) deadline ??= groundDate(r.deadline, x.corpus);
  return { requirements, deadline, rejected };
}
export const requirementKey = (r: { quote: string | null; label: string }) => fold(r.quote ?? r.label);

/**
 * Compatibilité avec notre offre. Une note doit citer à la fois une exigence et un passage de notre profil :
 * une capacité que le profil ne décrit pas reste « donnée manquante ».
 */
export async function assessFit(llm: Llm, t: { title: string; buyer: string | null; countryCode: string | null }, requirements: Requirement[], profile: string | null) {
  const r = await llm.call({
    agent: 'tender_fit', promptVersion: V.fit, tier: 'strong',
    schema: z.strictObject({
      summary: z.string(),
      assessments: z.array(z.strictObject({ criterion: z.enum(TENDER_CRITERIA), value: z.number(), requirement: z.number(), profileQuote: z.string(), reason: z.string() })),
      matches: z.array(z.strictObject({ requirement: z.number(), profileQuote: z.string() })),
    }),
    system: `Tu prépares la fiche de synthèse d'un appel d'offres pour une équipe qui décidera elle-même de répondre ou non.
${RULES}
- summary : 120 mots au maximum, en français : objet, lots, conditions déterminantes, points à vérifier. N'annonce jamais que l'entreprise est éligible et ne recommande pas de soumissionner.
- assessments : pour chaque critère, note de 0 à 100 la compatibilité entre les exigences et notre offre. Critères : functional (correspondance fonctionnelle), technical (compatibilité technique), references (références et expérience), geographic (zone), financial (conditions financières), capacity (délais et capacité), administrative (éligibilité administrative).
- requirement : numéro de l'exigence sur laquelle porte la note. profileQuote : passage de notre offre recopié mot pour mot. reason : une phrase en français.
- Si notre offre ne dit rien sur un critère, omets-le : ne suppose aucune capacité, certification ni référence.
- matches : exigences pour lesquelles notre offre contient un passage pertinent, avec ce passage exact.`,
    user: `Notre offre : ${JSON.stringify(profile ?? '')}\n\n${untrusted(`Avis : ${JSON.stringify(t)}\n\nExigences :\n${requirements.map((q, i) => `${i}. [${q.kind}${q.mandatory ? ', obligatoire' : ''}] ${q.label} — « ${q.quote.slice(0, 300)} »`).join('\n')}`)}`,
  });
  const ours = new Corpus(profile ?? ''), assessments = new Map<TenderCriterion, Assessed<TenderCriterion>>(), hints = new Map<number, string>();
  for (const a of r.assessments) {
    const q = requirements[a.requirement];
    if (!q || assessments.has(a.criterion) || !(a.value >= 0 && a.value <= 100) || !ours.has(a.profileQuote, 4)) continue;
    assessments.set(a.criterion, { criterion: a.criterion, value: Math.round(a.value), status: 'estimated', evidence: `${clip(a.reason, 400) ?? ''} — « ${clip(a.profileQuote, 300)} » / « ${q.quote.slice(0, 300)} »`, sourceUrl: null });
  }
  for (const m of r.matches) if (requirements[m.requirement] && ours.has(m.profileQuote, 4)) hints.set(m.requirement, clip(m.profileQuote, 500)!);
  return { summary: r.summary.trim().slice(0, 4000), assessments: [...assessments.values()], hints };
}
