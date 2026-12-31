import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, qs, useCan, useGet, useSession, type Page } from '../api';
import { useT, type Key } from '../i18n';
import { readCsv } from '../csv';
import { LeadSearches } from './lead-search';
import { MessageForm, MessageStatus } from './messages';
import { LeadSequence, Sequences, StartSequence } from './sequences';
import { DataTable, ErrorNote, ExternalLink, Field, Form, Header, Input, Load, Modal, SearchBox, Section, Select, Tabs, Textarea, useAction, useFilters, useLabels } from '../ui';

const CHANNELS = ['website', 'ads', 'social', 'trade_show', 'referral', 'phone', 'partner', 'search', 'other'];
const SIGNALS = ['professional_email', 'free_email', 'phone', 'company', 'message', 'referral', 'resubmitted', 'replied', 'call', 'meeting', 'no_answer', 'not_interested'];
const STATUS = ['open', 'new', 'contacted', 'converted', 'disqualified'];
const isOpen = (l: any) => l.status === 'new' || l.status === 'contacted';
const useTeam = () => { const can = useCan(); return useGet<Page>('/users?pageSize=100', can('crm:assign') && can('users:read')).data?.items ?? []; };
const people = (team: any[], keep?: string | null) => team.filter((u) => u.isActive || u.id === keep).map((u): [string, string] => [u.id, u.fullName]);
const useCheckLabel = () => { const { t } = useT(); return (c: any) => c.label ?? t(`lk_${c.key}` as Key) ?? c.key; };

function Waiting({ l, hours }: { l: any; hours: number }) {
  const { t } = useT();
  if (l.status !== 'new' || l.firstResponseAt || l.channel === 'search') return <>{t(`ls_${l.status}` as Key)}</>;
  const h = Math.floor((Date.now() - new Date(l.createdAt).getTime()) / 3_600_000);
  return <span className={h >= hours ? 'font-medium text-red-700' : ''}>{t(h >= hours ? 'leadLate' : 'ls_new')}<span className="block text-xs font-normal">{h >= 48 ? `${Math.floor(h / 24)} ${t('daysShort')}` : `${h} ${t('hoursShort')}`}</span></span>;
}

function LeadFields({ l }: { l?: any }) {
  const { t } = useT();
  const lb = useLabels();
  return (
    <>
      <Input label={t('leadName')} name="fullName" required minLength={2} maxLength={200} defaultValue={l?.fullName} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('email')} name="email" type="email" defaultValue={l?.email} /><Input label={t('phone')} name="phone" type="tel" dir="ltr" defaultValue={l?.phone} />
        <Input label={t('company')} name="companyName" maxLength={255} defaultValue={l?.companyName} /><Input label={t('jobTitle')} name="jobTitle" maxLength={200} defaultValue={l?.jobTitle} />
        <Select label={t('channel')} name="channel" options={lb.options('ch', CHANNELS)} defaultValue={l?.channel ?? 'phone'} /><Select label={t('country')} name="countryCode" empty={t('unknown')} options={lb.countries} defaultValue={l?.countryCode ?? ''} />
      </div>
      <Textarea label={t('leadNeed')} name="message" maxLength={5000} defaultValue={l?.message} />
    </>
  );
}

const FIELDS = ['fullName', 'companyName', 'jobTitle', 'email', 'phone', 'countryCode', 'message'] as const;
const GUESS: Record<string, RegExp> = {
  fullName: /^(nom complet|nom et prenom|nom|contact|name|full ?name|الاسم)/, companyName: /(entreprise|societe|company|organi[sz]ation|المؤسسة|الشركة)/, jobTitle: /(fonction|poste|titre|job|title|الوظيفة)/,
  email: /(e-?mail|courriel|البريد)/, phone: /(tel|phone|mobile|gsm|portable|الهاتف)/, countryCode: /(pays|country|البلد)/, message: /(message|besoin|note|comment|remarque|need|الحاجة)/,
};
const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const MAX_ROWS = 2000, BATCH = 200;

