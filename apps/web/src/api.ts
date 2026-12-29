import { useQuery } from '@tanstack/react-query';
import { create } from 'zustand';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: any, readonly requestId?: string) { super(message); }
}
export interface Me { id: string; email: string; fullName: string; language: 'fr' | 'ar' | 'en'; tenantName: string; tenantSlug: string; permissions: string[] }

// Le jeton d'accès reste en mémoire ; seul le cookie httpOnly survit au rechargement.
let accessToken: string | null = null;
export const useSession = create<{ me: Me | null; ready: boolean }>(() => ({ me: null, ready: false }));
export const useCan = () => { const me = useSession((s) => s.me); return (p: string) => !!me?.permissions.includes(p); };

async function send(method: string, path: string, body?: unknown) {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method, body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
      headers: { ...(body !== undefined && !(body instanceof FormData) && { 'Content-Type': 'application/json' }), ...(accessToken && { Authorization: `Bearer ${accessToken}` }) },
    });
  } catch { throw new ApiError(0, 'network', 'network'); }
  const data = await res.text().then((x) => { try { return x ? JSON.parse(x) : null; } catch { return null; } });
  if (!res.ok) { const e = data?.error; throw new ApiError(res.status, e?.code ?? 'error', e?.message ?? `HTTP ${res.status}`, e?.details, e?.requestId); }
  return data;
}

let refreshing: Promise<void> | null = null;
const refresh = () => (refreshing ??= send('POST', '/auth/refresh').then((r) => { accessToken = r.accessToken; }).finally(() => { refreshing = null; }));

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  try { return await send(method, path, body); } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 401) throw e;
    try { await refresh(); } catch (r) {
      if (r instanceof ApiError && r.status === 401) { accessToken = null; useSession.setState({ me: null }); }
      throw r;
    }
    return send(method, path, body);
  }
}

/** Le téléchargement passe par le jeton d'accès : un lien simple ne le porterait pas. */
export async function download(path: string, name: string) {
  await api('GET', '/auth/me'); // renouvelle le jeton s'il a expiré
  const res = await fetch(`/api/v1${path}`, { headers: { Authorization: `Bearer ${accessToken}` } }).catch(() => { throw new ApiError(0, 'network', 'network'); });
  if (!res.ok) throw new ApiError(res.status, 'error', `HTTP ${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function restore() {
  try { await refresh(); useSession.setState({ me: await send('GET', '/auth/me'), ready: true }); } catch { useSession.setState({ me: null, ready: true }); }
}
export async function login(body: { organization: string; email: string; password: string }) {
  accessToken = (await send('POST', '/auth/login', body)).accessToken;
  const me: Me = await send('GET', '/auth/me');
  useSession.setState({ me });
  return me;
}
export async function logout() {
  await send('POST', '/auth/logout');
  accessToken = null;
  useSession.setState({ me: null });
}

export const qs = (o: Record<string, unknown>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  return p.size ? `?${p}` : '';
};
export interface Page<T = any> { items: T[]; total: number; page: number; pageSize: number }
export const useGet = <T = any>(path: string, enabled = true, poll?: (d: T | undefined) => boolean, everyMs?: number) =>
  useQuery<T>({ queryKey: [path], queryFn: () => api('GET', path), enabled, placeholderData: (p) => p, refetchInterval: everyMs ?? (poll && ((q) => (poll(q.state.data as T | undefined) ? 2000 : false))) });

interface Named { nameFr: string; nameAr: string; nameEn: string }
export interface Reference {
  countries: (Named & { code: string })[]; sectors: (Named & { key: string })[];
  stages: { id: string; key: string; name: string | null; kind: string; probability: number }[]; weights: Record<string, number>;
}
export const useReference = () => useQuery<Reference>({ queryKey: ['/reference'], queryFn: () => api('GET', '/reference'), staleTime: 300_000 });
export const CRITERIA = ['fit', 'need', 'financial', 'decision_maker', 'project', 'strategic'] as const;
