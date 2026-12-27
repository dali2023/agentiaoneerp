import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, qs, useCan, useGet, type Page } from '../api';
import { useT, type Key } from '../i18n';
import { DataTable, ErrorNote, ExternalLink, Field, Form, Header, Input, Load, Modal, Score, Section, Select, Textarea, useAction, useFilters, useLabels, Verified } from '../ui';

const ACTIVE = ['queued', 'running'];
const Status = ({ s }: { s: string }) => {
  const { t } = useT();
  const c = s === 'failed' ? 'text-red-700' : s === 'partial' ? 'text-amber-800' : s === 'success' ? 'text-brand-700' : 'text-stone-600';
  return <span className={`font-medium ${c}`}>{t(`ms_${s}` as Key)}</span>;
};
function AiNotice() {
  const { t } = useT();
  const { data } = useGet('/ai/status');
  return data && !data.configured ? <p role="status" className="mb-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950">{t('aiOff')}</p> : null;
}
const Checks = ({ legend, name, options, checked }: { legend: string; name: string; options: [string, string][]; checked?: boolean }) => (
  <fieldset><legend className="mb-1 text-sm font-medium">{legend}</legend><div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-stone-300 p-2">{options.map(([v, l]) => (
    <label key={v} className="flex items-center gap-2 text-sm"><input type="checkbox" name={name} value={v} defaultChecked={checked} className="size-4 accent-brand-700" />{l}</label>))}</div></fieldset>
);

function MissionForm({ onClose }: { onClose: () => void }) {
  const { t } = useT();
  const l = useLabels();
  const nav = useNavigate();
  const sources = useGet<any[]>('/data-sources');
  const status = useGet('/ai/status');
  const action = useAction((v: any) => api('POST', '/ai/research', v), (r) => nav(`/research/${r.taskId}`));
  const active = (sources.data ?? []).filter((s) => s.isActive);
  return (
    <Modal title={t('newMission')} onClose={onClose}>
      <form className="space-y-4" onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        action.mutate({
          objective: f.get('objective'), countries: f.getAll('countries'), sectors: f.getAll('sectors'), sourceIds: f.getAll('sourceIds'),
          keywords: String(f.get('keywords')).split(/[,،]/).map((k) => k.trim()).filter(Boolean), maxResults: Number(f.get('maxResults')), enrich: f.has('enrich'), useWebSearch: f.has('useWebSearch'),
        });
      }}>
        <Textarea label={t('objective')} name="objective" required minLength={10} maxLength={2000} placeholder={t('objectivePh')} />
        {active.length ? <Checks legend={t('chooseSources')} name="sourceIds" options={active.map((s) => [s.id, s.name])} checked /> : <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">{t('noSources')} <Link className="underline" to="/sources">{t('sources')}</Link></p>}
        <div className="grid gap-4 sm:grid-cols-2"><Checks legend={t('country')} name="countries" options={l.countries} /><Checks legend={t('sector')} name="sectors" options={l.sectors} /></div>
        <Input label={t('keywords')} name="keywords" />
        <Input label={t('maxResults')} name="maxResults" type="number" min={1} max={100} defaultValue={25} required />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="enrich" defaultChecked className="size-4 accent-brand-700" />{t('enrichOpt')}</label>
        {status.data?.webSearch && <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="useWebSearch" className="size-4 accent-brand-700" />{t('webOpt')}</label>}
        <ErrorNote error={action.error} />
        <div className="flex justify-end gap-2"><button type="button" className="btn-2" onClick={onClose}>{t('cancel')}</button><button className="btn" disabled={action.isPending || (!active.length && !status.data?.webSearch)}>{t('launch')}</button></div>
      </form>
    </Modal>
  );
}

export function MissionsPage() {
  const { t, dateTime } = useT();
  const f = useFilters();
  const [adding, setAdding] = useState(false);
  const status = useGet('/ai/status');
  const query = useGet<Page>(`/ai/tasks${qs(f.all)}`, true, (d) => !!d?.items.some((x: any) => ACTIVE.includes(x.status)));
  return (
    <>
      <Header title={t('research')}><button className="btn" disabled={!status.data?.configured} onClick={() => setAdding(true)}>{t('newMission')}</button></Header>
      <AiNotice />
      <Load query={query}>{(data) => <DataTable head={[t('objective'), t('status'), t('found'), t('pendingCount'), t('owner'), t('date')]} data={data} filters={f} row={(m) => (
        <tr key={m.id}><td className="max-w-md"><Link className="font-medium text-brand-700 hover:underline" to={`/research/${m.id}`}>{m.objective}</Link></td><td><Status s={m.status} /></td><td>{m.found}</td><td>{m.pending}</td><td>{m.createdByName}</td><td className="whitespace-nowrap">{dateTime(m.createdAt)}</td></tr>)} />}</Load>
      {adding && <MissionForm onClose={() => setAdding(false)} />}
    </>
  );
}

