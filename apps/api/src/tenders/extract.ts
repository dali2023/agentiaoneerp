import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** n : numéro de page, null si le format n'en a pas (Word, page web). */
export interface DocPage { n: number | null; text: string; ocr: boolean }
export interface Extracted { pages: DocPage[]; pageCount: number | null; ocrPages: number; truncated: boolean }
export class DocumentError extends Error { constructor(readonly code: string) { super(code); } }

export const MAX_DOC_BYTES = 20_000_000;
const TIMEOUT_MS = 5 * 60_000;

/** Type établi par le contenu, jamais par l'extension ni l'en-tête reçu. */
export function sniff(data: Uint8Array): 'pdf' | 'docx' | null {
  const head = Buffer.from(data.buffer, data.byteOffset, Math.min(1024, data.byteLength)).toString('latin1');
  if (head.includes('%PDF-')) return 'pdf';
  return head.startsWith('PK\x03\x04') && Buffer.from(data.buffer, data.byteOffset, data.byteLength).includes('word/document.xml') ? 'docx' : null;
}

export function extractDocument(data: Uint8Array, timeoutMs = TIMEOUT_MS): Promise<Extracted> {
  const type = sniff(data);
  if (!type) return Promise.reject(new DocumentError('doc_type'));
  return new Promise((resolve, reject) => {
    // Environnement vide : ce processus lit des fichiers de tiers, il n'a besoin d'aucun secret.
    const child = fork(fileURLToPath(new URL('./extract-child.js', import.meta.url)), [], { serialization: 'advanced', execArgv: ['--max-old-space-size=768'], env: {}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new DocumentError('doc_timeout')); }, timeoutMs);
    child.once('message', (m: any) => { clearTimeout(timer); if (m.ok) resolve(m.ok); else reject(new DocumentError(m.error)); });
    child.once('error', () => { clearTimeout(timer); reject(new DocumentError('doc_unreadable')); });
    child.once('exit', () => { clearTimeout(timer); reject(new DocumentError('doc_unreadable')); }); // sans effet après une réponse
    child.send({ data, type });
  });
}
