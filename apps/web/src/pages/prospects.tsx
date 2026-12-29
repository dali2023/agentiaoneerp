import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, CRITERIA, qs, useCan, useGet, type Page } from '../api';
import { useT, type Key } from '../i18n';
import { DataTable, ErrorNote, ExternalLink, Form, Header, Input, Load, Modal, Score, SearchBox, Section, Select, Textarea, useAction, useFilters, useLabels, Verified } from '../ui';
import { CompanyInfo, Contacts } from './companies';
import { MessageForm, MessageStatus } from './messages';

const STATUS = ['detected', 'to_qualify', 'qualified', 'watch', 'disqualified'];

export function ProspectsPage() {
  const { t } = useT();
  const l = useLabels();
  const f = useFilters();
  const query = useGet<Page>(`/prospects${qs(f.all)}`);
  return (
    <>
      <Header title={t('prospects')} />
      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <SearchBox filters={f} />
        <Select label={t('status')} empty={t('all')} options={l.options('s', STATUS)} value={f.get('status')} onChange={(e) => f.set('status', e.target.value)} />
        <Select label={t('grade')} empty={t('all')} options={['A', 'B', 'C', 'D'].map((g) => [g, g])} value={f.get('grade')} onChange={(e) => f.set('grade', e.target.value)} />
        <Select label={t('country')} empty={t('all')} options={l.countries} value={f.get('country')} onChange={(e) => f.set('country', e.target.value)} />
        <Select label={t('sector')} empty={t('all')} options={l.sectors} value={f.get('sector')} onChange={(e) => f.set('sector', e.target.value)} />
      </div>
      <Load query={query}>{(data) => <DataTable head={[t('company'), t('score'), t('status'), t('country'), t('sector'), t('owner')]} data={data} filters={f} row={(p) => (
        <tr key={p.id}><td><Link className="font-medium text-brand-700 hover:underline" to={`/prospects/${p.id}`}>{p.companyName}</Link></td><td><Score p={p} /></td><td>{t(`s_${p.status}` as Key)}</td><td>{l.country(p.countryCode)}</td><td>{l.sector(p.sectorKey)}</td><td>{p.assignedName ?? t('unassigned')}</td></tr>)} />}</Load>
    </>
  );
}

function ScoreForm({ p, onClose }: { p: any; onClose: () => void }) {
  const { t } = useT();
  const l = useLabels();
  const action = useAction((assessments: any[]) => api('POST', `/prospects/${p.id}/score`, { assessments }), onClose);
  return (
    <Modal title={t('scoreTitle')} onClose={onClose}>
      <p className="mb-4 text-sm text-stone-600">{t('scoreHelp')}</p>
      <Form action={action} submit={t('recompute')} onCancel={onClose} onSubmit={(v) => action.mutate(CRITERIA.map((c) => ({
        criterion: c, value: v[`${c}.value`] === null ? null : Number(v[`${c}.value`]), status: v[`${c}.status`], evidence: v[`${c}.evidence`], sourceUrl: v[`${c}.sourceUrl`] })))}>
        {CRITERIA.map((c) => {
          const a = p.assessments.find((x: any) => x.criterion === c);
          return (
            <fieldset key={c} className="space-y-3 border-t border-stone-200 pt-3"><legend className="pe-2 text-sm font-semibold">{t(`c_${c}` as Key)}</legend>
              <div className="grid gap-3 sm:grid-cols-2"><Input label={t('value')} name={`${c}.value`} type="number" min={0} max={100} step={1} defaultValue={a?.value} /><Select label={t('verification')} name={`${c}.status`} options={l.options('v', ['unverified', 'estimated', 'confirmed'])} defaultValue={a?.status ?? 'unverified'} />
                <Input label={t('evidence')} name={`${c}.evidence`} maxLength={2000} defaultValue={a?.evidence} /><Input label={t('source')} name={`${c}.sourceUrl`} type="url" placeholder="https://" defaultValue={a?.sourceUrl} /></div>
            </fieldset>);
        })}
      </Form>
    </Modal>
  );
}

