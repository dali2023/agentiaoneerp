import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, qs, useCan, useGet, type Page } from '../api';
import { useT, type Key } from '../i18n';
import { DataTable, ErrorNote, Form, Header, Input, Load, Modal, Score, SearchBox, Section, Select, Textarea, useAction, useFilters, useLabels } from '../ui';

const Bars = ({ rows }: { rows: { id: string; label: string; count: number }[] }) => {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return <ul className="space-y-2 text-sm">{rows.map((r) => <li key={r.id} className="grid grid-cols-[minmax(0,11rem)_1fr_2rem] items-center gap-3"><span className="truncate" title={r.label}>{r.label}</span><span className="h-2 overflow-hidden rounded-full bg-stone-100"><span className="block h-full rounded-full bg-brand-600" style={{ width: `${(r.count / max) * 100}%` }} /></span><span className="text-end tabular-nums">{r.count}</span></li>)}</ul>;
};

export function DashboardPage() {
  const can = useCan();
  const { t, money, dateTime } = useT();
  const l = useLabels();
  const query = useGet('/reports/dashboard');
  return (
    <>
      <Header title={t('dashboard')} />
      <Load query={query}>{(d) => {
        const stats: [string, number, string][] = [[t('prospects'), d.prospects.total, `${t('s_qualified')} ${d.prospects.qualified}`], [t('priority'), d.prospects.priority, ''], [t('openOpps'), d.outcomes.open, `${t('won')} ${d.outcomes.won} · ${t('lost')} ${d.outcomes.lost}`], [t('tasks'), d.tasks.open, `${t('overdue')} ${d.tasks.overdue}`]];
        return (
          <div className="space-y-5">
            <dl className="card grid grid-cols-2 lg:grid-cols-4">{stats.map(([k, v, s]) => <div key={k} className="p-4"><dt className="text-sm text-stone-600">{k}</dt><dd className="mt-1 text-2xl font-semibold tabular-nums">{v}</dd><dd className="text-xs text-stone-500">{s}</dd></div>)}</dl>
            <div className="grid items-start gap-5 lg:grid-cols-2">
              <Section title={t('weighted')}>
                {d.pipeline.length ? <ul className="space-y-2">{d.pipeline.map((p: any) => <li key={p.currency} className="flex flex-wrap items-baseline justify-between gap-2"><span className="text-lg font-semibold tabular-nums">{money(p.weighted ?? 0, p.currency)}</span><span className="text-sm text-stone-600">{t('total')} <bdi>{money(p.total ?? 0, p.currency)}</bdi> · <bdi>{p.count}</bdi></span></li>)}</ul> : <p className="text-sm text-stone-500">{t('none')}</p>}
                <p className="mt-3 text-xs text-stone-500">{t('weightedHelp')}</p>
              </Section>
              <Section title={t('topProspects')}>{d.topProspects.length ? <ul className="space-y-2.5">{d.topProspects.map((p: any) => <li key={p.id} className="flex justify-between gap-3 text-sm"><Link className="font-medium text-brand-700 hover:underline" to={`/prospects/${p.id}`}>{p.companyName}</Link><Score p={p} /></li>)}</ul> : <p className="text-sm text-stone-500">{t('none')}</p>}</Section>
              {can('crm:read') && <LeadsToHandle />}
              {can('tenders:read') && <UpcomingTenders />}
              <Section title={t('byStage')}><Bars rows={d.byStage.map((s: any) => ({ id: s.id, label: l.stage(s), count: s.count }))} /></Section>
              <div className="space-y-5">
                <Section title={t('upcoming')}>{d.upcomingTasks.length ? <ul className="space-y-2 text-sm">{d.upcomingTasks.map((k: any) => <li key={k.id} className="flex justify-between gap-3"><span>{k.prospectId ? <Link className="hover:underline" to={`/prospects/${k.prospectId}`}>{k.title}</Link> : k.title}</span><Due at={k.dueAt} text={k.dueAt && dateTime(k.dueAt)} /></li>)}</ul> : <p className="text-sm text-stone-500">{t('none')}</p>}</Section>
                <Section title={t('byCountry')}><Bars rows={d.byCountry.map((c: any) => ({ id: c.countryCode ?? '-', label: l.country(c.countryCode), count: c.count }))} /></Section>
              </div>
            </div>
          </div>);
      }}</Load>
    </>
  );
}
function LeadsToHandle() {
  const { t } = useT();
  const query = useGet<Page>('/leads?status=new&pageSize=5');
  return <Section title={t('leadsToHandle')} action={<Link className="text-sm text-brand-700 hover:underline" to="/leads">{t('all')}</Link>}><Load query={query}>{(d) => (d.items.length ? <ul className="space-y-2.5 text-sm">{d.items.map((x) => (
    <li key={x.id} className="flex justify-between gap-3"><Link className="min-w-0 text-brand-700 hover:underline" to={`/leads/${x.id}`}><bdi>{x.companyName ? `${x.fullName}, ${x.companyName}` : x.fullName}</bdi></Link><span className="whitespace-nowrap text-stone-600">{t(`ch_${x.channel}` as Key)}</span></li>))}</ul> : <p className="text-sm text-stone-500">{t('none')}</p>)}</Load></Section>;
}

