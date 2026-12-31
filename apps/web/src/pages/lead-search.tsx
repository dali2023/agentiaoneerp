import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, qs, useCan, useGet, type Page } from '../api';
import { useT, type Key } from '../i18n';
import { DataTable, ErrorNote, ExternalLink, Form, Header, Input, Load, Note, Section, Select, useAction, useFilters, useLabels } from '../ui';

const ACTIVE = ['queued', 'running'];
const PROVIDER = { maps: 'google', web: 'brave' } as const;
const NAMES = { google: 'Google Places', brave: 'Brave Search' } as const;
type Source = keyof typeof PROVIDER;
const Status = ({ s }: { s: string }) => { const { t } = useT(); return <span className={`font-medium ${s === 'failed' ? 'text-red-700' : s === 'partial' ? 'text-amber-800' : s === 'success' ? 'text-brand-700' : 'text-stone-600'}`}>{t(`ms_${s}` as Key)}</span>; };

function KeyForm({ provider, state }: { provider: 'google' | 'brave'; state: any }) {
  const { t } = useT();
  const [formKey, setFormKey] = useState(0);
  const test = useAction(() => api('POST', `/lead-searches/providers/${provider}/test`));
  const save = useAction((v: any) => api('PUT', '/lead-searches/providers', { provider, apiKey: v.apiKey }), () => { setFormKey((k) => k + 1); test.mutate(undefined); });
  const remove = useAction(() => api('DELETE', `/lead-searches/providers/${provider}`));
  return (
    <div>
      <h3 className="mb-1 font-medium"><bdi>{NAMES[provider]}</bdi></h3>
      <p className="mb-3 text-sm text-stone-600">{t(provider === 'google' ? 'googleKeyHelp' : 'braveKeyHelp')}</p>
      <Form key={formKey} action={save} onSubmit={(v) => { test.reset(); save.mutate(v); }}><Input label={t('apiKey')} name="apiKey" type="password" dir="ltr" autoComplete="off" required minLength={16} help={state.saved ? `${t('keySaved')} ${state.hint}.` : t('keyHelp')} /></Form>
      {state.saved && <div className="mt-3 flex flex-wrap gap-2"><button className="btn-2" disabled={test.isPending} onClick={() => test.mutate(undefined)}>{t(test.isPending ? 'testing' : 'testConn')}</button><button className="btn-2 !text-red-800" disabled={remove.isPending} onClick={() => { if (confirm(t('confirmSearchKey'))) remove.mutate(undefined); }}>{t('removeKey')}</button></div>}
      <div className="mt-2"><ErrorNote error={test.error ?? remove.error} />{test.data && <p role="status" className={`text-sm font-medium ${test.data.ok ? 'text-brand-700' : 'text-red-800'}`}>{t(test.data.ok ? 'searchKeyOk' : `w_${test.data.code}` as Key)}</p>}</div>
    </div>
  );
}

