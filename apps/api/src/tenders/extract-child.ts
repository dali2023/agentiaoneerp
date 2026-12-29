/** Processus séparé : un document hostile ou trop lourd ne peut ni bloquer ni faire tomber le worker. */
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { createWorker, type Worker } from 'tesseract.js';
import { extractText, getDocumentProxy, renderPageAsImage } from 'unpdf';
import type { DocPage, Extracted } from './extract.js';

const MAX_PAGES = 400, MAX_OCR = 40, MAX_XML = 40_000_000, MIN_TEXT = 40, OCR_WIDTH = 1700, LANGS = ['fra', 'ara', 'eng'];
const require = createRequire(import.meta.url);
class DocError extends Error { constructor(readonly code: string) { super(code); } }

/** Modèles de langue installés avec l'application : aucun téléchargement pendant la lecture. */
async function withOcr<T>(fn: (worker: Worker) => Promise<T>): Promise<T> {
  const langPath = await mkdtemp(join(tmpdir(), 'oneai-ocr-'));
  let worker: Worker | undefined;
  try {
    for (const l of LANGS) await symlink(join(dirname(require.resolve(`@tesseract.js-data/${l}/package.json`)), '4.0.0_best_int', `${l}.traineddata.gz`), join(langPath, `${l}.traineddata.gz`));
    worker = await createWorker(LANGS, 1, { langPath, cacheMethod: 'none' });
    return await fn(worker);
  } finally { await worker?.terminate(); await rm(langPath, { recursive: true, force: true }); }
}

async function readPdf(data: Uint8Array): Promise<Extracted> {
  let pdf;
  try { pdf = await getDocumentProxy(data); } catch (e: any) { throw new DocError(e?.name === 'PasswordException' ? 'doc_encrypted' : 'doc_unreadable'); }
  const { text } = await extractText(pdf, { mergePages: false });
  const pages: DocPage[] = text.slice(0, MAX_PAGES).map((t, i) => ({ n: i + 1, text: t.trim(), ocr: false }));
  const scanned = pages.filter((p) => p.text.length < MIN_TEXT);
  if (scanned.length) await withOcr(async (worker) => {
    for (const p of scanned.slice(0, MAX_OCR)) {
      const image = await renderPageAsImage(pdf, p.n!, { canvasImport: () => import('@napi-rs/canvas'), width: OCR_WIDTH });
      const r = (await worker.recognize(Buffer.from(image))).data.text.trim();
      if (r.length > p.text.length) { p.text = r; p.ocr = true; }
    }
  });
  return { pages: pages.filter((p) => p.text), pageCount: text.length, ocrPages: pages.filter((p) => p.ocr).length, truncated: text.length > MAX_PAGES || scanned.length > MAX_OCR };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function readDocx(data: Uint8Array): Extracted {
  let xml: Uint8Array | undefined;
  try { xml = unzipSync(data, { filter: (f) => { if (f.name !== 'word/document.xml') return false; if (f.originalSize > MAX_XML) throw new DocError('doc_too_large'); return true; } })['word/document.xml']; } catch (e) { throw e instanceof DocError ? e : new DocError('doc_unreadable'); }
  if (!xml) throw new DocError('doc_unreadable');
  const text = strFromU8(xml).replace(/<w:tab\/>/g, ' ').replace(/<w:br\/>|<\/w:p>/g, '\n').replace(/<\/w:tc>/g, ' | ').replace(/<[^>]*>/g, '')
    .replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (m, d, h, n) => (n ? ENTITIES[n] ?? m : String.fromCodePoint(Math.min(0x10ffff, parseInt(d ?? h, d ? 10 : 16)))))
    .replace(/[^\S\n]+/g, ' ').replace(/ ?\n\s*/g, '\n').trim();
  return { pages: text ? [{ n: null, text, ocr: false }] : [], pageCount: null, ocrPages: 0, truncated: false };
}

process.once('message', async (m: { data: Uint8Array; type: 'pdf' | 'docx' }) => {
  let reply: { ok: Extracted } | { error: string };
  try {
    const ok = m.type === 'pdf' ? await readPdf(new Uint8Array(m.data)) : readDocx(m.data);
    reply = ok.pages.length ? { ok } : { error: 'doc_empty' };
  } catch (e: any) { console.error(JSON.stringify({ level: 'warn', msg: 'extract', error: String(e?.stack ?? e) })); reply = { error: e instanceof DocError ? e.code : 'doc_unreadable' }; }
  process.send!(reply, () => process.exit(0));
});
