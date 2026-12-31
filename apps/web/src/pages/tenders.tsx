import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, download, qs, useCan, useGet, type Page } from '../api';
import { useT, type Key } from '../i18n';
import { DataTable, ErrorNote, ExternalLink, Field, Form, Header, Input, Load, Modal, Note, Score, SearchBox, Section, Select, Tabs, Textarea, useAction, useFilters, useLabels } from '../ui';

const KINDS = ['lot', 'administrative', 'technical', 'reference', 'qualification', 'guarantee', 'obligation', 'document'] as const;
const CHECKS = ['unverified', 'met', 'missing', 'not_applicable'] as const;
const NEXT: Record<string, string[]> = { new: ['go', 'no_go'], go: ['submitted', 'no_go', 'new'], no_go: ['new'], submitted: ['won', 'lost', 'go'], won: ['submitted'], lost: ['submitted'] };
const TONE: Record<string, string> = { new: 'text-amber-800', go: 'text-brand-700', submitted: 'text-brand-700', won: 'text-brand-700', lost: 'text-red-700', no_go: 'text-stone-500' };
const Status = ({ s }: { s: string }) => { const { t } = useT(); return <span className={`font-medium ${TONE[s]}`}>{t(`tn_${s}` as Key)}</span>; };
const daysTo = (on: string) => { const n = new Date(); return Math.round((Date.parse(on) - Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())) / 864e5); };

function Deadline({ x }: { x: any }) {
  const { t, date } = useT();
  if (!x.deadlineOn) return <span className="text-amber-800">{t('noDeadline')}</span>;
  const d = daysTo(x.deadlineOn), open = ['new', 'go'].includes(x.status);
  return <span className="whitespace-nowrap"><bdi>{date(x.deadlineOn)}</bdi>{x.deadlineTime && <> <bdi dir="ltr">{x.deadlineTime}</bdi></>}{open && <span className={`block text-xs ${d <= 7 ? 'font-medium text-red-700' : 'text-stone-500'}`}>{d < 0 ? t('passed') : d === 0 ? t('today_') : <>{d} {t('daysLeft')}</>}</span>}</span>;
}

function TenderFields({ x }: { x?: any }) {
  const { t } = useT();
  const l = useLabels();
  return (
    <>
      <Input label={t('title')} name="title" required minLength={3} maxLength={500} defaultValue={x?.title} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('buyer')} name="buyer" maxLength={255} defaultValue={x?.buyer ?? ''} /><Input label={t('refNumber')} name="reference" maxLength={120} defaultValue={x?.reference ?? ''} />
        <Input label={t('deadline')} name="deadlineOn" type="date" defaultValue={x?.deadlineOn ?? ''} /><Input label={t('deadlineTime')} name="deadlineTime" type="time" defaultValue={x?.deadlineTime ?? ''} />
        <Select label={t('country')} name="countryCode" empty={t('unknown')} options={l.countries} defaultValue={x?.countryCode ?? ''} key={l.countries.length} />
      </div>
      {!x && <Input label={`${t('tenderUrl')} (${t('optional')})`} help={t('tenderUrlHelp')} name="url" type="url" placeholder="https://" />}
    </>
  );
}

export function TendersPage() {
  const { t } = useT();
  const l = useLabels();
  const can = useCan();
  const nav = useNavigate();
  const f = useFilters();
  const tab = f.get('tab') || 'new';
  const [adding, setAdding] = useState(false);
  const query = useGet<Page>(`/tenders${qs({ status: tab === 'all' ? '' : tab, q: f.get('q'), page: f.get('page') })}`);
  const add = useAction((v: any) => api('POST', '/tenders', v), (r) => nav(`/tenders/${r.id}`));
  return (
    <>
      <Header title={t('tenders')}>{can('ai:manage') && <Link className="btn-2" to="/watch">{t('watches')}</Link>}{can('tenders:write') && <button className="btn" onClick={() => setAdding(true)}>{t('newTender')}</button>}</Header>
      <Tabs value={tab} onChange={(v) => f.set('tab', v)} options={[['new', t('tn_new')], ['followed', t('tabFollowed')], ['closed', t('tabClosed')], ['all', t('all')]]} />
      <div className="mb-4 max-w-sm"><SearchBox filters={f} /></div>
      <Load query={query}>{(d) => <DataTable head={[t('title'), t('buyer'), t('country'), t('deadline'), t('score'), t('status')]} data={d} filters={f} row={(x) => (
        <tr key={x.id}><td><Link className="font-medium text-brand-700 hover:underline" to={`/tenders/${x.id}`}><bdi>{x.title}</bdi></Link>{x.reference && <span className="block text-xs text-stone-500"><bdi>{x.reference}</bdi></span>}</td><td><bdi>{x.buyer ?? t('unknown')}</bdi></td><td>{l.country(x.countryCode)}</td>
          <td><Deadline x={x} /></td><td>{['queued', 'running'].includes(x.analysisStatus) ? t('running') : <Score p={{ score: x.score, grade: x.grade }} />}</td><td><Status s={x.status} /></td></tr>)} />}</Load>
      {adding && <Modal title={t('newTender')} onClose={() => setAdding(false)}><Form action={add} onCancel={() => setAdding(false)} onSubmit={add.mutate}><TenderFields /></Form></Modal>}
    </>
  );
}

