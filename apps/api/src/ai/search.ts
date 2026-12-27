import { config } from '../common/config.js';

// Leurs conditions d'utilisation interdisent la collecte automatisée hors API.
const EXCLUDED = /(^|\.)(linkedin|facebook|instagram|twitter|x|tiktok|youtube)\.com$/i;
export type SearchFn = (query: string, country?: string) => Promise<string[]>;

/** Recherche web par l'API Brave Search. */
export const braveSearch: SearchFn = async (query) => {
  const res = await fetch(`https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: '10' })}`, {
    headers: { accept: 'application/json', 'x-subscription-token': config().braveApiKey! }, signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Brave Search HTTP ${res.status}`);
  const body: any = await res.json();
  return (body.web?.results ?? []).map((r: any) => String(r.url));
};
export const allowedResult = (url: string) => { try { return !EXCLUDED.test(new URL(url).hostname); } catch { return false; } };