function Candidate({ c }: { c: any }) {
  const { t } = useT();
  const l = useLabels();
  const action = useAction((v: { decision: string; confirmDuplicate?: boolean }) => api('POST', `/ai/candidates/${c.id}/decision`, v));
  const dup = action.error instanceof ApiError && action.error.code === 'possible_duplicate' ? action.error.details.duplicates : null;
  return (
    <li className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0"><h3 className="font-medium">{c.name}</h3>
          <p className="text-sm text-stone-600">{[c.city, l.country(c.countryCode), c.sectorKey && l.sector(c.sectorKey)].filter(Boolean).join(' · ')}</p></div>
        <Score p={c} />
      </div>
      {c.duplicateOf && c.status === 'pending' && <p className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-950">{t(c.duplicateMatch === 'exact' ? 'alreadyIn' : 'similarTo')} : <Link className="underline" to={`/companies/${c.duplicateOf}`}>{c.duplicateName}</Link></p>}
      {c.description && <p className="mt-2 text-sm">{c.description}</p>}
      <p className="mt-2 flex flex-wrap gap-x-4 text-sm">{c.website && <ExternalLink href={c.website} />}<span className="text-stone-600">{t('source')} : <ExternalLink href={c.sourceUrl} /></span></p>
      {c.contacts.length > 0 && <ul className="mt-2 space-y-1 text-sm">{c.contacts.map((k: any) => <li key={k.fullName}><b className="font-medium">{k.fullName}</b>{k.jobTitle && ` · ${k.jobTitle}`}{k.email && <> · <bdi>{k.email}</bdi></>}{k.phone && <> · <bdi dir="ltr">{k.phone}</bdi></>}</li>)}</ul>}
      <details className="mt-2 text-sm"><summary className="cursor-pointer text-stone-600">{t(c.assessments.length ? 'whyScore' : 'excerptLabel')}</summary>
        <ul className="mt-2 space-y-2">{c.assessments.map((a: any) => <li key={a.criterion}><span className="font-medium">{t(`c_${a.criterion}` as Key)} : <bdi>{a.value} / 100</bdi></span> <Verified status={a.status} /><blockquote className="border-s-2 border-stone-300 ps-3 text-stone-600">{a.evidence}</blockquote></li>)}</ul>
        <blockquote className="mt-2 border-s-2 border-stone-300 ps-3 text-stone-600">{c.excerpt}</blockquote></details>
      {!dup && action.error && <div className="mt-2"><ErrorNote error={action.error} /></div>}
      {dup && <div role="alert" className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm"><p className="font-medium">{t('duplicateTitle')}</p><ul className="my-2">{dup.map((d: any) => <li key={d.id}><Link className="underline" to={`/companies/${d.id}`}>{d.name}</Link> · {t(`m_${d.match}` as Key)}</li>)}</ul><button className="btn-2" disabled={action.isPending} onClick={() => action.mutate({ decision: 'accept', confirmDuplicate: true })}>{t('createAnyway')}</button></div>}
      <div className="mt-3 flex gap-2 text-sm">{c.status === 'pending' ? <>
        <button className="btn" disabled={action.isPending} onClick={() => action.mutate({ decision: 'accept' })}>{t('accept')}</button><button className="btn-2" disabled={action.isPending} onClick={() => action.mutate({ decision: 'reject' })}>{t('reject')}</button></>
        : <><span className="text-stone-600">{t(`d_${c.status}` as Key)}</span>{c.prospectId && <Link className="text-brand-700 underline" to={`/prospects/${c.prospectId}`}>{t('openProspect')}</Link>}</>}</div>
    </li>
  );
}

function Event({ e }: { e: any }) {
  const { t } = useT();
  const d = e.data;
  const detail = e.type === 'planned' ? d.queries.join(' · ') : e.type === 'deduped' ? `${d.candidates} · ${d.duplicates} ${t('duplicatesWord')}` : d.count ?? '';
  return <li><span className={/refused|failed/.test(e.type) ? 'text-amber-800' : 'text-stone-600'}>{t(`e_${e.type}` as Key)}</span>{detail !== '' && <> : {detail}</>}{d.url && <> : <ExternalLink href={d.url} /></>}{d.reason && <span className="block text-xs text-stone-600">{t((e.type === 'page_failed' ? `w_${d.reason}` : `x_${d.reason}`) as Key)}</span>}
    {d.found !== undefined && <span className="block text-xs text-stone-600">{t('found')} : {d.found}{d.rejected > 0 && ` · ${d.rejected} ${t('discarded')}`}</span>}</li>;
}

export function MissionPage() {
  const { id } = useParams();
  const { t, dateTime, lang } = useT();
  const query = useGet(`/ai/tasks/${id}`, true, (d: any) => !d || ACTIVE.includes(d.status));
  const cancel = useAction(() => api('POST', `/ai/tasks/${id}/cancel`));
  return (
    <Load query={query}>{(m) => (
      <>
        <Header title={m.objective}>{ACTIVE.includes(m.status) && <button className="btn-2" disabled={cancel.isPending} onClick={() => cancel.mutate(undefined)}>{t('cancelMission')}</button>}</Header>
        <p role="status" className="mb-4 text-sm text-stone-600"><Status s={m.status} /> · {dateTime(m.createdAt)} · {m.createdByName} · <bdi>{m.usage.tokens.toLocaleString(lang)} {t('tokens')}</bdi>{m.usage.costUsd !== null && <> · <bdi dir="ltr">{m.usage.costUsd.toFixed(3)} USD</bdi></>}</p>
        <ErrorNote error={cancel.error} />
        {m.errorCode && <p role="alert" className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">{t(`w_${m.errorCode}` as Key)}</p>}
        {m.warnings.length > 0 && <ul className="mb-4 list-disc rounded-md bg-amber-50 py-2 pe-3 ps-8 text-sm text-amber-950">{m.warnings.map((w: string) => <li key={w}>{t(`w_${w}` as Key)}</li>)}</ul>}
        <div className="grid items-start gap-5 lg:grid-cols-[2fr_1fr]">
          <section className="card"><div className="border-b border-stone-200 px-4 py-3"><h2 className="font-medium">{t('proposals')} ({m.candidates.length})</h2><p className="mt-1 text-sm text-stone-600">{t('proposalsHelp')}</p></div>
            {m.candidates.length ? <ul className="divide-y divide-stone-200">{m.candidates.map((c: any) => <Candidate key={c.id} c={c} />)}</ul> : <p className="p-4 text-sm text-stone-500">{t(ACTIVE.includes(m.status) ? 'loading' : 'none')}</p>}</section>
          <Section title={t('steps')}>{m.events.length ? <ol className="space-y-2.5 text-sm">{m.events.map((e: any) => <Event key={e.id} e={e} />)}</ol> : <p className="text-sm text-stone-500">{t(ACTIVE.includes(m.status) ? 'loading' : 'none')}</p>}</Section>
        </div>
      </>)}</Load>
  );
}

export function SourcesPage() {
  const { t, dateTime, lang } = useT();
  const l = useLabels();
  const can = useCan();
  const [adding, setAdding] = useState(false);
  const query = useGet<any[]>('/data-sources');
  const status = useGet('/ai/status');
  const add = useAction((v: any) => api('POST', '/data-sources', v), () => setAdding(false));
  const update = useAction(({ id, ...b }: any) => api('PATCH', `/data-sources/${id}`, b));
  const save = useAction((v: any) => api('PUT', '/ai/settings', { businessProfile: v.businessProfile, monthlyTokenLimit: Number(v.monthlyTokenLimit) }));
  return (
    <>
      <Header title={t('sources')}>{can('ai:manage') && <button className="btn" onClick={() => setAdding(true)}>{t('newSource')}</button>}</Header>
      <AiNotice />
      <ErrorNote error={update.error} />
      <div className="card mb-5 overflow-x-auto"><Load query={query}>{(rows) => rows.length ? (
        <table className="w-full"><thead className="border-b border-stone-200"><tr>{[t('name'), t('country'), t('lastCheck'), t('action')].map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
          <tbody className="divide-y divide-stone-100">{rows.map((s) => <tr key={s.id}><td><b className="font-medium">{s.name}</b><br /><ExternalLink href={s.url} /></td><td>{l.country(s.countryCode)}</td>
            <td>{s.lastCheckedAt && <>{dateTime(s.lastCheckedAt)}<br /><span className={s.lastStatus === 'ok' ? 'text-brand-700' : 'text-amber-800'}>{t(`x_${s.lastStatus}` as Key)}</span></>}</td>
            <td><button className="btn-2" disabled={update.isPending} onClick={() => update.mutate({ id: s.id, isActive: !s.isActive })}>{t(s.isActive ? 'deactivate' : 'activate')}</button></td></tr>)}</tbody></table>) : <p className="p-6 text-sm text-stone-500">{t('none')}</p>}</Load></div>
      <Section title={t('aiSettings')}><Load query={status}>{(s) => (
        <div className="max-w-2xl space-y-4"><p className="text-sm">{t('usageMonth')} : <bdi>{s.usage.tokens.toLocaleString(lang)} / {s.monthlyTokenLimit.toLocaleString(lang)} {t('tokens')}</bdi>{s.usage.costUsd !== null && <> · <bdi dir="ltr">{s.usage.costUsd.toFixed(2)} USD</bdi></>}</p>
          <Form action={save} onSubmit={save.mutate}>
            <Field label={t('profile')}>{(id) => <textarea id={id} name="businessProfile" rows={5} maxLength={4000} className="field" defaultValue={s.businessProfile ?? ''} />}</Field>
            <Input label={t('monthlyLimit')} name="monthlyTokenLimit" type="number" min={0} step={1} required defaultValue={s.monthlyTokenLimit} />
            {save.isSuccess && <p role="status" className="text-sm text-brand-700">{t('saved')}</p>}
          </Form></div>)}</Load></Section>
      {adding && <Modal title={t('newSource')} onClose={() => setAdding(false)}><p className="mb-4 text-sm text-stone-600">{t('sourceHelp')}</p><Form action={add} onCancel={() => setAdding(false)} onSubmit={add.mutate}>
        <Input label={t('name')} name="name" required minLength={2} /><Input label={t('address')} name="url" type="url" required placeholder="https://" /><Select label={t('country')} name="countryCode" empty={t('unknown')} options={l.countries} /></Form></Modal>}
    </>
  );
}