function Documents({ x, busy }: { x: any; busy: boolean }) {
  const { t } = useT();
  const write = useCan()('tenders:write');
  const input = useRef<HTMLInputElement>(null);
  const add = useAction((file: File) => { const b = new FormData(); b.set('file', file); return api('POST', `/tenders/${x.id}/documents`, b); });
  const remove = useAction((id: string) => api('DELETE', `/tenders/${x.id}/documents/${id}`));
  const get = useAction((d: any) => download(`/tenders/${x.id}/documents/${d.id}/file`, d.fileName));
  return (
    <Section title={t('documents')}>
      {x.documents.length ? <ul className="mb-3 space-y-3 text-sm">{x.documents.map((d: any) => (
        <li key={d.id}><p className="break-words font-medium"><bdi>{d.fileName}</bdi></p>
          <p className="text-xs text-stone-500">{t(`do_${d.status}` as Key)}{d.origin === 'notice' && <> · {t('webPage')}</>}{d.pageCount && <> · {t('pagesWord')} : {d.pageCount}</>}{d.ocrPages > 0 && <> · {t('ocrPages')} : {d.ocrPages}</>}</p>
          {d.errorCode && <p className="text-xs text-red-700">{t(`x_${d.errorCode}` as Key)}</p>}
          <p className="flex flex-wrap gap-3 text-xs">{d.downloadable && <button className="text-brand-700 hover:underline" onClick={() => get.mutate(d)}>{t('download')}</button>}{!d.downloadable && d.url && <ExternalLink href={d.url} />}
            {write && !busy && <button className="text-stone-600 hover:underline" onClick={() => { if (confirm(t('confirmDelete'))) remove.mutate(d.id); }}>{t('delete')}</button>}</p></li>))}</ul> : <p className="mb-3 text-sm text-stone-500">{t('none')}</p>}
      <ErrorNote error={add.error ?? remove.error ?? get.error} />
      {write && <><input ref={input} type="file" accept=".pdf,.docx" className="sr-only" aria-label={t('addDocument')} tabIndex={-1} onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) add.mutate(file); }} />
        <button className="btn-2 mt-1" disabled={add.isPending || busy} onClick={() => input.current?.click()}>{t('addDocument')}</button></>}
    </Section>
  );
}

