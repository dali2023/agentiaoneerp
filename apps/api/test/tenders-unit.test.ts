import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { Corpus } from '../dist/ai/grounding.js';
import { chunkPages } from '../dist/tenders/agents.js';
import { datesIn, groundDate, timesIn } from '../dist/tenders/dates.js';
import { extractDocument, sniff } from '../dist/tenders/extract.js';

const file = (n: string) => readFileSync(new URL(`fixtures/${n}`, import.meta.url));

test('dates en français, arabe et anglais ; rien n’est deviné', () => {
  for (const s of ['le 15 février 2027', '15/02/2027', '15-02-2027', '15.02.2027', '2027-02-15', 'February 15, 2027', '15th February 2027', 'يوم 15 فيفري 2027', '١٥ فبراير ٢٠٢٧', '15 fév. 2027']) expect(datesIn(s), s).toEqual(['2027-02-15']);
  expect(datesIn('le 1er août 2027')).toEqual(['2027-08-01']);
  expect(datesIn('1 أوت 2027')).toEqual(['2027-08-01']);
  expect(datesIn('03/04/2027')).toEqual(['2027-04-03']); // jour/mois
  for (const s of ['31/02/2027', '02/15/2027', 'février 2027', 'n° 12/2027', '15/02/27', '1.15.02.2027']) expect(datesIn(s), s).toEqual([]);
  expect(timesIn('à 10h00 ou 9 h 30, 2:15 pm, 25h00')).toEqual(['10:00', '09:30', '14:15']);
});

test('une date proposée par le modèle doit être prouvée par son passage', () => {
  const c = new Corpus('Date limite : 15 février 2027 à 10h00. Ouverture le 16 février 2027.');
  const quote = 'Date limite : 15 février 2027 à 10h00';
  expect(groundDate({ date: '2027-02-15', time: '10:00', quote }, c)).toEqual({ on: '2027-02-15', time: '10:00', quote });
  expect(groundDate({ date: '2027-02-15', time: '12:00', quote }, c)).toMatchObject({ time: null });
  expect(groundDate({ date: '2027-02-16', time: null, quote }, c)).toBeNull();
  expect(groundDate({ date: '2027-03-01', time: null, quote: 'Date limite : 1er mars 2027' }, c)).toBeNull();
});

test('PDF, Word et PDF scanné : texte, pages et OCR', async () => {
  const [pdf, scan, docx] = await Promise.all(['avis.pdf', 'scan.pdf', 'avis.docx'].map((n) => extractDocument(file(n))));
  expect(pdf).toMatchObject({ pageCount: 2, ocrPages: 0, truncated: false });
  expect(pdf!.pages[1]).toMatchObject({ n: 2, ocr: false }); expect(pdf!.pages[1]!.text).toContain('trois références similaires');
  expect(scan).toMatchObject({ pageCount: 1, ocrPages: 1 }); expect(datesIn(scan!.pages[0]!.text)).toEqual(['2027-02-15']);
  expect(docx!.pages[0]).toMatchObject({ n: null, ocr: false }); expect(docx!.pages[0]!.text).toContain('Caution provisoire de 5 000 dinars');
}, 40_000);

test('fichiers refusés, abîmés ou trop longs à lire : une erreur, pas une panne', async () => {
  expect(sniff(Buffer.from('MZ executable'))).toBeNull();
  await expect(extractDocument(Buffer.from('<html>'))).rejects.toMatchObject({ code: 'doc_type' });
  await expect(extractDocument(Buffer.from('%PDF-1.7 abîmé'))).rejects.toMatchObject({ code: 'doc_unreadable' });
  await expect(extractDocument(Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.from('word/document.xml')]))).rejects.toMatchObject({ code: 'doc_unreadable' });
  await expect(extractDocument(file('scan.pdf'), 50)).rejects.toMatchObject({ code: 'doc_timeout' });
}, 20_000);

test('découpage : tout le texte est couvert, une longue page est partagée avec recouvrement', () => {
  const page = (n: number, text: string) => ({ n, text, ocr: false, documentId: 'd', name: 'x' });
  const chunks = chunkPages([page(1, 'a'.repeat(10_000)), page(2, 'b'.repeat(10_000)), page(3, 'c'.repeat(50_000))]);
  expect(chunks[0]!.map((p) => p.n)).toEqual([1, 2]);
  expect(chunks.flat().filter((p) => p.n === 3).reduce((s, p) => s + p.text.length, 0)).toBe(51_000);
  expect(Math.max(...chunks.map((c) => c.reduce((s, p) => s + p.text.length, 0)))).toBeLessThanOrEqual(24_000);
});
