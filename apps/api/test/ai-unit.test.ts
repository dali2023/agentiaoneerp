import { MockAgent } from 'undici';
import { expect, test } from 'vitest';
import { checkUrl, htmlToPage, isPublicAddress, PageFetcher, publicLookup } from '../dist/ai/fetcher.js';
import { Corpus } from '../dist/ai/grounding.js';

test('adresses internes refusées, publiques acceptées', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::']) expect(isPublicAddress(ip), ip).toBe(false);
  for (const ip of ['8.8.8.8', '196.203.1.1', '2a00:1450:4007::1']) expect(isPublicAddress(ip), ip).toBe(true);
  for (const u of ['http://localhost/', 'http://postgres/', 'http://127.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://a.internal/', 'http://exemple.tn:8080/', 'http://u:p@exemple.tn/', 'file:///etc/passwd', 'ftp://exemple.tn/']) expect(() => checkUrl(u), u).toThrow();
  expect(checkUrl('https://www.exemple.tn/a#b').href).toBe('https://www.exemple.tn/a');
});

test('un nom qui pointe vers une adresse interne est bloqué à la connexion', async () => {
  for (const all of [true, false]) expect(await new Promise((r) => publicLookup('localhost', { all }, (e: any, a: any) => r(e?.code ?? a)))).toBe('private_address');
});

function web() {
  const agent = new MockAgent(); agent.disableNetConnect();
  const html = { headers: { 'content-type': 'text/html' } };
  return { agent, on: (origin: string, path: string, status: number, body = '', o: any = html) => agent.get(origin).intercept({ path }).reply(status, body, o).persist() };
}
const LONG = `<p>${'Texte de page suffisamment long. '.repeat(3)}</p>`;

test('robots.txt, périmètre, redirections, type et taille', async () => {
  const { agent, on } = web(), S = 'https://src.example';
  on(S, '/robots.txt', 200, 'User-agent: *\nDisallow: /prive');
  on(S, '/ok', 200, LONG); on(S, '/prive/x', 200, LONG);
  on(S, '/dehors', 302, '', { headers: { location: 'https://autre.example/' } });
  on(S, '/interne', 302, '', { headers: { location: 'http://169.254.169.254/latest' } });
  on(S, '/boucle', 302, '', { headers: { location: '/boucle' } });
  on(S, '/pdf', 200, '%PDF', { headers: { 'content-type': 'application/pdf' } });
  on(S, '/gros', 200, 'x'.repeat(2_100_000)); on(S, '/vide', 200, '<div id=root></div>');
  on('https://panne.example', '/robots.txt', 503); on('https://libre.example', '/robots.txt', 404); on('https://libre.example', '/', 200, LONG);
  const f = new PageFetcher(agent, 0), only = (s: string) => s === 'src.example', code = (p: string) => f.get(S + p, only).then(() => 'ok', (e: any) => e.code);
  expect(await Promise.all(['/ok', '/prive/x', '/dehors', '/interne', '/boucle', '/pdf', '/gros', '/vide'].map(code)))
    .toEqual(['ok', 'robots', 'outside_source', 'private_address', 'too_many_redirects', 'not_html', 'too_large', 'empty']);
  await expect(f.get('https://panne.example/', () => true)).rejects.toMatchObject({ code: 'robots' });
  expect((await f.get('https://libre.example/', () => true)).text).toContain('Texte de page');
});

test('extraction du texte et des liens', () => {
  const p = htmlToPage('<title> A  B </title><script>secret()</script><ul><li><a href="/f/1">Fiche <b>Un</b></a><li><a href="https://www.un.example/">Site</a><li><a href="mailto:a@un.example?x=1">Écrire</a><a href="javascript:x()">non</a><a href="/doc.pdf">PDF</a></ul>', 'https://src.example/l');
  expect(p.title).toBe('A B');
  expect(p.text).not.toContain('secret');
  expect(p.text).toContain('https://www.un.example/'); expect(p.text).toContain('a@un.example');
  expect(p.links).toEqual([{ url: 'https://src.example/f/1', label: 'Fiche Un' }]);
  const start = Date.now();
  htmlToPage('<div><a href=x>'.repeat(120_000), 'https://src.example/');
  expect(Date.now() - start).toBeLessThan(5000);
});

test('ancrage : seules les valeurs présentes dans la page sont gardées', () => {
  const c = new Corpus('Société Générale d’Eau, M. Ali Fictif, directeur. Tél : +216 71 123 456 – contact@eau.example, www.eau.example\nشركة النور ٧١٩٩٩٨٨٨');
  expect(c.has("societe generale d'eau")).toBe(true);
  expect(c.has('Général')).toBe(false); // mot entier exigé
  expect(c.has('شركة النور')).toBe(true);
  expect(c.email('Contact@Eau.example')).toBe('contact@eau.example'); expect(c.email('ali@eau.example')).toBeNull(); expect(c.email('tact@eau.example')).toBeNull();
  expect(c.phone('00216 71123456')).toBe('+21671123456'); expect(c.phone('+216 71 123 457')).toBeNull(); expect(c.phone('123456')).toBeNull(); expect(c.phone('71999888')).toBe('71999888');
  expect(c.website('https://eau.example')).toBe('https://eau.example/'); expect(c.website('https://au.example')).toBeNull(); expect(c.website('inconnu.example')).toBeNull();
});