export function LeadSearches() {
  const { t, dateTime } = useT();
  const l = useLabels();
  const can = useCan();
  const nav = useNavigate();
  const f = useFilters();
  const [source, setSource] = useState<Source>('maps');
  const [empty, setEmpty] = useState(false);
  const providers = useGet('/lead-searches/providers');
  const query = useGet<Page>(`/lead-searches${qs({ page: f.get('page') })}`, true, (d) => !!d?.items.some((x: any) => ACTIVE.includes(x.status)));
  const start = useAction((v: any) => api('POST', '/lead-searches', v), (r) => nav(`/leads/search/${r.id}`));
  return (
    <div className="space-y-5">
      <Section title={t('findLeads')}><Load query={providers}>{(p) => {
        const ready = p[PROVIDER[source]].ready;
        return (
          <div className="max-w-2xl">
            <fieldset className="mb-4"><legend className="mb-1 text-sm font-medium">{t('searchIn')}</legend><div className="grid gap-2 sm:grid-cols-2">{(['maps', 'web'] as const).map((s) => (
              <label key={s} className={`flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 text-sm ${source === s ? 'border-brand-700 bg-brand-50' : 'border-stone-300'}`}><input type="radio" name="searchSource" className="mt-0.5 accent-brand-700" checked={source === s} onChange={() => setSource(s)} /><span><span className="font-medium">{t(`ss_${s}`)}</span><span className="block text-xs text-stone-600">{t(`ssh_${s}`)}</span></span></label>))}</div></fieldset>
            {!ready && <Note>{t(can('ai:credentials') ? 'searchKeyBelow' : 'searchKeyAsk')}</Note>}
            <Form action={start} submit={t('launch')} onSubmit={(v) => {
              const keywords = String(v.keywords ?? '').split(/[,،;\n]/).map((k) => k.trim()).filter((k) => k.length >= 2);
              setEmpty(!keywords.length || keywords.length > 5);
              if (keywords.length && keywords.length <= 5) start.mutate({ source, keywords, place: v.place, countryCode: v.countryCode, maxResults: Number(v.maxResults) });
            }}>
              <Input label={t('keywords')} name="keywords" required minLength={2} maxLength={520} placeholder={t('keywordsPh')} help={t('keywordsHelp')} aria-invalid={empty} />
              {empty && <p role="alert" className="text-sm text-red-800">{t('keywordsHelp')}</p>}
              <div className="grid gap-4 sm:grid-cols-3"><Input label={t('searchPlace')} name="place" maxLength={120} placeholder="Sfax" /><Select label={t('country')} name="countryCode" empty={t('anyCountry')} options={l.countries} defaultValue="TN" /><Input label={t('searchMax')} name="maxResults" type="number" min={1} max={60} defaultValue={20} required /></div>
              <p className="text-xs text-stone-600">{t('searchHelp')}</p>
            </Form>
          </div>);
      }}</Load></Section>
      <Load query={query}>{(d) => <DataTable head={[t('keywords'), t('searchIn'), t('status'), t('found'), t('pendingCount'), t('owner'), t('date')]} data={d} filters={f} row={(s) => (
        <tr key={s.id}><td><Link className="font-medium text-brand-700 hover:underline" to={`/leads/search/${s.id}`}><bdi>{s.keywords.join(', ')}</bdi></Link><span className="block text-xs text-stone-600"><bdi>{[s.place, s.countryCode && l.country(s.countryCode)].filter(Boolean).join(' · ')}</bdi></span></td><td>{t(`ss_${s.source as Source}`)}</td><td><Status s={s.status} /></td><td>{s.found}</td><td>{s.pending}</td><td>{s.createdByName}</td><td className="whitespace-nowrap">{dateTime(s.createdAt)}</td></tr>)} />}</Load>
      {can('ai:credentials') && <Section title={t('searchKeys')}><Load query={providers}>{(p) => (p.canStoreKeys ? <div className="grid gap-8 lg:grid-cols-2"><KeyForm provider="google" state={p.google} /><KeyForm provider="brave" state={p.brave} /></div> : <p className="text-sm text-amber-900">{t('noStore')}</p>)}</Load></Section>}
    </div>
  );
}

/** Fiche Google affichée à la demande : ses conditions interdisent de l'enregistrer. */
function PlaceCard({ searchId, find }: { searchId: string; find: any }) {
  const { t } = useT();
  const show = useAction(() => api('GET', `/lead-searches/${searchId}/finds/${find.id}/place`));
  const p = show.data;
  if (!p) return <><button className="btn-2" disabled={show.isPending} onClick={() => show.mutate(undefined)}>{t('showPlace')}</button><ErrorNote error={show.error} /></>;
  return (
    <div className="rounded-md border border-stone-300 p-3 text-sm"><p className="font-medium"><bdi>{p.name}</bdi></p>{p.address && <p><bdi>{p.address}</bdi></p>}{p.phone && <p><a className="text-brand-700 underline" dir="ltr" href={`tel:${p.phone.replace(/\s/g, '')}`}>{p.phone}</a></p>}{p.website && <p><ExternalLink href={p.website} /></p>}
      <p className="mt-1 text-xs text-stone-600">{p.mapsUrl ? <a className="underline" href={p.mapsUrl} target="_blank" rel="noopener noreferrer">Google Maps</a> : 'Google Maps'} · {t('placeNotSaved')}</p></div>
  );
}

