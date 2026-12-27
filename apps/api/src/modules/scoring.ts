export const CRITERIA = ['fit', 'need', 'financial', 'decision_maker', 'project', 'strategic'] as const;
export type Criterion = (typeof CRITERIA)[number];
export type Weights = Record<Criterion, number>;
export const DEFAULT_WEIGHTS: Weights = { fit: 25, need: 20, financial: 15, decision_maker: 15, project: 15, strategic: 10 };

export interface Assessment { criterion: Criterion; value: number; status: 'confirmed' | 'estimated' | 'unverified'; evidence: string | null; sourceUrl: string | null }
const TRUST = { confirmed: 1, estimated: 0.6, unverified: 0.3 };
const round = (n: number) => Math.round(n * 100) / 100;

export const gradeOf = (score: number) => (score >= 80 ? 'A' : score >= 60 ? 'B' : score >= 40 ? 'C' : 'D');

/**
 * Score explicable. Une donnée manquante rapporte 0 point et figure dans `missing` :
 * l'inconnu n'améliore jamais un score. `confidence` mesure la solidité des données,
 * indépendamment du score.
 */
export function computeScore(weights: Weights, assessments: Assessment[]) {
  const by = new Map(assessments.map((a) => [a.criterion, a]));
  const breakdown = CRITERIA.map((criterion) => {
    const a = by.get(criterion);
    return {
      criterion, weight: weights[criterion], value: a?.value ?? null,
      points: a ? round((weights[criterion] * a.value) / 100) : 0,
      status: a?.status ?? 'unknown', evidence: a?.evidence ?? null, sourceUrl: a?.sourceUrl ?? null,
    };
  });
  const score = round(CRITERIA.reduce((s, c) => s + weights[c] * (by.get(c)?.value ?? 0), 0) / 100);
  const confidence = round(CRITERIA.reduce((s, c) => s + weights[c] * (by.has(c) ? TRUST[by.get(c)!.status] : 0), 0));
  return { score, grade: gradeOf(score), confidence, breakdown, missing: CRITERIA.filter((c) => !by.has(c)) };
}