function ImportForm({ onClose }: { onClose: () => void }) {
  const { t } = useT();
  const lb = useLabels();
  const [table, setTable] = useState<string[][] | null>(null);
  const [map, setMap] = useState<Record<string, string>>({});
  const [bad, setBad] = useState<Key | null>(null);
  const [result, setResult] = useState<any>(null);
  const countries = useGet<any>('/reference').data?.countries ?? [];
  const pick = async (file?: File) => {
    setBad(null); setTable(null);
    if (!file) return;
    const rows = readCsv(await file.arrayBuffer());
    if (rows.length < 2) return setBad('importEmpty');
    if (rows.length > MAX_ROWS + 1) return setBad('importTooMany');
    const used = new Set<number>();
    setMap(Object.fromEntries(FIELDS.map((f) => { const i = rows[0]!.findIndex((h, n) => !used.has(n) && GUESS[f]!.test(plain(h))); if (i >= 0) used.add(i); return [f, i < 0 ? '' : String(i)]; })));
    setTable(rows);
  };
  const save = useAction(async (v: any) => {
    const code = (x: string) => countries.find((c: any) => [c.code, c.nameFr, c.nameAr, c.nameEn].some((n) => plain(n) === plain(x)))?.code ?? null;
    const rows = table!.slice(1).map((r) => Object.fromEntries(FIELDS.flatMap((f) => { const x = map[f] ? r[Number(map[f])]?.trim() : ''; return x ? [[f, f === 'countryCode' ? code(x) : x]] : []; })));
    const sum = { created: 0, merged: 0, rejected: [] as { row: number; message: string }[] };
    for (let i = 0; i < rows.length; i += BATCH) {
      const r = await api('POST', '/leads/import', { channel: v.channel, rows: rows.slice(i, i + BATCH) });
      sum.created += r.created; sum.merged += r.merged; sum.rejected.push(...r.rejected.map((x: any) => ({ ...x, row: x.row + i + 1 }))); // + 1 : ligne d'en-tête
    }
    return sum;
  }, setResult);
  if (result) return (
    <Modal title={t('importLeads')} onClose={onClose}>
      <p className="text-sm">{t('importCreated')} : {result.created} · {t('importMerged')} : {result.merged} · {t('importRejected')} : {result.rejected.length}</p>
      {result.rejected.length > 0 && <ul className="mt-3 max-h-60 space-y-1 overflow-y-auto text-sm">{result.rejected.map((r: any) => <li key={r.row}>{t('row')} {r.row} : <bdi>{r.message}</bdi></li>)}</ul>}
      <div className="mt-4 flex justify-end"><button className="btn" onClick={onClose}>{t('close')}</button></div>
    </Modal>);
  return (
    <Modal title={t('importLeads')} onClose={onClose}>
      <Field label={t('csvFile')} help={t('csvHelp')}>{(id) => <input id={id} type="file" accept=".csv,text/csv,text/plain" className="field" onChange={(e) => void pick(e.target.files?.[0])} />}</Field>
      {bad && <p role="alert" className="mt-2 text-sm text-red-700">{t(bad)}</p>}
      {table && <div className="mt-4"><Form action={save} submit={`${t('import')} (${table.length - 1})`} onCancel={onClose} onSubmit={save.mutate}>
        <Select label={t('channel')} name="channel" options={lb.options('ch', CHANNELS)} defaultValue="trade_show" />
        <fieldset><legend className="mb-2 text-sm font-medium">{t('columns')}</legend><div className="grid gap-3 sm:grid-cols-2">{FIELDS.map((f) => (
          <Select key={f} label={t(f === 'fullName' ? 'leadName' : f === 'companyName' ? 'company' : f === 'countryCode' ? 'country' : f === 'message' ? 'leadNeed' : f)} empty={t('notInFile')} required={f === 'fullName'} options={table[0]!.map((h, i): [string, string] => [String(i), h || `${t('column')} ${i + 1}`])} value={map[f] ?? ''} onChange={(e) => setMap({ ...map, [f]: e.target.value })} />))}</div></fieldset>
      </Form></div>}
    </Modal>
  );
}