export function ProspectPage() {
  const { id } = useParams();
  const { t, money, dateTime } = useT();
  const l = useLabels();
  const can = useCan();
  const write = can('crm:write');
  const [modal, setModal] = useState<'score' | 'opp' | 'task' | 'mail' | null>(null);
  const [formKey, setFormKey] = useState(0);
  const query = useGet(`/prospects/${id}`);
  const activities = useGet<Page>(`/activities${qs({ prospectId: id, pageSize: 50 })}`);
  const messages = useGet<Page>(`/messages${qs({ prospectId: id })}`);
  const users = useGet<Page>('/users?pageSize=100', can('crm:assign') && can('users:read'));
  const update = useAction((v: any) => api('PATCH', `/prospects/${id}`, v));
  const addOpp = useAction((v: any) => api('POST', '/opportunities', v), () => setModal(null));
  const addTask = useAction((v: any) => api('POST', '/tasks', v), () => setModal(null));
  const addActivity = useAction((v: any) => api('POST', '/activities', v), () => setFormKey((k) => k + 1));
  return (
    <Load query={query}>{(p) => {
      const latest = p.scores[0];
      return (
        <>
          <Header title={<span className="flex flex-wrap items-center gap-4">{p.company.name}<span className="text-base font-normal"><Score p={p} /></span></span>}>{write && <><button className="btn-2" onClick={() => setModal('mail')}>{t('newMessage')}</button><button className="btn-2" onClick={() => setModal('task')}>{t('newTask')}</button><button className="btn" onClick={() => setModal('opp')}>{t('newOpportunity')}</button></>}</Header>
          <div className="mb-5 grid gap-4 sm:grid-cols-2 lg:max-w-xl">
            <Select label={t('status')} disabled={!write || update.isPending} options={l.options('s', STATUS)} value={p.status} onChange={(e) => update.mutate({ status: e.target.value })} />
            {can('crm:assign') && users.data ? <Select label={t('owner')} disabled={update.isPending} empty={t('unassigned')} options={users.data.items.filter((u: any) => u.isActive || u.id === p.assignedTo).map((u: any) => [u.id, u.fullName])} value={p.assignedTo ?? ''} onChange={(e) => update.mutate({ assignedTo: e.target.value || null })} />
              : <div><p className="mb-1 text-sm font-medium">{t('owner')}</p><p className="py-2 text-sm">{p.assignedName ?? t('unassigned')}</p></div>}
          </div>
          <ErrorNote error={update.error} />
          <div className="grid items-start gap-5 lg:grid-cols-2">
            <div className="space-y-5">
              <Section title={t('scoreTitle')} action={write && <button className="btn-2" onClick={() => setModal('score')}>{t('evaluate')}</button>}>
                {!latest ? <p className="text-sm text-stone-500">{t('notScored')}</p> : <>
                  <ul className="space-y-3">{latest.breakdown.map((b: any) => (
                    <li key={b.criterion} className="text-sm">
                      <div className="flex justify-between gap-3"><span>{t(`c_${b.criterion}` as Key)}</span><span className="whitespace-nowrap tabular-nums" dir="ltr">{b.points} / {b.weight}</span></div>
                      <div className="my-1 h-1.5 overflow-hidden rounded-full bg-stone-200"><div className="h-full bg-brand-600" style={{ width: `${b.value ?? 0}%` }} /></div>
                      <div className="flex flex-wrap gap-x-3 text-xs text-stone-600"><Verified status={b.status} />{b.evidence}{b.sourceUrl && <ExternalLink href={b.sourceUrl} />}</div>
                    </li>))}</ul>
                  {latest.missing.length > 0 && <p className="mt-4 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900"><b>{t('missing')} : </b>{latest.missing.map((c: string) => t(`c_${c}` as Key)).join(' · ')}</p>}
                  {p.scores.length > 1 && <details className="mt-4 text-sm"><summary className="cursor-pointer text-stone-600">{t('scoreHistory')}</summary><ul className="mt-2 space-y-1">{p.scores.slice(1).map((s: any) => <li key={s.id} className="flex justify-between"><span>{dateTime(s.createdAt)}</span><Score p={{ ...s, scoreConfidence: s.confidence }} /></li>)}</ul></details>}
                </>}
              </Section>
              <Section title={t('needs')}><p className="whitespace-pre-line text-sm">{p.needs ?? <span className="text-stone-500">{t('unknown')}</span>}</p></Section>
              <Section title={t('information')} action={<Link className="text-sm text-brand-700 underline" to={`/companies/${p.companyId}`}>{t('company')}</Link>}><CompanyInfo c={p.company} /></Section>
              {p.leads.length > 0 && <Section title={t('leadOrigin')}><ul className="space-y-1 text-sm">{p.leads.map((x: any) => <li key={x.id}><Link className="text-brand-700 hover:underline" to={`/leads/${x.id}`}><bdi>{x.fullName}</bdi></Link> · {t(`ch_${x.channel}` as Key)}</li>)}</ul></Section>}
            </div>
            <div className="space-y-5">
              <Section title={t('opportunities')}>{p.opportunities.length ? <ul className="divide-y divide-stone-100">{p.opportunities.map((o: any) => <li key={o.id} className="flex justify-between gap-3 py-2 text-sm first:pt-0 last:pb-0"><span><b className="font-medium">{o.title}</b><br /><span className="text-stone-600">{l.stage({ key: o.stageKey, name: o.stageName })}</span></span><span className="whitespace-nowrap">{o.amount === null ? t('noAmount') : money(o.amount, o.currency)}</span></li>)}</ul> : <p className="text-sm text-stone-500">{t('none')}</p>}</Section>
              {!!messages.data?.items.length && <Section title={t('messages')}><ul className="divide-y divide-stone-100">{messages.data.items.map((m) => <li key={m.id} className="flex justify-between gap-3 py-2 text-sm first:pt-0 last:pb-0"><Link className="text-brand-700 hover:underline" to={`/messages/${m.id}`}><bdi>{m.subject || t('mg_draft')}</bdi></Link><MessageStatus s={m.status} /></li>)}</ul></Section>}
              <Section title={t('contacts')}><Contacts items={p.contacts} /></Section>
              <Section title={t('history')}>
                {write && <div className="mb-4 border-b border-stone-200 pb-4" key={formKey}><Form action={addActivity} submit={t('add')} onSubmit={(v) => addActivity.mutate({ ...v, prospectId: id })}><Select label={t('type')} name="type" options={l.options('a', ['note', 'call', 'meeting', 'email'])} /><Textarea label={t('activityText')} name="content" required /></Form></div>}
                <Load query={activities}>{(d) => d.items.length ? <ol className="space-y-3">{d.items.map((a: any) => <li key={a.id} className="text-sm"><p className="text-xs text-stone-500">{t(`a_${a.type}` as Key)} · {dateTime(a.occurredAt)} · {a.userName}</p><p className="whitespace-pre-line [overflow-wrap:anywhere]">{a.type === 'stage_change' ? a.content.split(' → ').map((k: string) => { const s = l.stages.find((x) => x.key === k); return s ? l.stage(s) : k; }).join(' → ') : a.content}</p></li>)}</ol> : <p className="text-sm text-stone-500">{t('none')}</p>}</Load>
              </Section>
            </div>
          </div>
          {modal === 'mail' && <MessageForm prospectId={p.id} contacts={p.contacts} onClose={() => setModal(null)} />}
          {modal === 'score' && <ScoreForm p={p} onClose={() => setModal(null)} />}
          {modal === 'task' && <Modal title={t('newTask')} onClose={() => setModal(null)}><Form action={addTask} onCancel={() => setModal(null)} onSubmit={(v) => addTask.mutate({ ...v, dueAt: v.dueAt && new Date(v.dueAt).toISOString(), prospectId: id })}><Input label={t('title')} name="title" required minLength={2} /><Input label={t('due')} name="dueAt" type="datetime-local" /></Form></Modal>}
          {modal === 'opp' && <Modal title={t('newOpportunity')} onClose={() => setModal(null)}><Form action={addOpp} onCancel={() => setModal(null)} onSubmit={(v) => addOpp.mutate({ ...v, amount: v.amount === null ? null : Number(v.amount), prospectId: id })}>
            <Input label={t('title')} name="title" required minLength={2} /><div className="grid gap-4 sm:grid-cols-2"><Input label={t('amount')} name="amount" type="number" min={0} step="0.001" /><Select label={t('currency')} name="currency" options={['TND', 'EUR', 'USD', 'DZD', 'MAD', 'LYD', 'EGP', 'CDF', 'XAF', 'XOF', 'KES', 'RWF', 'UGX', 'TZS'].map((c) => [c, c])} /></div>
            <Select label={t('stage')} name="stageId" options={l.stages.filter((s) => s.kind !== 'lost').map((s) => [s.id, l.stage(s)])} /></Form></Modal>}
        </>);
    }}</Load>
  );
}
