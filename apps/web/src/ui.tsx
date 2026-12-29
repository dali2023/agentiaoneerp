import { useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ApiError, useReference, type Page } from './api';
import { useT, type Key } from './i18n';

export function ErrorNote({ error }: { error: unknown }) {
  const { t } = useT();
  if (!error) return null;
  const e = error as ApiError;
  return (
    <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
      {e.code === 'network' ? t('networkError') : e.message}
      {Array.isArray(e.details) && <ul className="mt-1 list-disc ps-5">{e.details.map((d: any, i: number) => <li key={i}>{d.path && <b>{d.path} : </b>}{d.message}</li>)}</ul>}
      {e.status >= 500 && e.requestId && <p className="mt-1 text-xs">{t('reference')} : {e.requestId}</p>}
    </div>
  );
}

export function Load<T>({ query, children }: { query: UseQueryResult<T>; children: (d: T) => ReactNode }) {
  const { t } = useT();
  if (query.isPending) return <p role="status" className="p-6 text-sm text-stone-500">{t('loading')}</p>;
  if (query.isError) return <div className="space-y-3 p-4"><p className="text-sm">{t('failed')}</p><ErrorNote error={query.error} /><button className="btn-2" onClick={() => query.refetch()}>{t('retry')}</button></div>;
  return <>{children(query.data)}</>;
}

export const Header = ({ title, children }: { title: ReactNode; children?: ReactNode }) => (
  <header className="mb-5 flex flex-wrap items-center justify-between gap-3"><h1 className="text-xl font-semibold">{title}</h1><div className="flex flex-wrap gap-2">{children}</div></header>
);
export const Section = ({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) => (
  <section className="card"><div className="flex items-center justify-between gap-3 border-b border-stone-200 px-4 py-3"><h2 className="font-medium">{title}</h2>{action}</div><div className="p-4">{children}</div></section>
);

export function Field({ label, help, children }: { label: string; help?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return <div><label htmlFor={id} className="mb-1 block text-sm font-medium">{label}</label>{children(id)}{help && <p className="mt-1 text-xs text-stone-500">{help}</p>}</div>;
}
export const Input = ({ label, help, ...p }: { label: string; help?: string } & React.InputHTMLAttributes<HTMLInputElement>) => (
  <Field label={label} help={help}>{(id) => <input id={id} className="field" dir={['url', 'email', 'tel'].includes(p.type ?? '') ? 'ltr' : undefined} {...p} />}</Field>
);
export const Select = ({ label, options, empty, ...p }: { label: string; options: [string, string][]; empty?: string } & React.SelectHTMLAttributes<HTMLSelectElement>) => (
  <Field label={label}>{(id) => <select id={id} className="field" {...p}>{empty !== undefined && <option value="">{empty}</option>}{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>}</Field>
);
export const Textarea = ({ label, ...p }: { label: string } & React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
  <Field label={label}>{(id) => <textarea id={id} rows={3} className="field" {...p} />}</Field>
);

/** <dialog> natif : piège du focus, touche Échap et retour du focus fournis par le navigateur. */
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useT();
  const id = useId();
  useEffect(() => { const d = ref.current; d?.showModal(); return () => d?.close(); }, []);
  return (
    <dialog ref={ref} aria-labelledby={id} onCancel={(e) => { e.preventDefault(); onClose(); }} className="m-auto w-[min(36rem,calc(100vw-2rem))] rounded-lg p-0 backdrop:bg-stone-900/40">
      <div className="flex items-center justify-between border-b border-stone-200 px-5 py-3"><h2 id={id} className="font-semibold">{title}</h2><button type="button" aria-label={t('close')} className="px-2 text-xl leading-none text-stone-500" onClick={onClose}>×</button></div>
      <div className="p-5">{children}</div>
    </dialog>
  );
}

/** Mutation qui rafraîchit ensuite toutes les données affichées. */
export function useAction<V, R = any>(fn: (v: V) => Promise<R>, onSuccess?: (r: R) => void) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: (r) => { void qc.invalidateQueries(); onSuccess?.(r); } });
}

/** Formulaire non contrôlé : les champs vides deviennent null (inconnu), jamais une chaîne vide. */
export function Form({ onSubmit, action, submit, onCancel, children }: { onSubmit: (v: Record<string, any>) => void; action: { isPending: boolean; error: unknown }; submit?: string; onCancel?: () => void; children: ReactNode }) {
  const { t } = useT();
  return (
    <form className="space-y-4" onSubmit={(e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      onSubmit(Object.fromEntries([...new FormData(e.currentTarget)].map(([k, v]) => [k, String(v).trim() || null])));
    }}>
      {children}
      <ErrorNote error={action.error} />
      <div className="flex justify-end gap-2">{onCancel && <button type="button" className="btn-2" onClick={onCancel}>{t('cancel')}</button>}<button className="btn" disabled={action.isPending}>{submit ?? t('save')}</button></div>
    </form>
  );
}