function Rate({ n, of }: { n: number; of: number }) { return <>{n}{of > 0 && <span className="text-stone-500"> ({Math.round((100 * n) / of)} %)</span>}</>; }
function Stats() {
  const { t } = useT();
  const f = useFilters();
  const days = f.get('days') || '90';
  const query = useGet(`/leads/stats?days=${days}`);
  const table = (title: string, first: string, rows: any[], name: (r: any) => string) => (
    <Section title={title}><div className="overflow-x-auto"><table className="w-full"><thead><tr>{[first, t('received'), t('answered'), t('medianHours'), t('ls_converted'), t('st_won'), t('ls_disqualified')].map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
      <tbody className="divide-y divide-stone-100">{rows.map((r, i) => <tr key={i}><td>{name(r)}</td><td>{r.total}</td><td><Rate n={r.answered} of={r.total} /></td><td>{r.medianHours ?? t('unknown')}</td><td><Rate n={r.converted} of={r.total} /></td><td>{r.won}</td><td>{r.disqualified}</td></tr>)}</tbody></table></div></Section>);
  return (
    <>
      <div className="mb-4 max-w-48"><Select label={t('period')} options={[['30', `30 ${t('daysShort')}`], ['90', `90 ${t('daysShort')}`], ['365', `365 ${t('daysShort')}`]]} value={days} onChange={(e) => f.set('days', e.target.value)} /></div>
      <Load query={query}>{(d) => (!d.total.total ? <p className="card p-6 text-sm text-stone-500">{t('none')}</p> : <div className="space-y-5">
        {table(t('byChannel'), t('channel'), [...d.byChannel, { ...d.total, all: true }], (r) => (r.all ? t('totalRow') : t(`ch_${r.channel}` as Key)))}
        {table(t('byOwner'), t('owner'), d.byOwner, (r) => r.owner ?? t('unassigned'))}
        {d.forms.length > 0 && <Section title={t('byForm')}><div className="overflow-x-auto"><table className="w-full"><thead><tr>{[t('name'), t('views'), t('submissions')].map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead><tbody className="divide-y divide-stone-100">{d.forms.map((x: any) => <tr key={x.id}><td><bdi>{x.name}</bdi></td><td>{x.views}</td><td><Rate n={x.submissions} of={x.views} /></td></tr>)}</tbody></table></div><p className="mt-2 text-xs text-stone-500">{t('formTotals')}</p></Section>}
      </div>)}</Load>
    </>
  );
}

export function LeadsPage() {
  const { t, dateTime } = useT();
  const l = useLabels();
  const can = useCan();
  const nav = useNavigate();
  const f = useFilters();
  const team = useTeam();
  const [modal, setModal] = useState<'new' | 'import' | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [startedOnce, setStartedOnce] = useState(false);
  const tab = f.get('tab') || 'list', status = f.get('status') || 'open';
  const { tab: _, days: __, ...filters } = f.all;
  const query = useGet<Page & { responseHours: number }>(`/leads${qs({ ...filters, status: status === 'all' ? '' : status })}`, tab === 'list');
  const create = useAction((v: any) => api('POST', '/leads', v), (r) => nav(`/leads/${r.id}`));
  return (
    <>
      <Header title={t('leads')}>{can('crm:write') && <><button className="btn-2" onClick={() => setModal('import')}>{t('importLeads')}</button><button className="btn" onClick={() => setModal('new')}>{t('newLead')}</button></>}</Header>
      <Tabs value={tab} options={[['list', t('leadList')], ...(can('ai:run') ? [['search', t('findLeads')] as [string, string]] : []), ['stats', t('leadStats')]]} onChange={(v) => f.set('tab', v === 'list' ? '' : v)} />
      {tab === 'stats' ? <Stats /> : tab === 'search' && can('ai:run') ? <LeadSearches /> : <>
        <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <SearchBox filters={f} />
          <Select label={t('status')} options={[...l.options('ls', STATUS), ['all', t('all')]]} value={status} onChange={(e) => f.set('status', e.target.value === 'open' ? '' : e.target.value)} />
          <Select label={t('channel')} empty={t('all')} options={l.options('ch', CHANNELS)} value={f.get('channel')} onChange={(e) => f.set('channel', e.target.value)} />
          {can('crm:read_all') && <Select label={t('owner')} empty={t('all')} options={[['none', t('unassigned')], ...people(team, f.get('assignedTo'))]} value={f.get('assignedTo')} onChange={(e) => f.set('assignedTo', e.target.value)} />}
        </div>
        <Load query={query}>{(d) => <DataTable head={[...(can('crm:write') ? [t('choose')] : []), t('leadName'), t('leadPoints'), t('status'), t('channel'), t('owner'), t('receivedOn')]} data={d} filters={f} row={(x) => (
          <tr key={x.id}>{can('crm:write') && <td><input type="checkbox" aria-label={`${t('choose')} : ${x.fullName}`} className="size-4 accent-brand-700" disabled={!isOpen(x) || !x.email || (picked.length >= 100 && !picked.includes(x.id))} checked={picked.includes(x.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, x.id] : picked.filter((k) => k !== x.id))} /></td>}<td><Link className="font-medium text-brand-700 hover:underline" to={`/leads/${x.id}`}><bdi>{x.fullName}</bdi></Link>{x.companyName && <span className="block text-xs text-stone-600"><bdi>{x.companyName}</bdi></span>}</td><td className="font-medium tabular-nums"><bdi>{x.points}</bdi></td><td><Waiting l={x} hours={d.responseHours} /></td><td>{t(`ch_${x.channel}` as Key)}</td><td>{x.assignedName ?? t('unassigned')}</td><td className="whitespace-nowrap">{dateTime(x.createdAt)}</td></tr>)} />}</Load>
        {(picked.length > 0 || startedOnce) && <div className="card mt-4 max-w-xl p-4"><StartSequence leadIds={picked} onDone={() => { setStartedOnce(true); setPicked([]); }} /></div>}
      </>}
      {modal === 'new' && <Modal title={t('newLead')} onClose={() => setModal(null)}><Form action={create} onCancel={() => setModal(null)} onSubmit={create.mutate}><LeadFields /></Form></Modal>}
      {modal === 'import' && <ImportForm onClose={() => setModal(null)} />}
    </>
  );
}

function ConvertForm({ l, onClose }: { l: any; onClose: () => void }) {
  const { t } = useT();
  const lb = useLabels();
  const nav = useNavigate();
  const [sent, setSent] = useState<any>(null);
  const save = useAction((v: any) => api('POST', `/leads/${l.id}/convert`, v), (r) => nav(`/prospects/${r.prospectId}`));
  const dup = save.error instanceof ApiError && save.error.code === 'possible_duplicate' ? save.error.details.duplicates : null;
  return (
    <Modal title={t('convertLead')} onClose={onClose}>
      <p className="mb-4 text-sm text-stone-600">{t('convertHelp')}</p>
      <Form action={dup ? { ...save, error: null } : save} submit={t('convertLead')} onCancel={onClose} onSubmit={(v) => { setSent(v); save.mutate(v); }}>
        <Input label={t('company')} name="companyName" required minLength={2} maxLength={255} defaultValue={l.companyName} />
        <Input label={`${t('newOpportunity')} (${t('optional')})`} name="opportunityTitle" minLength={2} maxLength={255} />
        {dup && <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
          <p className="font-medium">{t('duplicateTitle')}</p>
          <ul className="my-2 space-y-2">{dup.map((d: any) => <li key={d.id} className="flex flex-wrap items-center justify-between gap-2"><span><bdi>{d.name}</bdi> · {lb.country(d.countryCode)}</span><button type="button" className="btn" disabled={save.isPending} onClick={() => save.mutate({ companyId: d.id, opportunityTitle: sent.opportunityTitle })}>{t('useThisCompany')}</button></li>)}</ul>
          <button type="button" className="btn-2" disabled={save.isPending} onClick={() => save.mutate({ ...sent, confirmDuplicate: true })}>{t('createAnyway')}</button></div>}
      </Form>
    </Modal>
  );
}

export function LeadPage() {
  const { id } = useParams();
  const { t, dateTime } = useT();
  const lb = useLabels();
  const can = useCan();
  const nav = useNavigate();
  const team = useTeam();
  const checkLabel = useCheckLabel();
  const [modal, setModal] = useState<'edit' | 'convert' | 'disqualify' | 'mail' | null>(null);
  const [formKey, setFormKey] = useState(0);
  const close = () => setModal(null);
  const query = useGet(`/leads/${id}`);
  const messages = useGet<Page>(`/messages${qs({ leadId: id })}`);
  const optOut = useAction(() => api('POST', `/leads/${id}/opt-out`));
  const update = useAction((v: any) => api('PATCH', `/leads/${id}`, v), close);
  const event = useAction((v: any) => api('POST', `/leads/${id}/events`, v), () => setFormKey((k) => k + 1));
  const disqualify = useAction((v: any) => api('POST', `/leads/${id}/disqualify`, v), close);
  const reopen = useAction(() => api('POST', `/leads/${id}/reopen`));
  const remove = useAction(() => api('DELETE', `/leads/${id}`), () => nav('/leads'));
  return (
    <Load query={query}>{(l) => {
      const write = can('crm:write') && isOpen(l), checks: string[] = ((update.isPending || (update.isSuccess && query.isFetching)) && update.variables?.checks) || l.checks, todo = l.checklist.filter((c: any) => c.required && !checks.includes(c.key));
      const rows: [string, React.ReactNode][] = [[t('email'), l.email && <a className="text-brand-700 underline" dir="ltr" href={`mailto:${l.email}`}>{l.email}</a>], [t('phone'), l.phone && <a className="text-brand-700 underline" dir="ltr" href={`tel:${l.phone}`}>{l.phone}</a>], [t('company'), l.companyName], [t('jobTitle'), l.jobTitle], [t('country'), l.countryCode && lb.country(l.countryCode)],
        [t('channel'), t(`ch_${l.channel}` as Key)], ...(l.sourceUrl ? [[t('source'), <ExternalLink href={l.sourceUrl} />] as [string, React.ReactNode]] : []), ...(l.formName ? [[t('leadForm'), l.formName] as [string, string]] : []), ...Object.entries(l.campaign).map(([k, v]): [string, string] => [t(k as Key), v as string]), [t('receivedOn'), dateTime(l.createdAt)], ...(l.consentAt ? [[t('consent'), <>{l.consentText} ({dateTime(l.consentAt)})</>] as [string, React.ReactNode]] : [])];
      return (
        <>
          <Header title={<><bdi>{l.fullName}</bdi> <span className="text-base font-normal text-stone-600">{t(`ls_${l.status}` as Key)}</span></>}>
            {write && <>{l.email && !l.optedOut && <button className="btn-2" onClick={() => setModal('mail')}>{t('newMessage')}</button>}<button className="btn-2" onClick={() => setModal('edit')}>{t('edit')}</button><button className="btn-2" onClick={() => setModal('disqualify')}>{t('disqualify')}</button>{can('companies:write') && <button className="btn" disabled={todo.length > 0 || update.isPending} onClick={() => setModal('convert')}>{t('convertLead')}</button>}</>}
            {l.status === 'disqualified' && can('crm:write') && <button className="btn-2" onClick={() => reopen.mutate(undefined)}>{t('reopen')}</button>}
            {l.prospectId && <Link className="btn" to={`/prospects/${l.prospectId}`}>{t('openProspect')}</Link>}
            {can('leads:manage') && <button className="btn-2" onClick={() => { if (confirm(t('confirmDelete'))) remove.mutate(undefined); }}>{t('delete')}</button>}
          </Header>
          {l.disqualifyReason && <p className="mb-4 text-sm"><b>{t('reason')} : </b><bdi>{l.disqualifyReason}</bdi></p>}
          <ErrorNote error={(modal ? null : update.error) ?? optOut.error ?? reopen.error ?? remove.error} />
          <div className="grid items-start gap-5 lg:grid-cols-2">
            <div className="space-y-5">
              <Section title={t('leadNeed')}><p className="whitespace-pre-line text-sm">{l.message ? <bdi>{l.message}</bdi> : <span className="text-stone-500">{t('unknown')}</span>}</p></Section>
              <Section title={t('qualification')}>
                <ul className="space-y-2">{l.checklist.map((c: any) => <li key={c.key}><label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-brand-700" disabled={!write || update.isPending} checked={checks.includes(c.key)} onChange={(e) => update.mutate({ checks: e.target.checked ? [...checks, c.key] : checks.filter((k: string) => k !== c.key) })} /><span>{checkLabel(c)}{c.required && <span className="text-stone-500"> ({t('requiredStep')})</span>}</span></label></li>)}</ul>
                {write && todo.length > 0 && <p className="mt-3 text-sm text-amber-900">{t('checksFirst')}</p>}
              </Section>
              <Section title={`${t('leadPoints')} : ${l.points}`}>{l.signals.length ? <ul className="space-y-1 text-sm">{l.signals.map((s: any) => <li key={s.signal} className="flex justify-between gap-3"><span>{t(`sg_${s.signal}` as Key)}{s.count > 1 && ` × ${s.count}`}</span><span dir="ltr" className={`tabular-nums ${s.points < 0 ? 'text-red-700' : ''}`}>{s.points > 0 ? '+' : ''}{s.points}</span></li>)}</ul> : <p className="text-sm text-stone-500">{t('none')}</p>}</Section>
              <Section title={t('information')}><dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">{rows.map(([k, v]) => <div key={k} className="contents"><dt className="text-stone-600">{k}</dt><dd className="mb-1 min-w-0 break-words sm:mb-0">{v ? <bdi>{v}</bdi> : <span className="text-stone-500">{t('unknown')}</span>}</dd></div>)}</dl>{l.email && (l.optedOut ? <p className="mt-3 text-sm font-medium text-red-800">{t('optedOut')}</p> : write && <button className="btn-2 mt-3" disabled={optOut.isPending} onClick={() => { if (confirm(t('confirmOptOut'))) optOut.mutate(undefined); }}>{t('optOut')}</button>)}</Section>
            </div>
            <div className="space-y-5">
              <Section title={t('owner')}>{can('crm:assign') && write && team.length ? <Select label={t('assignTo')} empty={t('unassigned')} disabled={update.isPending} options={people(team, l.assignedTo)} value={l.assignedTo ?? ''} onChange={(e) => update.mutate({ assignedTo: e.target.value || null })} /> : <p className="text-sm">{l.assignedName ?? t('unassigned')}</p>}</Section>
              <LeadSequence l={l} write={write} />
              {!!messages.data?.items.length && <Section title={t('messages')}><ul className="divide-y divide-stone-100">{messages.data.items.map((m) => <li key={m.id} className="flex justify-between gap-3 py-2 text-sm first:pt-0 last:pb-0"><Link className="text-brand-700 hover:underline" to={`/messages/${m.id}`}><bdi>{m.subject || t('mg_draft')}</bdi></Link><MessageStatus s={m.status} /></li>)}</ul></Section>}
              <Section title={t('history')}>
                {write && <div key={formKey} className="mb-4 border-b border-stone-200 pb-4"><Form action={event} submit={t('add')} onSubmit={event.mutate}><Select label={t('type')} name="type" options={lb.options('le', ['call', 'meeting', 'replied', 'no_answer', 'not_interested', 'note'])} /><Textarea label={t('activityText')} name="content" maxLength={5000} /></Form></div>}
                <ol className="space-y-3">{l.events.map((e: any) => <li key={e.id} className="text-sm"><p className="text-xs text-stone-500">{t(`le_${e.type}` as Key)} · {dateTime(e.createdAt)}{e.userName && <> · <bdi>{e.userName}</bdi></>}</p>{e.content && <p className="whitespace-pre-line [overflow-wrap:anywhere]"><bdi>{e.type === 'sequence_stopped' ? t(`sr_${e.content}` as Key) : e.content}</bdi></p>}</li>)}</ol>
              </Section>
            </div>
          </div>
          {modal === 'mail' && <MessageForm lead={l} onClose={close} />}
          {modal === 'edit' && <Modal title={t('edit')} onClose={close}><Form action={update} onCancel={close} onSubmit={update.mutate}><LeadFields l={l} /></Form></Modal>}
          {modal === 'convert' && <ConvertForm l={l} onClose={close} />}
          {modal === 'disqualify' && <Modal title={t('disqualify')} onClose={close}><Form action={disqualify} submit={t('disqualify')} onCancel={close} onSubmit={disqualify.mutate}><Input label={t('reason')} name="reason" required minLength={2} maxLength={500} /></Form></Modal>}
        </>);
    }}</Load>
  );
}

function Checks({ legend, options, value, onChange }: { legend: string; options: [string, string][]; value: string[]; onChange: (v: string[]) => void }) {
  return <fieldset><legend className="mb-1 text-sm font-medium">{legend}</legend><div className="grid max-h-44 gap-x-4 overflow-y-auto sm:grid-cols-2">{options.map(([k, n]) => <label key={k} className="flex items-center gap-2 py-0.5 text-sm"><input type="checkbox" className="size-4 accent-brand-700" checked={value.includes(k)} onChange={() => onChange(value.includes(k) ? value.filter((x) => x !== k) : [...value, k])} />{n}</label>)}</div></fieldset>;
}
function RuleForm({ rule, team, onClose }: { rule?: any; team: any[]; onClose: () => void }) {
  const { t } = useT();
  const l = useLabels();
  const [v, setV] = useState({ channels: rule?.channels ?? [], countries: rule?.countries ?? [], assignees: rule?.assignees ?? [] });
  const save = useAction((b: any) => api(rule ? 'PATCH' : 'POST', `/lead-rules${rule ? `/${rule.id}` : ''}`, { name: b.name, ...v }), onClose);
  return (
    <Modal title={t(rule ? 'edit' : 'newRule')} onClose={onClose}><Form action={save} onCancel={onClose} onSubmit={save.mutate}>
      <Input label={t('name')} name="name" required minLength={2} maxLength={120} defaultValue={rule?.name} />
      <Checks legend={t('ruleChannels')} options={l.options('ch', CHANNELS)} value={v.channels} onChange={(channels) => setV({ ...v, channels })} />
      <Checks legend={t('ruleCountries')} options={l.countries} value={v.countries} onChange={(countries) => setV({ ...v, countries })} />
      <Checks legend={t('ruleAssignees')} options={people(team)} value={v.assignees} onChange={(assignees) => setV({ ...v, assignees })} />
    </Form></Modal>
  );
}
function FormForm({ form, onClose }: { form?: any; onClose: () => void }) {
  const { t } = useT();
  const l = useLabels();
  const tenant = useSession((s) => s.me!.tenantName);
  const [lang, setLang] = useState(form?.language ?? 'fr');
  const consent: Record<string, string> = { fr: `J’accepte que ${tenant} utilise ces informations pour répondre à ma demande.`, ar: `أوافق على أن تستعمل ${tenant} هذه المعلومات للرد على طلبي.`, en: `I agree that ${tenant} may use this information to answer my request.` };
  const save = useAction((v: any) => api(form ? 'PATCH' : 'POST', `/lead-forms${form ? `/${form.id}` : ''}`, v), onClose);
  return (
    <Modal title={t(form ? 'edit' : 'newForm')} onClose={onClose}><Form action={save} onCancel={onClose} onSubmit={save.mutate}>
      <Input label={t('name')} name="name" required minLength={2} maxLength={120} defaultValue={form?.name} />
      <div className="grid gap-4 sm:grid-cols-2"><Select label={t('channel')} name="channel" options={l.options('ch', CHANNELS)} defaultValue={form?.channel ?? 'website'} /><Select label={t('language')} name="language" options={[['fr', 'Français'], ['ar', 'العربية'], ['en', 'English']]} value={lang} onChange={(e) => setLang(e.target.value)} /></div>
      <Input label={t('formTitle')} name="title" required minLength={2} maxLength={200} defaultValue={form?.title} /><Textarea label={`${t('formIntro')} (${t('optional')})`} name="intro" maxLength={2000} defaultValue={form?.intro} />
      <Textarea key={lang} label={t('consentText')} name="consentText" required minLength={10} maxLength={500} defaultValue={form && lang === form.language ? form.consentText : consent[lang]} />
    </Form></Modal>
  );
}
function CopyLink({ url }: { url: string }) {
  const { t } = useT();
  const [done, setDone] = useState(false);
  return <button className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => { setDone(true); setTimeout(() => setDone(false), 2000); }, () => prompt(t('copyLink'), url))}>{t(done ? 'copied' : 'copyLink')}</button>;
}
function Qualifying() {
  const { t } = useT();
  const checkLabel = useCheckLabel();
  const query = useGet('/leads/settings');
  const [draft, setDraft] = useState<any[] | null>(null);
  const save = useAction((b: any) => api('PUT', '/leads/settings', b), () => setDraft(null));
  return <Load query={query}>{(s) => {
    const list = draft ?? s.checklist;
    const set = (i: number, o: object) => setDraft(list.map((c: any, n: number) => (n === i ? { ...c, ...o } : c)));
    return (
      <Form action={save} onSubmit={(v) => save.mutate({ responseHours: Number(v.responseHours), points: Object.fromEntries(SIGNALS.map((k) => [k, Number(v[`p.${k}`] ?? 0)])), checklist: list.map(({ key, label, required }: any) => ({ key, label: label || null, required })) })}>
        <Section title={t('responseTime')}><div className="max-w-60"><Input label={t('responseHours')} name="responseHours" type="number" min={1} max={720} required defaultValue={s.responseHours} /></div></Section>
        <Section title={t('leadPoints')}><p className="mb-3 text-sm text-stone-600">{t('pointsHelp')}</p><div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{SIGNALS.map((k) => <Input key={k} label={t(`sg_${k}` as Key)} name={`p.${k}`} type="number" min={-100} max={100} step={1} required defaultValue={s.points[k]} />)}</div></Section>
        <Section title={t('qualification')}><p className="mb-3 text-sm text-stone-600">{t('checklistHelp')}</p>
          <ul className="space-y-3">{list.map((c: any, i: number) => <li key={c.key} className="flex flex-wrap items-center gap-3"><input aria-label={`${t('step')} ${i + 1}`} className="field min-w-48 flex-1" required minLength={2} maxLength={200} value={c.label ?? (c.label === null ? checkLabel(c) : '')} onChange={(e) => set(i, { label: e.target.value })} />
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-brand-700" checked={c.required} onChange={(e) => set(i, { required: e.target.checked })} />{t('requiredStep')}</label><button type="button" className="btn-2" aria-label={`${t('delete')} : ${checkLabel(c)}`} onClick={() => setDraft(list.filter((_: any, n: number) => n !== i))}>{t('delete')}</button></li>)}</ul>
          {list.length < 15 && <button type="button" className="btn-2 mt-3" onClick={() => setDraft([...list, { key: `s${Date.now().toString(36)}`, label: '', required: false }])}>{t('addStep')}</button>}</Section>
        {save.isSuccess && !draft && <p role="status" className="text-sm text-brand-700">{t('saved')}</p>}
      </Form>);
  }}</Load>;
}

export function LeadSettingsPage() {
  const { t } = useT();
  const l = useLabels();
  const f = useFilters();
  const team = useTeam();
  const tab = f.get('tab') || 'forms';
  const [modal, setModal] = useState<any>(null);
  const forms = useGet<any[]>('/lead-forms', tab === 'forms'), rules = useGet<any[]>('/lead-rules', tab === 'rules');
  const patch = useAction(({ path, ...b }: any) => api('PATCH', path, b));
  const remove = useAction((path: string) => api('DELETE', path));
  const url = (x: any) => `${location.origin}/api/v1/forms/${x.key}`;
  return (
    <>
      <Header title={t('leadSettings')}>{tab !== 'points' && <button className="btn" onClick={() => setModal({})}>{t(tab === 'forms' ? 'newForm' : tab === 'rules' ? 'newRule' : 'newSequence')}</button>}</Header>
      <Tabs value={tab} options={[['forms', t('leadForms')], ['rules', t('leadRules')], ['sequences', t('sequences')], ['points', t('qualification')]]} onChange={(v) => { setModal(null); f.set('tab', v === 'forms' ? '' : v); }} />
      <ErrorNote error={patch.error ?? remove.error} />
      {tab === 'forms' && <><p className="mb-4 max-w-prose text-sm text-stone-600">{t('formsHelp')}</p><Load query={forms}>{(list) => (list.length ? <ul className="space-y-4">{list.map((x) => <li key={x.id} className="card flex flex-wrap items-start justify-between gap-3 p-4"><div className="min-w-0"><h2 className="font-medium"><bdi>{x.name}</bdi></h2><p className="text-sm text-stone-600">{t(`ch_${x.channel}` as Key)} · {t('views')} : {x.views} · {t('submissions')} : {x.submissions}{!x.isActive && <> · {t('inactive')}</>}</p></div>
        <div className="flex flex-wrap gap-2">{x.isActive && <><CopyLink url={url(x)} /><a className="btn-2" href={url(x)} target="_blank" rel="noopener noreferrer">{t('openForm')}</a></>}<button className="btn-2" onClick={() => setModal(x)}>{t('edit')}</button><button className="btn-2" onClick={() => patch.mutate({ path: `/lead-forms/${x.id}`, isActive: !x.isActive })}>{t(x.isActive ? 'deactivate' : 'activate')}</button></div></li>)}</ul> : <p className="card p-6 text-sm text-stone-500">{t('none')}</p>)}</Load></>}
      {tab === 'rules' && <><p className="mb-4 max-w-prose text-sm text-stone-600">{t('rulesHelp')}</p><Load query={rules}>{(list) => (list.length ? <ol className="space-y-4">{list.map((r, i) => <li key={r.id} className="card flex flex-wrap items-start justify-between gap-3 p-4"><div className="min-w-0"><h2 className="font-medium">{i + 1}. <bdi>{r.name}</bdi></h2>
        <p className="text-sm text-stone-600">{r.channels.length ? r.channels.map((c: string) => t(`ch_${c}` as Key)).join(', ') : t('anyChannel')} · {r.countries.length ? r.countries.map(l.country).join(', ') : t('anyCountry')}{!r.isActive && <> · {t('inactive')}</>}</p><p className="text-sm">{r.assignees.map((u: string) => team.find((x) => x.id === u)?.fullName ?? t('unknown')).join(', ')}</p></div>
        <div className="flex flex-wrap gap-2">{i > 0 && <button className="btn-2" disabled={patch.isPending} onClick={async () => { const o = list[i - 1]; await patch.mutateAsync({ path: `/lead-rules/${r.id}`, position: i - 1 }); await patch.mutateAsync({ path: `/lead-rules/${o.id}`, position: i }); }}>{t('moveUp')}</button>}<button className="btn-2" onClick={() => setModal(r)}>{t('edit')}</button><button className="btn-2" onClick={() => patch.mutate({ path: `/lead-rules/${r.id}`, isActive: !r.isActive })}>{t(r.isActive ? 'deactivate' : 'activate')}</button><button className="btn-2" onClick={() => { if (confirm(t('confirmDelete'))) remove.mutate(`/lead-rules/${r.id}`); }}>{t('delete')}</button></div></li>)}</ol> : <p className="card p-6 text-sm text-stone-500">{t('none')}</p>)}</Load></>}
      {tab === 'sequences' && <Sequences adding={!!modal} onAdded={() => setModal(null)} />}
      {tab === 'points' && <Qualifying />}
      {modal && tab === 'forms' && <FormForm form={modal.id ? modal : undefined} onClose={() => setModal(null)} />}
      {modal && tab === 'rules' && <RuleForm rule={modal.id ? modal : undefined} team={team} onClose={() => setModal(null)} />}
    </>
  );
}