function Requirement({ x, r }: { x: any; r: any }) {
  const { t } = useT();
  const l = useLabels();
  const write = useCan()('tenders:write');
  const [note, setNote] = useState(r.note ?? '');
  const save = useAction((b: any) => api('PATCH', `/tenders/${x.id}/requirements/${r.id}`, b));
  const tone = r.status === 'missing' ? 'border-red-600' : r.status === 'met' ? 'border-brand-600' : r.status === 'unverified' ? 'border-amber-500' : 'border-stone-300';
  return (
    <li className={`border-s-4 ps-3 ${tone}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 text-sm font-medium"><bdi>{r.label}</bdi>{r.mandatory && <span className="ms-2 whitespace-nowrap text-xs font-normal text-red-700">{t('mandatory')}</span>}</p>
        {write ? <select aria-label={`${t('status')} : ${r.label}`} className="field w-auto py-1 text-sm" value={r.status} disabled={save.isPending} onChange={(e) => save.mutate({ status: e.target.value })}>{l.options('rq', CHECKS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select> : <span className="text-sm">{t(`rq_${r.status}` as Key)}</span>}
      </div>
      {r.quote && <blockquote className="mt-1 text-sm text-stone-600"><bdi>« {r.quote} »</bdi></blockquote>}
      {(r.fileName || r.checkedName) && <p className="mt-0.5 text-xs text-stone-500">{r.fileName && <bdi>{r.fileName}</bdi>}{r.page && <> · {t('pageWord')} {r.page}</>}{r.ocr && <span className="text-amber-800"> · {t('scannedCheck')}</span>}{r.checkedName && r.status !== 'unverified' && <> · <bdi>{r.checkedName}</bdi></>}</p>}
      {r.hint && <p className="mt-1 text-xs text-stone-600">{t('hintLabel')} <bdi>« {r.hint} »</bdi></p>}
      {write ? <input aria-label={`${t('note')} : ${r.label}`} placeholder={t('note')} className="field mt-2 py-1 text-sm" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} onBlur={() => { if (note !== (r.note ?? '')) save.mutate({ note: note || null }); }} /> : r.note && <p className="mt-1 text-sm"><bdi>{r.note}</bdi></p>}
      <ErrorNote error={save.error} />
    </li>
  );
}

function Requirements({ x }: { x: any }) {
  const { t } = useT();
  const l = useLabels();
  const write = useCan()('tenders:write');
  const [adding, setAdding] = useState(false);
  const add = useAction((v: any) => api('POST', `/tenders/${x.id}/requirements`, { kind: v.kind, label: v.label, mandatory: v.mandatory === 'on' }), () => setAdding(false));
  const groups = KINDS.map((k) => [k, x.requirements.filter((r: any) => r.kind === k)] as const).filter(([, rs]) => rs.length);
  return (
    <Section title={`${t('requirements')} (${x.requirements.length})`} action={write && <button className="btn-2" onClick={() => setAdding(true)}>{t('addRequirement')}</button>}>
      {groups.length ? <div className="space-y-6">{groups.map(([k, rs]) => <div key={k}><h3 className="mb-3 text-sm font-semibold text-stone-700">{t(`kd_${k}` as Key)}</h3><ul className="space-y-4">{rs.map((r: any) => <Requirement key={r.id} x={x} r={r} />)}</ul></div>)}</div> : <p className="text-sm text-stone-500">{t('none')}</p>}
      {adding && <Modal title={t('addRequirement')} onClose={() => setAdding(false)}><Form action={add} onCancel={() => setAdding(false)} onSubmit={add.mutate}>
        <Select label={t('type')} name="kind" options={l.options('kd', KINDS)} /><Input label={t('description')} name="label" required minLength={3} maxLength={500} /><label className="flex items-center gap-2 text-sm"><input type="checkbox" name="mandatory" className="size-4 accent-brand-700" />{t('mandatory')}</label></Form></Modal>}
    </Section>
  );
}

function Decision({ x }: { x: any }) {
  const { t, dateTime } = useT();
  const can = useCan();
  const [to, setTo] = useState<string | null>(null);
  const decide = useAction((v: any) => api('POST', `/tenders/${x.id}/decision`, { to, reason: v.reason }), () => setTo(null));
  const count = (s: string) => x.requirements.filter((r: any) => r.status === s).length;
  const name = (k: string) => t((k === 'go' && x.status === 'submitted' ? 'do_back' : `do_${k}`) as Key);
  const open = count('unverified') + count('missing');
  return (
    <Section title={t('decision')}>
      <p className="text-sm"><Status s={x.status} /></p>
      {open > 0 && ['new', 'go'].includes(x.status) && <p className="mt-1 text-sm text-amber-800">{t('openChecks')} : {count('unverified')} · {t('openMissing')} : {count('missing')}</p>}
      <p className="mt-1 text-xs text-stone-500">{t('decisionHelp')}</p>
      {can('tenders:decide') && <div className="mt-3 flex flex-wrap gap-2">{NEXT[x.status]!.map((k, i) => <button key={k} className={i === 0 && x.status !== 'no_go' && !['won', 'lost'].includes(x.status) ? 'btn' : 'btn-2'} onClick={() => { decide.reset(); setTo(k); }}>{name(k)}</button>)}</div>}
      {x.decisions.length > 0 && <ul className="mt-4 space-y-2 border-t border-stone-200 pt-3 text-sm">{x.decisions.map((d: any) => <li key={d.id}><Status s={d.toStatus} /> <span className="text-xs text-stone-500"><bdi>{d.decidedName}</bdi> · <bdi>{dateTime(d.createdAt)}</bdi></span>{d.reason && <p><bdi>{d.reason}</bdi></p>}</li>)}</ul>}
      {to && <Modal title={name(to)} onClose={() => setTo(null)}><Form action={decide} submit={name(to)} onCancel={() => setTo(null)} onSubmit={decide.mutate}>
        {to === 'go' && open > 0 && <Note>{t('openChecks')} : {count('unverified')} · {t('openMissing')} : {count('missing')}</Note>}
        <Textarea label={['no_go', 'lost'].includes(to) ? t('reason') : `${t('reason')} (${t('optional')})`} name="reason" required={['no_go', 'lost'].includes(to)} maxLength={2000} /></Form></Modal>}
    </Section>
  );
}

export function TenderPage() {
  const { t, date } = useT();
  const l = useLabels();
  const can = useCan();
  const { id } = useParams();
  const [editing, setEditing] = useState(false);
  const isBusy = (x: any) => ['queued', 'running'].includes(x?.analysisStatus);
  const query = useGet(`/tenders/${id}`, true, isBusy);
  const analyze = useAction(() => api('POST', `/tenders/${id}/analyze`));
  const edit = useAction((v: any) => api('PATCH', `/tenders/${id}`, v), () => setEditing(false));
  return (
    <Load query={query}>{(x) => {
      const busy = isBusy(x);
      return (
        <>
          <Header title={<bdi>{x.title}</bdi>}>{can('tenders:write') && <><button className="btn-2" onClick={() => setEditing(true)}>{t('edit')}</button><button className={x.analyzedAt ? 'btn-2' : 'btn'} disabled={busy || analyze.isPending} onClick={() => analyze.mutate(undefined)}>{t(x.analyzedAt ? 'analyzeAgain' : 'analyze')}</button></>}</Header>
          <ErrorNote error={analyze.error} />
          {busy && <Note>{t('analyzing')}</Note>}
          {x.analysisStatus === 'failed' && <div role="alert" className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900"><b className="font-medium">{t('analysisFailed')} : </b>{t(`w_${x.analysisError}` as Key)}</div>}
          {!busy && x.analysisWarnings.length > 0 && <Note><ul className="space-y-0.5">{x.analysisWarnings.map((w: string) => <li key={w}>{t(`wt_${w}` as Key)}</li>)}</ul></Note>}
          <div className="grid items-start gap-5 lg:grid-cols-[2fr_1fr]">
            <div className="min-w-0 space-y-5">
              <Section title={t('summary')}>{x.summary ? <p className="whitespace-pre-line text-sm"><bdi>{x.summary}</bdi></p> : <p className="text-sm text-stone-600">{x.description && <><bdi>{x.description}</bdi><br /></>}{t('notAnalyzed')}</p>}</Section>
              <Requirements x={x} />
            </div>
            <div className="min-w-0 space-y-5">
              <Decision x={x} />
              <Section title={t('information')}><dl className="space-y-3 text-sm">
                <div><dt className="text-stone-500">{t('deadline')}</dt><dd><Deadline x={x} />{x.deadlineOn && <p className="mt-1 text-xs text-stone-500">{x.deadlineTime && <>{t('buyerTime')} · </>}{x.deadlineQuote ? <>{t('dateQuoted')} : <bdi>« {x.deadlineQuote} »</bdi></> : t('dateTyped')}</p>}</dd></div>
                {([['buyer', x.buyer], ['refNumber', x.reference], ['country', x.countryCode && l.country(x.countryCode)], ['publishedOn', x.publishedOn && date(x.publishedOn)], ['owner', x.assignedName ?? t('unassigned')], ['watches', x.ruleName]] as [Key, string | null][]).filter(([, v]) => v).map(([k, v]) => <div key={k}><dt className="text-stone-500">{t(k)}</dt><dd><bdi>{v}</bdi></dd></div>)}
                {x.url && <div><dt className="text-stone-500">{t('source')}</dt><dd><ExternalLink href={x.url} /></dd></div>}</dl></Section>
              <Documents x={x} busy={busy} />
              {x.breakdown && <Section title={t('fitScore')}><Score p={x} /><p className="mt-1 text-xs text-stone-500">{t('fitHelp')}</p>
                <ul className="mt-3 space-y-3 text-sm">{x.breakdown.filter((b: any) => b.value !== null).map((b: any) => <li key={b.criterion}><p className="flex justify-between gap-2 font-medium"><span>{t(`tc_${b.criterion}` as Key)}</span><bdi dir="ltr" className="tabular-nums">{Math.round(b.points)} / {b.weight}</bdi></p><p className="text-xs text-stone-600"><bdi>{b.evidence}</bdi></p></li>)}</ul>
                {x.missing.length > 0 && <p className="mt-3 text-xs text-amber-800">{t('missingInProfile')} {x.missing.map((m: string) => t(`tc_${m}` as Key)).join(', ')}</p>}</Section>}
            </div>
          </div>
          {editing && <Modal title={t('edit')} onClose={() => setEditing(false)}><Form action={edit} onCancel={() => setEditing(false)} onSubmit={edit.mutate}><TenderFields x={x} /></Form></Modal>}
        </>);
    }}</Load>
  );
}

function RuleForm({ rule, onClose }: { rule?: any; onClose: () => void }) {
  const { t } = useT();
  const l = useLabels();
  const sources = useGet<any[]>('/data-sources');
  const [picked, setPicked] = useState<string[]>(rule?.sourceIds ?? []);
  const [countries, setCountries] = useState<string[]>(rule?.countries ?? []);
  const save = useAction((v: any) => api(rule ? 'PATCH' : 'POST', `/monitoring/rules${rule ? `/${rule.id}` : ''}`, {
    name: v.name, frequencyHours: Number(v.frequencyHours), keywords: (v.keywords ?? '').split(/[,،\n]/).map((k: string) => k.trim()).filter(Boolean), sourceIds: picked, countries }), onClose);
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  return (
    <Modal title={t(rule ? 'edit' : 'newWatch')} onClose={onClose}><Load query={sources}>{(all) => {
      const active = all.filter((s) => s.isActive);
      if (!active.length) return <p className="text-sm">{t('addSourceFirst')} <Link className="text-brand-700 underline" to="/sources">{t('sources')}</Link></p>;
      return (
        <Form action={save} onCancel={onClose} onSubmit={save.mutate}>
          <Input label={t('name')} name="name" required minLength={2} maxLength={200} defaultValue={rule?.name} />
          <fieldset><legend className="mb-1 text-sm font-medium">{t('chooseSources')}</legend>{active.map((s) => <label key={s.id} className="flex items-center gap-2 py-0.5 text-sm"><input type="checkbox" className="size-4 accent-brand-700" checked={picked.includes(s.id)} onChange={() => setPicked(toggle(picked, s.id))} />{s.name}</label>)}</fieldset>
          <Input label={t('keywords')} name="keywords" defaultValue={rule?.keywords.join(', ')} />
          <Field label={`${t('country')} (${t('optional')})`}>{(id) => <select id={id} className="field" value="" onChange={(e) => { if (e.target.value) setCountries(toggle(countries, e.target.value)); }}><option value="">{t('add')}</option>{l.countries.filter(([c]) => !countries.includes(c)).map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select>}</Field>
          {countries.length > 0 && <p className="flex flex-wrap gap-2">{countries.map((c) => <button type="button" key={c} aria-label={`${t('delete')} : ${l.country(c)}`} className="rounded bg-stone-100 px-2 py-1 text-sm" onClick={() => setCountries(toggle(countries, c))}>{l.country(c)} ×</button>)}</p>}
          <Select label={t('frequency')} name="frequencyHours" options={l.options('fq', ['6', '12', '24', '72', '168'])} defaultValue={String(rule?.frequencyHours ?? 24)} />
        </Form>);
    }}</Load></Modal>
  );
}

export function WatchPage() {
  const { t, dateTime } = useT();
  const l = useLabels();
  const [form, setForm] = useState<any>(null);
  const query = useGet<any[]>('/monitoring/rules', true, (d) => !!d?.some((r) => r.status !== 'idle'));
  const run = useAction((id: string) => api('POST', `/monitoring/rules/${id}/run`));
  const update = useAction(({ id, ...b }: any) => api('PATCH', `/monitoring/rules/${id}`, b));
  const remove = useAction((id: string) => api('DELETE', `/monitoring/rules/${id}`));
  return (
    <>
      <Header title={t('watches')}><button className="btn" onClick={() => setForm({})}>{t('newWatch')}</button></Header>
      <p className="mb-4 max-w-prose text-sm text-stone-600">{t('watchHelp')}</p>
      <ErrorNote error={run.error ?? update.error ?? remove.error} />
      <Load query={query}>{(rules) => (rules.length ? <ul className="space-y-4">{rules.map((r) => {
        const busy = r.status !== 'idle', res = r.lastResult;
        return (
          <li key={r.id} className="card p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0"><h2 className="font-medium"><bdi>{r.name}</bdi></h2><p className="text-sm text-stone-600">{t(`fq_${r.frequencyHours}` as Key)}{r.keywords.length > 0 && <> · <bdi>{r.keywords.join(', ')}</bdi></>}{r.countries.length > 0 && <> · {r.countries.map(l.country).join(', ')}</>}</p></div>
              <div className="flex flex-wrap gap-2"><button className="btn" disabled={busy || run.isPending} onClick={() => run.mutate(r.id)}>{t(busy ? 'running' : 'runNow')}</button><button className="btn-2" onClick={() => setForm(r)}>{t('edit')}</button><button className="btn-2" onClick={() => update.mutate({ id: r.id, isActive: !r.isActive })}>{t(r.isActive ? 'deactivate' : 'activate')}</button><button className="btn-2" disabled={busy} onClick={() => { if (confirm(t('confirmDelete'))) remove.mutate(r.id); }}>{t('delete')}</button></div>
            </div>
            <p className="mt-3 text-sm">{t('lastRun')} : {r.lastRunAt ? <bdi>{dateTime(r.lastRunAt)}</bdi> : t('never')}{res && !r.lastError && <> · {(['created', 'expired', 'duplicates', 'failed', 'remaining'] as const).filter((k) => k === 'created' || res[k] > 0).map((k) => `${t(`wr_${k}`)} : ${res[k]}`).join(' · ')}</>}</p>
            {r.lastError && <p className="text-sm text-red-700">{t(`w_${r.lastError}` as Key)}</p>}
            <p className="text-sm text-stone-600">{r.isActive ? <>{t('nextRun')} : <bdi>{dateTime(r.nextRunAt)}</bdi></> : t('inactive')}</p>
          </li>);
      })}</ul> : <p className="card p-6 text-sm text-stone-500">{t('none')}</p>)}</Load>
      {form && <RuleForm rule={form.id ? form : undefined} onClose={() => setForm(null)} />}
    </>
  );
}

export function NotificationsPage() {
  const { t, date, dateTime } = useT();
  const f = useFilters();
  const query = useGet<Page & { unread: number }>(`/notifications${qs({ page: f.get('page') })}`);
  const read = useAction(() => api('POST', '/notifications/read'));
  return (
    <>
      <Header title={t('notifications')}>{!!query.data?.unread && <button className="btn-2" onClick={() => read.mutate(undefined)}>{t('markRead')}</button>}</Header>
      <Load query={query}>{(d) => <DataTable head={[t('type'), t('title'), t('date')]} data={d} filters={f} row={(n) => (
        <tr key={n.id} className={n.readAt ? 'text-stone-500' : 'font-medium'}><td>{t(`nt_${n.type}` as Key)}</td><td><Link className="text-brand-700 hover:underline" to={n.type === 'approvals' ? '/approvals' : n.type === 'mailbox_error' ? '/email' : n.data.runId ? `/reports/runs/${n.data.runId}` : n.data.messageId ? `/messages/${n.data.messageId}` : n.data.leadId ? `/leads/${n.data.leadId}` : `/tenders/${n.data.tenderId}`}><bdi>{n.data.title ?? t(n.type === 'mailbox_error' ? 'mailbox' : 'approvals')}</bdi></Link>{n.data.deadlineOn && <span className="block text-xs font-normal text-stone-500">{t('deadline')} : <bdi>{date(n.data.deadlineOn)}</bdi></span>}</td><td className="whitespace-nowrap font-normal">{dateTime(n.createdAt)}</td></tr>)} />}</Load>
    </>
  );
}
