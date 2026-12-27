import { expect, test } from 'vitest';
import { domainOf, normalizeName, normalizePhone } from '../dist/common/normalize.js';
import { computeScore, DEFAULT_WEIGHTS, gradeOf } from '../dist/modules/scoring.js';

const all = (value: number, status: any = 'confirmed') => Object.keys(DEFAULT_WEIGHTS).map((criterion) => ({ criterion, value, status, evidence: 'x', sourceUrl: null })) as any;

test('score : pondérations du cahier des charges et bornes de classement', () => {
  expect(Object.values(DEFAULT_WEIGHTS).reduce((a, b) => a + b)).toBe(100);
  expect(computeScore(DEFAULT_WEIGHTS, all(100))).toMatchObject({ score: 100, grade: 'A', confidence: 100, missing: [] });
  expect([80, 79.99, 60, 59.99, 40, 39.99].map(gradeOf)).toEqual(['A', 'B', 'B', 'C', 'C', 'D']);
});

test('score : une donnée manquante est signalée et ne rapporte rien', () => {
  const r = computeScore(DEFAULT_WEIGHTS, all(100).slice(0, 2));
  expect(r).toMatchObject({ score: 45, grade: 'C', confidence: 45, missing: ['financial', 'decision_maker', 'project', 'strategic'] });
  expect(r.breakdown[2]).toMatchObject({ value: null, status: 'unknown', points: 0 });
  expect(computeScore(DEFAULT_WEIGHTS, [])).toMatchObject({ score: 0, grade: 'D', confidence: 0 });
});

test('score : une estimation abaisse la confiance, pas le score', () => {
  expect(computeScore(DEFAULT_WEIGHTS, all(80, 'estimated'))).toMatchObject({ score: 80, confidence: 60 });
});

test('normalisation des noms, domaines et téléphones', () => {
  expect(normalizeName('Société Générale d’Électricité S.A.R.L.')).toBe('generale d electricite');
  expect(normalizeName('STE GENERALE D ELECTRICITE')).toBe('generale d electricite');
  expect(normalizeName('شركة النور')).toBe('النور');
  expect(normalizeName('SA')).toBe('sa');
  expect(domainOf('https://www.Exemple.tn/fr')).toBe('exemple.tn');
  expect(normalizePhone('00216 71-123.456')).toBe('+21671123456');
});
