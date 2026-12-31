import { config } from '../common/config.js';
import { decryptSecret } from '../common/secrets.js';
import type { Tx } from '../database/db.js';

// Leurs conditions d'utilisation interdisent la collecte automatisée hors API.
const EXCLUDED = /(^|\.)(linkedin|facebook|instagram|twitter|x|tiktok|youtube)\.com$/i;
export type SearchFn = (query: string, page?: number) => Promise<string[]>;
export const SEARCH_PROVIDERS = ['google', 'brave'] as const;
export type SearchProvider = (typeof SEARCH_PROVIDERS)[number];
export class SearchError extends Error {
  constructor(readonly code: 'search_auth' | 'search_quota' | 'search_failed' | 'key_unreadable', message: string = code) { super(message); }
}
export const searchContext = (tenantId: string, provider: string) => `search_providers:${tenantId}:${provider}`;

/** Clé de l'organisation, sinon celle du serveur (Brave), sinon null. */
export async function searchKey(tx: Tx, provider: SearchProvider): Promise<string | null> {
  const row = await tx.one('SELECT tenant_id, key_ciphertext FROM search_providers WHERE provider = $1', [provider]);
  if (!row) return provider === 'brave' ? config().braveApiKey ?? null : null;
  try { return decryptSecret(row.keyCiphertext, searchContext(row.tenantId, provider)); } catch { throw new SearchError('key_unreadable'); }
}

async function request(url: string, init: RequestInit): Promise<any> {
  let res: Response;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }); } catch (e) { throw new SearchError('search_failed', String(e)); }
  if (res.ok) return res.json();
  const text = (await res.text()).slice(0, 2000);
  if ([401, 403].includes(res.status) || /API_KEY_INVALID|SUBSCRIPTION_TOKEN_INVALID/.test(text)) throw new SearchError('search_auth', text);
  throw new SearchError([402, 429].includes(res.status) ? 'search_quota' : 'search_failed', `HTTP ${res.status} ${text}`);
}

/** Recherche web par l'API Brave Search. */
export const braveSearch = (key: string, count = 10): SearchFn => async (query, page = 0) => {
  const body = await request(`https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(count), offset: String(page) })}`, { headers: { accept: 'application/json', 'x-subscription-token': key } });
  return (body.web?.results ?? []).map((r: any) => String(r.url));
};

export interface Place { id: string; name: string | null; website: string | null }
const PLACES = 'https://places.googleapis.com/v1/places';
const LANGUAGES = ['fr', 'ar', 'en'];
const lang = (l: string) => (LANGUAGES.includes(l) ? l : 'fr');
/** API officielle Places. La page Google Maps elle-même n'est jamais lue : ses conditions l'interdisent. */
export async function placesSearch(key: string, q: { query: string; country?: string | null; language: string; pageToken?: string }): Promise<{ places: Place[]; next: string | null }> {
  const body = await request(`${PLACES}:searchText`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key, 'x-goog-fieldmask': 'places.id,places.displayName,places.websiteUri,places.businessStatus,nextPageToken' },
    body: JSON.stringify({ textQuery: q.query, languageCode: lang(q.language), pageSize: 20, ...(q.country && { regionCode: q.country }), ...(q.pageToken && { pageToken: q.pageToken }) }),
  });
  return {
    places: (body.places ?? []).filter((p: any) => p.businessStatus !== 'CLOSED_PERMANENTLY').map((p: any) => ({ id: String(p.id), name: p.displayName?.text ?? null, website: p.websiteUri ?? null })),
    next: body.nextPageToken ?? null,
  };
}
/** Fiche demandée par une personne, affichée puis oubliée. */
export async function placeDetails(key: string, id: string, language: string) {
  const p = await request(`${PLACES}/${encodeURIComponent(id)}?languageCode=${lang(language)}`, { headers: { 'x-goog-api-key': key, 'x-goog-fieldmask': 'displayName,formattedAddress,internationalPhoneNumber,websiteUri,googleMapsUri' } });
  return { name: p.displayName?.text ?? null, address: p.formattedAddress ?? null, phone: p.internationalPhoneNumber ?? null, website: p.websiteUri ?? null, mapsUrl: p.googleMapsUri ?? null };
}
/** Requête la moins chère qui prouve que la clé fonctionne. */
export async function testSearchKey(provider: SearchProvider, key: string) {
  if (provider === 'brave') { await braveSearch(key, 1)('Tunis'); return; }
  await request(`${PLACES}:searchText`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key, 'x-goog-fieldmask': 'places.id' }, body: JSON.stringify({ textQuery: 'Tunis', pageSize: 1 }) });
}
export const allowedResult = (url: string) => { try { return !EXCLUDED.test(new URL(url).hostname); } catch { return false; } };