/** Filtres dans l'URL : ils survivent au rechargement et se partagent. */
export function useFilters() {
  const [params, setParams] = useSearchParams();
  return {
    get: (k: string) => params.get(k) ?? '', all: Object.fromEntries(params),
    set: (k: string, v: string) => setParams((p) => { const n = new URLSearchParams(p); if (v) n.set(k, v); else n.delete(k); if (k !== 'page') n.delete('page'); return n; }, { replace: true }),
  };
}
export function SearchBox({ filters }: { filters: ReturnType<typeof useFilters> }) {
  const { t } = useT();
  const [v, setV] = useState(filters.get('q'));
  useEffect(() => { if (v === filters.get('q')) return; const h = setTimeout(() => filters.set('q', v), 300); return () => clearTimeout(h); });
  return <Input label={t('search')} type="search" value={v} onChange={(e) => setV(e.target.value)} />;
}
export function Pager({ data, filters }: { data: Page; filters: ReturnType<typeof useFilters> }) {
  const { t } = useT();
  const last = Math.max(1, Math.ceil(data.total / data.pageSize));
  return (
    <nav className="flex items-center justify-between gap-3 border-t border-stone-200 px-4 py-3 text-sm text-stone-600">
      <span>{data.total} {t('results')}</span>
      {last > 1 && <span className="flex items-center gap-2"><button className="btn-2" disabled={data.page <= 1} onClick={() => filters.set('page', String(data.page - 1))}>{t('previous')}</button><span dir="ltr">{data.page} / {last}</span><button className="btn-2" disabled={data.page >= last} onClick={() => filters.set('page', String(data.page + 1))}>{t('next')}</button></span>}
    </nav>
  );
}
export function DataTable({ head, data, filters, row }: { head: string[]; data: Page; filters: ReturnType<typeof useFilters>; row: (x: any) => ReactNode }) {
  const { t } = useT();
  return (
    <div className="card overflow-hidden">
      {data.items.length ? <div className="overflow-x-auto"><table className="w-full"><thead className="border-b border-stone-200"><tr>{head.map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead><tbody className="divide-y divide-stone-100">{data.items.map(row)}</tbody></table></div> : <p className="p-6 text-sm text-stone-500">{t('none')}</p>}
      <Pager data={data} filters={filters} />
    </div>
  );
}

const GRADE: Record<string, string> = { A: 'bg-brand-700 text-white', B: 'bg-brand-100 text-brand-900', C: 'bg-amber-100 text-amber-900', D: 'bg-stone-200 text-stone-700' };
export function Score({ p }: { p: { score: number | null; grade: string | null; scoreConfidence?: number | null } }) {
  const { t } = useT();
  if (p.score === null) return <span className="text-stone-500">{t('notScored')}</span>;
  return <span className="inline-flex items-center gap-2 whitespace-nowrap"><span className={`grid size-6 place-items-center rounded text-xs font-semibold ${GRADE[p.grade!]}`}>{p.grade}</span><span className="font-medium tabular-nums">{Math.round(p.score)}</span>{p.scoreConfidence != null && <span className="text-xs text-stone-500">{t('confidence')} {Math.round(p.scoreConfidence)} %</span>}</span>;
}
export function Verified({ status }: { status: string }) {
  const { t } = useT();
  const c = status === 'confirmed' ? 'text-brand-700' : status === 'estimated' ? 'text-amber-800' : 'text-stone-500';
  return <span className={`text-xs font-medium ${c}`}>{t(`v_${status}` as Key)}</span>;
}
export const ExternalLink = ({ href }: { href: string }) => <a dir="ltr" className="break-all text-brand-700 underline underline-offset-2" href={href} target="_blank" rel="noopener noreferrer">{href.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')}</a>;

export function useLabels() {
  const { t, label } = useT();
  const ref = useReference().data;
  const countries = (ref?.countries ?? []).map((c): [string, string] => [c.code, label(c)]);
  const sectors = (ref?.sectors ?? []).map((s): [string, string] => [s.key, label(s)]);
  return {
    countries, sectors, stages: ref?.stages ?? [],
    country: (c: string | null) => countries.find(([k]) => k === c)?.[1] ?? t('unknown'),
    sector: (c: string | null) => sectors.find(([k]) => k === c)?.[1] ?? t('unknown'),
    stage: (s: { key: string; name: string | null }) => s.name ?? t(`st_${s.key}` as Key),
    options: (prefix: string, keys: readonly string[]) => keys.map((k): [string, string] => [k, t(`${prefix}_${k}` as Key)]),
  };
}
export const Note = ({ children }: { children: ReactNode }) => <div role="status" className="mb-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950">{children}</div>;
export function Tabs({ value, options, onChange }: { value: string; options: [string, string][]; onChange: (v: string) => void }) {
  return <div className="mb-4 flex flex-wrap gap-2">{options.map(([k, l]) => <button key={k} aria-pressed={value === k} className={`rounded-md border px-3 py-1.5 text-sm ${value === k ? 'border-brand-700 bg-brand-50 font-medium text-brand-900' : 'border-stone-300 bg-white'}`} onClick={() => onChange(k)}>{l}</button>)}</div>;
}