function UpcomingTenders() {
  const { t, date } = useT();
  const query = useGet<Page>('/tenders?status=new&pageSize=5');
  return <Section title={t('tendersToDecide')} action={<Link className="text-sm text-brand-700 hover:underline" to="/tenders">{t('all')}</Link>}><Load query={query}>{(d) => (d.items.length ? <ul className="space-y-2.5 text-sm">{d.items.map((x) => (
    <li key={x.id} className="flex justify-between gap-3"><Link className="font-medium text-brand-700 hover:underline" to={`/tenders/${x.id}`}><bdi>{x.title}</bdi></Link><Due at={x.deadlineOn && `${x.deadlineOn}T23:59:59`} text={x.deadlineOn ? date(x.deadlineOn) : t('noDeadline')} /></li>))}</ul> : <p className="text-sm text-stone-500">{t('none')}</p>)}</Load></Section>;
}
const Due = ({ at, text }: { at: string | null; text: string | null }) => <span className={`whitespace-nowrap ${at && new Date(at) < new Date() ? 'font-medium text-red-700' : 'text-stone-600'}`}>{text}</span>;

export function PipelinePage() {
  const { t, money } = useT();
  const l = useLabels();
  const can = useCan();
  const write = can('crm:write');
  const f = useFilters();
  const [losing, setLosing] = useState<{ id: string; stageId: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const query = useGet<Page>(`/opportunities${qs({ ...f.all, pageSize: 500 })}`);
  const move = useAction((v: { id: string; stageId: string; lossReason?: string | null }) => { const { id, ...b } = v; return api('PATCH', `/opportunities/${id}`, b); }, () => setLosing(null));
  const request = (id: string, stageId: string) => {
    if (query.data?.items.find((o: any) => o.id === id)?.stageId === stageId) return;
    move.reset();
    if (l.stages.find((s) => s.id === stageId)?.kind === 'lost') setLosing({ id, stageId }); else move.mutate({ id, stageId });
  };
  return (
    <>
      <Header title={t('pipeline')} />
      <div className="mb-3 grid gap-3 sm:grid-cols-3"><SearchBox filters={f} /><Select label={t('country')} empty={t('all')} options={l.countries} value={f.get('country')} onChange={(e) => f.set('country', e.target.value)} /><Select label={t('sector')} empty={t('all')} options={l.sectors} value={f.get('sector')} onChange={(e) => f.set('sector', e.target.value)} /></div>
      {write && <p className="mb-3 text-sm text-stone-600">{t('pipelineHelp')}</p>}
      {!losing && <ErrorNote error={move.error} />}
      <Load query={query}>{(d) => (
        <>{d.total > d.items.length && <p className="mb-3 text-sm text-amber-800">{t('truncated')}</p>}
          <div className="flex gap-3 overflow-x-auto pb-4" tabIndex={0} role="region" aria-label={t('pipeline')}>{l.stages.map((s) => {
            const cards = d.items.filter((o: any) => o.stageId === s.id);
            return (
              <section key={s.id} aria-label={l.stage(s)} className={`w-64 shrink-0 rounded-lg p-2 ${over === s.id ? 'bg-brand-100' : 'bg-stone-100'}`}
                onDragOver={(e) => { if (write) { e.preventDefault(); setOver(s.id); } }} onDragLeave={() => setOver(null)} onDrop={(e) => { e.preventDefault(); setOver(null); const id = e.dataTransfer.getData('text/plain'); if (d.items.some((o: any) => o.id === id)) request(id, s.id); }}>
                <h2 className="flex justify-between gap-2 px-1 pb-2 text-sm font-medium"><span>{l.stage(s)}</span><span className="text-stone-500">{cards.length}</span></h2>
                <ul className="min-h-16 space-y-2">{cards.map((o: any) => (
                  <li key={o.id} draggable={write} onDragStart={(e) => { e.dataTransfer.setData('text/plain', o.id); e.dataTransfer.effectAllowed = 'move'; }} className={`card p-3 text-sm ${write ? 'cursor-grab' : ''}`}>
                    <Link className="font-medium hover:underline" to={`/prospects/${o.prospectId}`} draggable={false}>{o.companyName}</Link><p className="text-stone-600">{o.title}</p>
                    <p className="mt-2 flex justify-between gap-2"><span className="tabular-nums">{o.amount === null ? t('noAmount') : money(o.amount, o.currency)}</span><span className="text-stone-500">{o.probability} %</span></p>
                    <p className="text-xs text-stone-500">{o.assignedName ?? t('unassigned')}</p>{o.lossReason && <p className="mt-1 text-xs text-red-800">{o.lossReason}</p>}
                    {write && <select aria-label={`${t('stage')} : ${o.companyName}, ${o.title}`} className="field mt-2 !px-2 !py-1 !text-xs" value={o.stageId} disabled={move.isPending} onChange={(e) => request(o.id, e.target.value)}>{l.stages.map((x) => <option key={x.id} value={x.id}>{l.stage(x)}</option>)}</select>}
                  </li>))}</ul>
              </section>);
          })}</div></>)}</Load>
      {losing && <Modal title={t('lossReason')} onClose={() => setLosing(null)}><Form action={move} onCancel={() => setLosing(null)} onSubmit={(v) => move.mutate({ ...losing, lossReason: v.lossReason })}><Textarea label={t('lossReason')} name="lossReason" required /></Form></Modal>}
    </>
  );
}

export function TasksPage() {
  const { t, dateTime } = useT();
  const write = useCan()('crm:write');
  const f = useFilters();
  const [adding, setAdding] = useState(false);
  const query = useGet<Page>(`/tasks${qs(f.all)}`);
  const add = useAction((v: any) => api('POST', '/tasks', v), () => setAdding(false));
  const toggle = useAction((k: any) => api('PATCH', `/tasks/${k.id}`, { status: k.status === 'done' ? 'open' : 'done' }));
  return (
    <>
      <Header title={t('tasks')}>{write && <button className="btn" onClick={() => setAdding(true)}>{t('newTask')}</button>}</Header>
      <div className="mb-4 grid gap-3 sm:grid-cols-3"><SearchBox filters={f} /><Select label={t('status')} empty={t('all')} options={[['open', t('open')], ['done', t('done')]]} value={f.get('status')} onChange={(e) => f.set('status', e.target.value)} /></div>
      <ErrorNote error={toggle.error} />
      <Load query={query}>{(data) => <DataTable head={[t('done'), t('title'), t('company'), t('due'), t('owner')]} data={data} filters={f} row={(k) => (
        <tr key={k.id}><td><input type="checkbox" className="size-4 accent-brand-700" aria-label={`${t('markDone')} : ${k.title}`} checked={k.status === 'done'} disabled={!write || toggle.isPending} onChange={() => toggle.mutate(k)} /></td>
          <td className={k.status === 'done' ? 'text-stone-500 line-through' : ''}>{k.title}</td><td>{k.prospectId && k.companyName && <Link className="text-brand-700 hover:underline" to={`/prospects/${k.prospectId}`}>{k.companyName}</Link>}</td><td>{k.status === 'done' ? k.dueAt && dateTime(k.dueAt) : <Due at={k.dueAt} text={k.dueAt && dateTime(k.dueAt)} />}</td><td>{k.assignedName}</td></tr>)} />}</Load>
      {adding && <Modal title={t('newTask')} onClose={() => setAdding(false)}><Form action={add} onCancel={() => setAdding(false)} onSubmit={(v) => add.mutate({ ...v, dueAt: v.dueAt && new Date(v.dueAt).toISOString() })}><Input label={t('title')} name="title" required minLength={2} /><Input label={t('due')} name="dueAt" type="datetime-local" /></Form></Modal>}
    </>
  );
}