export function LeadSearchPage() {
  const { id } = useParams();
  const { t, dateTime } = useT();
  const l = useLabels();
  const can = useCan();
  const [picked, setPicked] = useState<string[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const query = useGet(`/lead-searches/${id}`, true, (d: any) => !d || ACTIVE.includes(d.status));
  const cancel = useAction(() => api('POST', `/lead-searches/${id}/cancel`));
  const decide = useAction((decision: string) => api('POST', `/lead-searches/${id}/decisions`, { decision, finds: picked.map((k) => ({ id: k, ...(decision === 'accept' && names[k]?.trim() && { name: names[k]!.trim() }) })) }), () => setPicked([]));
  return (
    <Load query={query}>{(s) => {
      const running = ACTIVE.includes(s.status), good = s.finds.filter((f: any) => f.status !== 'unusable'), rest = s.finds.filter((f: any) => f.status === 'unusable'), pending = good.filter((f: any) => f.status === 'pending');
      return (
        <>
          <Header title={<bdi>{s.keywords.join(', ')}</bdi>}>{running && <button className="btn-2" disabled={cancel.isPending} onClick={() => cancel.mutate(undefined)}>{t('cancel')}</button>}<Link className="btn-2" to="/leads?tab=search">{t('newSearch')}</Link></Header>
          <p role="status" className="mb-4 text-sm text-stone-600"><Status s={s.status} /> · <bdi>{t(`ss_${s.source as Source}`)}</bdi> · <bdi>{[s.place, s.countryCode && l.country(s.countryCode)].filter(Boolean).join(', ') || t('anyCountry')}</bdi> · <bdi>{dateTime(s.createdAt)}</bdi> · <bdi>{s.createdByName}</bdi> · {t('billedRequests')} : {s.requests}</p>
          <ErrorNote error={cancel.error ?? decide.error} />
          {s.errorCode && <p role="alert" className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">{t(`w_${s.errorCode}` as Key)}</p>}
          {s.alreadyKnown > 0 && <p className="mb-4 text-sm text-stone-600">{t('alreadyKnown')} : {s.alreadyKnown}</p>}
          <section className="card mb-5"><div className="border-b border-stone-200 px-4 py-3"><h2 className="font-medium">{t('usableFinds')} ({good.length})</h2><p className="mt-1 text-sm text-stone-600">{t('findsHelp')}</p></div>
            {can('crm:write') && pending.length > 0 && <div className="sticky top-0 z-10 flex flex-wrap items-center gap-3 border-b border-stone-200 bg-white px-4 py-3">
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-brand-700" checked={picked.length === pending.length} onChange={(e) => setPicked(e.target.checked ? pending.map((f: any) => f.id) : [])} />{t('selectAllFinds')}</label>
              <button className="btn" disabled={!picked.length || decide.isPending} onClick={() => decide.mutate('accept')}>{t('createLeads')} ({picked.length})</button><button className="btn-2" disabled={!picked.length || decide.isPending} onClick={() => decide.mutate('reject')}>{t('reject')}</button></div>}
            {decide.data && <p role="status" className="px-4 pt-3 text-sm font-medium text-brand-700">{t('leadsCreated')} : {decide.data.created} · {t('leadsMerged')} : {decide.data.merged} · {t('d_rejected')} : {decide.data.rejected}</p>}
            {good.length ? <ul className="divide-y divide-stone-200">{good.map((f: any) => (
              <li key={f.id} className="flex gap-3 p-4">{can('crm:write') && f.status === 'pending' && <input type="checkbox" className="mt-2.5 size-4 shrink-0 accent-brand-700" aria-label={`${t('choose')} : ${f.name}`} checked={picked.includes(f.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, f.id] : picked.filter((k) => k !== f.id))} />}
                <div className="min-w-0 flex-1">{f.status === 'pending' && can('crm:write') ? <input className="field max-w-md font-medium" aria-label={t('company')} maxLength={200} value={names[f.id] ?? f.name} onChange={(e) => setNames({ ...names, [f.id]: e.target.value })} /> : <p className="font-medium"><bdi>{f.name}</bdi></p>}
                  <p className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-sm">{f.emails.map((e: string) => <bdi key={e} dir="ltr" className="[overflow-wrap:anywhere]">{e}</bdi>)}{f.phones.map((p: string) => <bdi key={p} dir="ltr">{p}</bdi>)}</p>
                  <p className="mt-1 text-sm text-stone-600">{t('source')} : <ExternalLink href={f.sourceUrl} /></p>
                  {f.leadExists && <p className="mt-1 text-sm text-amber-900">{t('leadExists')}</p>}{f.optedOut && <p className="mt-1 text-sm font-medium text-red-800">{t('optedOut')}</p>}
                  {f.companyId && <p className="mt-1 text-sm text-amber-900">{t('alreadyIn')} : <Link className="underline" to={`/companies/${f.companyId}`}><bdi>{f.companyName}</bdi></Link></p>}
                  {f.status !== 'pending' && <p className="mt-1 text-sm text-stone-600">{f.leadId ? <Link className="text-brand-700 underline" to={`/leads/${f.leadId}`}>{t('openLead')}</Link> : t(f.status === 'rejected' ? 'd_rejected' : 'leadDeleted')}</p>}</div></li>))}</ul> : <p className="p-4 text-sm text-stone-500">{t(running ? 'loading' : 'none')}</p>}</section>
          {rest.length > 0 && <Section title={`${t('unusableFinds')} (${rest.length})`}>{s.source === 'maps' && <p className="mb-3 text-sm text-stone-600">{t('unusableHelp')}</p>}<ul className="divide-y divide-stone-100">{rest.map((f: any) => (
            <li key={f.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"><div className="min-w-0">{f.name && <p className="font-medium"><bdi>{f.name}</bdi></p>}{f.sourceUrl && <ExternalLink href={f.sourceUrl} />}<p className="text-stone-600">{t(`ur_${f.reason}` as Key)}</p></div>{f.onMaps && <PlaceCard searchId={s.id} find={f} />}</li>))}</ul></Section>}
        </>);
    }}</Load>
  );
}
