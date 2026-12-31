import { useState, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api, qs, useCan, useGet, type Page } from '../api';
import { save, toCsv, toXlsx, type Cell, type Table } from '../export';
import { useT, type Key } from '../i18n';
import { DataTable, ErrorNote, Form, Header, Input, Load, Modal, Note, Section, Select, Tabs, useAction, useFilters, useLabels } from '../ui';

const SECTIONS = ['indicators', 'breakdown', 'forecast', 'news', 'todo'] as const;
const TREND = ['prospectsNew', 'prospectsQualified', 'opportunitiesNew', 'won'] as const;
const COUNTS = ['prospectsNew', 'prospectsQualified', 'contactsNew', 'leadsNew', 'opportunitiesNew', 'won', 'lost', 'calls', 'meetings', 'emailsSent', 'tendersDetected', 'tendersGo'] as const;
const RATES = ['winRate', 'prospectConversion', 'leadConversion', 'replyRate'] as const;
const ACTION_LINK: Record<string, string> = { tenders: '/tenders?status=new', leads: '/leads?status=new', overdueTasks: '/tasks', approvals: '/approvals', followUps: '/messages', late: '/pipeline', undated: '/pipeline' };
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
/** Date locale AAAA-MM-JJ. */
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function preset(p: string): [string, string] {
  const n = new Date(), y = n.getFullYear(), m = n.getMonth(), back = (days: number) => new Date(y, m, n.getDate() - days);
  if (p === 'month') return [iso(new Date(y, m, 1)), iso(n)];
  if (p === 'lastMonth') return [iso(new Date(y, m - 1, 1)), iso(new Date(y, m, 0))];
  if (p === 'year') return [iso(new Date(y, 0, 1)), iso(n)];
  return [iso(back(Number(p) - 1)), iso(n)];
}

function useFormat() {
  const { lang, date } = useT();
  const locale = { fr: 'fr-TN', ar: 'ar-TN', en: 'en-GB' }[lang];
  return {
    number: (n: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n),
    month: (ym: string) => new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${ym}-01`)),
    short: (d: string, unit: string) => new Intl.DateTimeFormat(locale, { ...(unit === 'month' ? { month: 'short', year: '2-digit' } : { day: 'numeric', month: 'short' }), timeZone: 'UTC' }).format(new Date(d)),
    range: (from: string, to: string) => (from === to ? date(from) : `${date(from)} – ${date(to)}`),
  };
}

/** Tableaux du rapport. L'écran, le CSV et Excel lisent exactement les mêmes lignes. */
function useTables(r: any): Record<string, Table> {
  const { t, date } = useT();
  const l = useLabels(), f = useFormat();
  const out: Record<string, Table> = {};
  const put = (key: string, title: string, head: string[], rows: Cell[][]) => { out[key] = { key, title, head, rows }; };
  const i = r.indicators, b = r.breakdown;
  if (i) {
    const line = (k: string, unit = ''): Cell[] => [`${t(`rx_${k}` as Key)}${unit}`, i[k]?.current ?? null, i[k]?.previous ?? null];
    put('indicators', t('rx_indicators'), [t('rx_indicator'), t('period'), t('rx_previous')], [
      ...COUNTS.map((k) => line(k)), ...RATES.map((k) => line(k, ' (%)')), line('cycleDays'),
      ...i.amounts.created.map((a: any) => [`${t('rx_amountCreated')} (${a.currency})`, a.current, a.previous]), ...i.amounts.won.map((a: any) => [`${t('rx_amountWon')} (${a.currency})`, a.current, a.previous])]);
  }
  if (b) {
    put('trend', t('rx_trend'), [t('date'), ...TREND.map((k) => t(`rx_${k}`))], b.trend.points.map((p: any) => [date(p.on), ...TREND.map((k) => p[k])]));
    const split = (key: string, title: string, first: string, rows: any[], name: (x: any) => string, person = false) => {
      const currencies = [...new Set(rows.flatMap((x) => x.amounts.map((a: any) => a.currency)))].sort() as string[];
      put(key, title, [first, t('rx_prospectsNew'), t('rx_prospectsQualified'), t('rx_opportunitiesNew'), t('rx_openNow'), t('won'), t('lost'), `${t('rx_winRate')} (%)`, ...(person ? [t('rx_calls'), t('rx_meetings'), t('rx_emailsSent')] : []),
        ...currencies.flatMap((c) => [`${t('rx_amountWon')} (${c})`, `${t('weighted')} (${c})`])],
      rows.map((x) => [name(x), x.prospects, x.qualified, x.opportunities, x.open, x.won, x.lost, x.winRate, ...(person ? [x.calls, x.meetings, x.emails] : []),
        ...currencies.flatMap((c) => { const a = x.amounts.find((y: any) => y.currency === c); return [a?.won ?? 0, a?.weighted ?? 0]; })]));
    };
    split('byUser', t('byOwner'), t('owner'), b.byUser, (x) => x.name ?? t('unassigned'), true);
    split('byCountry', t('rx_byCountry'), t('country'), b.byCountry, (x) => l.country(x.key));
    split('bySector', t('rx_bySector'), t('sector'), b.bySector, (x) => l.sector(x.key));
    put('byStage', t('byStage'), [t('stage'), t('opportunities')], b.byStage.map((s: any) => [l.stage(s), s.count]));
    put('lossReasons', t('rx_lossReasons'), [t('reason'), t('lost')], b.lossReasons.map((x: any) => [x.reason ?? t('rx_otherReasons'), x.count]));
    if (b.targets) put('targets', t('rx_targets'), [t('rx_indicator'), t('rx_measured'), t('rx_target')], b.targets.map((x: any) => [`${t(`tg_${x.key}` as Key)}${x.percent ? ' (%)' : ''}`, x.value, x.target]));
    if (b.ai) put('ai', t('rx_ai'), [t('rx_agent'), t('rx_runs'), t('rx_errors'), t('rx_tokens'), t('rx_cost'), t('rx_unpriced')], b.ai.map((a: any) => [t(`ag_${a.agent}` as Key), a.runs, a.errors, a.tokens, a.costUsd, a.unpriced]));
  }
  if (r.forecast) put('forecast', t('rx_forecast'), [t('rx_expected'), t('currency'), t('opportunities'), t('rx_withoutAmount'), t('rx_totalAmount'), t('weighted')],
    r.forecast.rows.map((x: any) => [/^\d/.test(x.bucket) ? f.month(x.bucket) : t(`fb_${x.bucket}` as Key), x.currency, x.count, x.withoutAmount, x.total, x.weighted]));
  return out;
}

function Grid({ table }: { table: Table }) {
  const { t } = useT();
  const { number } = useFormat();
  if (!table.rows.length) return <p className="text-sm text-stone-500">{t('none')}</p>;
  return <div className="overflow-x-auto"><table className="w-full"><thead><tr>{table.head.map((h, i) => <th key={i} scope="col" className={i ? 'text-end!' : ''}>{h}</th>)}</tr></thead>
    <tbody className="divide-y divide-stone-100">{table.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className={j ? 'text-end tabular-nums whitespace-nowrap' : 'min-w-40'}>{c === null ? <span className="text-stone-500">{t('unknown')}</span> : typeof c === 'number' ? number(c) : <bdi>{c}</bdi>}</td>)}</tr>)}</tbody></table></div>;
}

function Tile({ label, value, before, note }: { label: string; value: string; before?: string; note?: string }) {
  return <div className="p-4"><dt className="text-sm text-stone-600">{label}</dt><dd className="mt-1 text-2xl font-semibold"><bdi>{value}</bdi></dd>{before && <dd className="text-xs text-stone-500">{before}</dd>}{note && <dd className="text-xs text-stone-500">{note}</dd>}</div>;
}

/** Colonnes par jour, semaine ou mois ; une seule mesure à la fois, donc une seule échelle. */
function Trend({ trend }: { trend: any }) {
  const { t, date } = useT();
  const f = useFormat();
  const [k, setK] = useState<(typeof TREND)[number]>('prospectsNew');
  const [on, setOn] = useState<number | null>(null);
  const points: any[] = trend.points, max = Math.max(...points.map((p) => p[k]));
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 5000, 10000].find((s) => max / s <= 4) ?? 100000, top = Math.max(step, Math.ceil(max / step) * step);
  const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step);
  const every = Math.ceil(points.length / 6);
  return (
    <>
      <Tabs value={k} options={TREND.map((x) => [x, t(`rx_${x}`)])} onChange={(v) => setK(v as typeof k)} />
      {max === 0 ? <p className="text-sm text-stone-500">{t('rx_nothing')}</p> : <div role="img" aria-label={`${t(`rx_${k}`)}. ${t('rx_seeTable')}`} className="flex gap-2 pt-10 text-xs text-stone-500">
        <div className="relative h-44 w-8 shrink-0">{ticks.map((v) => <span key={v} className="absolute end-0 translate-y-1/2 tabular-nums" style={{ bottom: `${(v / top) * 100}%` }}>{f.number(v)}</span>)}</div>
        <div className="min-w-0 flex-1">
          <div className="relative h-44" onPointerLeave={() => setOn(null)}>
            {ticks.map((v) => <span key={v} className={`absolute inset-x-0 border-t ${v ? 'border-stone-100' : 'border-stone-300'}`} style={{ bottom: `${(v / top) * 100}%` }} />)}
            <div className="absolute inset-0 flex">{points.map((p, i) => <div key={p.on} className="relative flex min-w-0 flex-1 items-end justify-center px-px" onPointerEnter={() => setOn(i)} onClick={() => setOn(i)}>
              <span className={`w-full max-w-6 rounded-t ${on === i ? 'bg-brand-900' : 'bg-brand-600'}`} style={{ height: `${(p[k] / top) * 100}%` }} />
              {on === i && <span className={`pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap rounded bg-stone-900 px-2 py-1 text-white ${i < points.length / 3 ? 'start-0' : i > (points.length * 2) / 3 ? 'end-0' : ''}`}>{t(`tu_${trend.unit}` as Key)} {date(p.on)} · <b>{f.number(p[k])}</b></span>}
            </div>)}</div>
          </div>
          <div className="mt-1 flex">{points.map((p, i) => <span key={p.on} className="relative h-4 min-w-0 flex-1">{i % every === 0 && <span className="absolute start-0 whitespace-nowrap">{f.short(p.on, trend.unit)}</span>}</span>)}</div>
        </div>
      </div>}
    </>
  );
}
const Bars = ({ table }: { table: Table }) => {
  const { t } = useT();
  const max = Math.max(1, ...table.rows.map((r) => r[1] as number));
  return table.rows.length ? <ul className="space-y-2 text-sm">{table.rows.map((r, i) => <li key={i} className="grid grid-cols-[minmax(0,11rem)_1fr_2.5rem] items-center gap-3"><bdi className="truncate" title={String(r[0])}>{r[0]}</bdi><span className="h-2"><span className="block h-full rounded-e bg-brand-600" style={{ width: `${((r[1] as number) / max) * 100}%` }} /></span><span className="text-end tabular-nums">{r[1]}</span></li>)}</ul> : <p className="text-sm text-stone-500">{t('none')}</p>;
};

function List({ title, d, to, detail }: { title: string; d: { count: number; items: any[] }; to: (x: any) => string; detail?: (x: any) => ReactNode }) {
  const { t } = useT();
  return <Section title={`${title} (${d.count})`}>{d.items.length ? <><ul className="space-y-2 text-sm">{d.items.map((x, i) => <li key={i} className="flex justify-between gap-3"><Link className="min-w-0 text-brand-700 hover:underline" to={to(x)}><bdi>{x.title}</bdi></Link><span className="shrink-0 text-end text-stone-600">{detail?.(x)}</span></li>)}</ul>{d.count > d.items.length && <p className="mt-3 text-xs text-stone-500">{t('rx_firstOnly')}</p>}</> : <p className="text-sm text-stone-500">{t('none')}</p>}</Section>;
}

function ReportView({ r, name, runId, children }: { r: any; name?: string; runId?: string; children?: ReactNode }) {
  const { t, lang, money, date, dateTime } = useT();
  const l = useLabels(), f = useFormat(), tables = useTables(r);
  const [error, setError] = useState<unknown>(null);
  const i = r.indicators, b = r.breakdown, fc = r.forecast, file = `${t('rx_file')}-${r.from}-${r.to}`;
  const filters = Object.entries({ [t('country')]: r.filters.country && l.country(r.filters.country), [t('sector')]: r.filters.sector && l.sector(r.filters.sector) }).filter(([, v]) => v);
  // L'export est journalisé d'abord : sans trace, pas de fichier.
  async function out(format: 'csv' | 'xlsx' | 'print', table?: Table) {
    setError(null);
    try { await api('POST', '/reports/exports', { from: r.from, to: r.to, format, table: table?.key, runId, ...r.filters }); } catch (e) { return setError(e); }
    if (format === 'print') window.print();
    else if (table) save(toCsv(table, lang), 'text/csv;charset=utf-8', `${file}-${table.key}.csv`);
    else save(toXlsx([{ key: 'info', title: t('rx_info'), head: [t('rx_file'), ''], rows: [[t('period'), f.range(r.from, r.to)], [t('rx_previous'), f.range(r.previousFrom, r.previousTo)], [t('rx_zone'), r.timeZone], [t('rx_scope'), t(r.scope === 'all' ? 'rx_scopeAll' : 'rx_scopeOwn')], ...filters.map(([k, v]): Cell[] => [k, v as string]), ...(fc ? [[t('confidence'), t(`cf_${fc.confidence}` as Key)]] : []), [t('rx_generated'), dateTime(r.generatedAt)]] }, ...Object.values(tables)], lang === 'ar') as BlobPart, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `${file}.xlsx`);
  }
  const sheet = (k: string, help?: string | null, children?: ReactNode) => {
    const table = tables[k]!;
    return <Section key={k} title={table.title} action={<button className="no-print text-sm text-brand-700 hover:underline" aria-label={`CSV : ${table.title}`} onClick={() => void out('csv', table)}>CSV</button>}>{help && <p className="mb-3 max-w-prose text-sm text-stone-600">{help}</p>}{children ?? <Grid table={table} />}</Section>;
  };
  const before = (v: number | null, unit = '') => `${t('rx_before')} ${v === null ? t('unknown') : f.number(v) + unit}`;
  return (
    <>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-stone-600">{name && <b className="text-stone-900"><bdi>{name}</bdi> · </b>}<bdi className="font-medium text-stone-900">{f.range(r.from, r.to)}</bdi><br />{t('rx_comparedTo')} <bdi>{f.range(r.previousFrom, r.previousTo)}</bdi>{filters.map(([k, v]) => <span key={k}> · {k} : <bdi>{v}</bdi></span>)}{r.scope === 'own' && <> · {t('rx_scopeOwn')}</>}<br />{t('rx_generated')} <bdi>{dateTime(r.generatedAt)}</bdi> ({r.timeZone})</p>
        <div className="no-print flex flex-wrap gap-2">{children}{Object.keys(tables).length > 0 && <button className="btn-2" onClick={() => void out('xlsx')}>Excel</button>}<button className="btn-2" onClick={() => void out('print')}>{t('rx_print')}</button></div>
      </div>
      <ErrorNote error={error} />
      <div className="space-y-5">
        {r.todo && r.todo.actions.length > 0 && <Section title={t('rx_actions')}><ol className="space-y-2 text-sm">{r.todo.actions.map((a: any) => <li key={a.key}><Link className="text-brand-700 hover:underline" to={ACTION_LINK[a.key]!}>{t(`ac_${a.key}` as Key)}</Link> : <b className="tabular-nums">{a.count}</b></li>)}</ol></Section>}
        {i && <>
          <dl className="card grid grid-cols-2 lg:grid-cols-4">
            {COUNTS.filter((k) => i[k]).map((k) => <Tile key={k} label={t(`rx_${k}`)} value={f.number(i[k].current)} before={before(i[k].previous)} />)}
            {RATES.filter((k) => i[k]).map((k) => <Tile key={k} label={t(`rx_${k}`)} value={i[k].current === null ? t('unknown') : `${f.number(i[k].current)} %`} before={before(i[k].previous, ' %')} note={`${t(`rb_${k}`)} ${i[k].basis}`} />)}
            <Tile label={t('rx_cycleDays')} value={i.cycleDays.current === null ? t('unknown') : f.number(i.cycleDays.current)} before={before(i.cycleDays.previous)} note={`${t('rb_cycleDays')} ${i.cycleDays.basis}`} />
          </dl>
          {i.undatedQualified > 0 && <Note>{t('rx_undatedQualified')} {i.undatedQualified}</Note>}
          {(['created', 'won'] as const).some((k) => i.amounts[k].length) && <div className="grid items-start gap-5 lg:grid-cols-2">{(['created', 'won'] as const).map((k) => <Section key={k} title={t(k === 'won' ? 'rx_amountWon' : 'rx_amountCreated')}>{i.amounts[k].length ? <ul className="space-y-2">{i.amounts[k].map((a: any) => <li key={a.currency} className="flex flex-wrap items-baseline justify-between gap-2"><bdi className="text-lg font-semibold">{money(a.current, a.currency)}</bdi><span className="text-sm text-stone-600">{t('rx_before')} <bdi>{money(a.previous, a.currency)}</bdi>{a.withoutAmount > 0 && <> · {t('rx_withoutAmount')} : {a.withoutAmount}</>}</span></li>)}</ul> : <p className="text-sm text-stone-500">{t('none')}</p>}</Section>)}</div>}
        </>}
        {b && sheet('trend', null, <><Trend trend={b.trend} /><details className="mt-3 text-sm"><summary className="cursor-pointer text-brand-700">{t('rx_seeTable')}</summary><Grid table={tables.trend!} /></details></>)}
        {fc && sheet('forecast', null, <>
          <Note>{t('rx_estimate')} <b>{t('confidence')} : {t(`cf_${fc.confidence}` as Key)}</b></Note>
          <Grid table={tables.forecast!} />
          <h3 className="mt-5 mb-2 text-sm font-medium">{t('rx_assumptions')}</h3>
          <ul className="max-w-prose list-disc space-y-1 ps-5 text-sm text-stone-600">
            <li>{t('ha_weighted')}</li>
            <li>{t('ha_probability')} <b>{fc.averageProbability === null ? t('unknown') : `${f.number(fc.averageProbability)} %`}</b>. {t('ha_observed')} <b>{fc.observedWinRate === null ? t('unknown') : `${f.number(fc.observedWinRate)} %`}</b> ({t('rb_winRate')} {fc.closed}).</li>
            <li>{t('ha_complete')} <b><bdi>{fc.complete} / {fc.open}</bdi></b>. {t('rx_withoutAmount')} : {fc.withoutAmount}. {t('fb_undated')} : {fc.undated}. {t('fb_overdue')} : {fc.overdue}.</li>
            <li>{t('ha_confidence')}</li>
          </ul></>)}
        {b && <>
          {(r.scope === 'all' || b.byUser.length > 0) && sheet('byUser')}
          {sheet('byCountry')}{sheet('bySector')}
          <div className="grid items-start gap-5 lg:grid-cols-2">{sheet('byStage', t('rx_stageNow'), <Bars table={tables.byStage!} />)}{sheet('lossReasons', null, <Bars table={tables.lossReasons!} />)}</div>
          {b.targets && sheet('targets', t('rx_targetsHelp'))}
          {b.ai && sheet('ai', t('rx_aiHelp'))}
        </>}
        {r.news && <div className="grid items-start gap-5 lg:grid-cols-2">
          <List title={t('rx_opportunitiesNew')} d={r.news.opportunities} to={() => '/pipeline'} detail={(x) => <><bdi>{x.companyName}</bdi>{x.amount !== null && <> · <bdi>{money(x.amount, x.currency)}</bdi></>}</>} />
          <List title={t('rx_prospectsNew')} d={r.news.prospects} to={(x) => `/prospects/${x.id}`} detail={(x) => x.countryCode && l.country(x.countryCode)} />
          {r.news.tenders && <List title={t('rx_tendersNew')} d={r.news.tenders} to={(x) => `/tenders/${x.id}`} detail={(x) => (x.deadlineOn ? date(x.deadlineOn) : t('noDeadline'))} />}
        </div>}
        {r.todo && <div className="grid items-start gap-5 lg:grid-cols-2">
          <List title={t('ac_overdueTasks')} d={r.todo.overdueTasks} to={(x) => (x.prospectId ? `/prospects/${x.prospectId}` : '/tasks')} detail={(x) => dateTime(x.dueAt)} />
          <List title={t('rx_meetingsToday')} d={r.todo.meetings} to={(x) => `/prospects/${x.id}`} detail={(x) => dateTime(x.occurredAt)} />
          <List title={t('ac_followUps')} d={r.todo.followUps} to={(x) => `/prospects/${x.id}`} detail={(x) => x.grade} />
          <List title={t('priority')} d={r.todo.priority} to={(x) => `/prospects/${x.id}`} detail={(x) => x.score !== null && f.number(x.score)} />
        </div>}
        {(i || b) && <details className="card p-4 text-sm"><summary className="cursor-pointer font-medium">{t('rx_method')}</summary><ul className="mt-3 max-w-prose list-disc space-y-1 ps-5 text-stone-600">{(['me_period', 'me_qualified', 'me_win', 'me_conversion', 'me_replies', 'me_owner', 'me_currency', 'me_unknown'] as const).map((k) => <li key={k}>{t(k)}</li>)}</ul></details>}
      </div>
    </>
  );
}

function ScheduleForm({ filters, onClose, onDone }: { filters: Record<string, string>; onClose: () => void; onDone: () => void }) {
  const { t } = useT();
  const l = useLabels();
  const [weekly, setWeekly] = useState(false);
  const [sections, setSections] = useState<string[]>(['indicators', 'news', 'todo']);
  const create = useAction((v: any) => api('POST', '/reports/schedules', { name: v.name, frequency: v.frequency, weekday: weekly ? Number(v.weekday) : null, hour: Number(v.hour), timeZone: zone, sections, filters }), onDone);
  const kept = [filters.country && l.country(filters.country), filters.sector && l.sector(filters.sector), filters.assignedTo && t('rx_ownerFilter')].filter(Boolean);
  return (
    <Modal title={t('rx_schedule')} onClose={onClose}>
      <Form action={create} onCancel={onClose} onSubmit={create.mutate}>
        <p className="text-sm text-stone-600">{t('rx_scheduleHelp')}</p>
        <Input label={t('name')} name="name" required minLength={2} maxLength={120} />
        <Select label={t('frequency')} name="frequency" options={[['daily', t('rx_daily')], ['weekly', t('rx_weekly')]]} value={weekly ? 'weekly' : 'daily'} onChange={(e) => setWeekly(e.target.value === 'weekly')} />
        <div className="grid grid-cols-2 gap-3">
          {weekly && <Select label={t('rx_weekday')} name="weekday" options={l.options('wd', ['1', '2', '3', '4', '5', '6', '7'])} />}
          <Select label={`${t('rx_hour')} (${zone})`} name="hour" defaultValue="7" options={Array.from({ length: 24 }, (_, h): [string, string] => [String(h), `${String(h).padStart(2, '0')}:00`])} />
        </div>
        <fieldset><legend className="mb-1 text-sm font-medium">{t('rx_content')}</legend>{SECTIONS.map((s) => <label key={s} className="flex items-center gap-2 py-0.5 text-sm"><input type="checkbox" className="size-4 accent-brand-700" checked={sections.includes(s)} onChange={() => setSections((v) => (v.includes(s) ? v.filter((x) => x !== s) : [...v, s]))} />{t(`rx_${s}`)}</label>)}</fieldset>
        {kept.length > 0 && <p className="text-sm">{t('rx_keptFilters')} {kept.join(', ')}</p>}
      </Form>
    </Modal>
  );
}

function Schedules() {
  const { t, dateTime } = useT();
  const query = useGet<any[]>('/reports/schedules');
  const run = useAction((id: string) => api('POST', `/reports/schedules/${id}/run`));
  const update = useAction(({ id, ...b }: any) => api('PATCH', `/reports/schedules/${id}`, b));
  const remove = useAction((id: string) => api('DELETE', `/reports/schedules/${id}`));
  return (
    <>
      <ErrorNote error={run.error ?? update.error ?? remove.error} />
      {run.data && <Note>{t('rx_produced')} <Link className="underline" to={`/reports/runs/${run.data.id}`}>{t('rx_open')}</Link></Note>}
      <Load query={query}>{(all) => (all.length ? <ul className="space-y-4">{all.map((s) => (
        <li key={s.id} className="card flex flex-wrap items-start justify-between gap-3 p-4">
          <div className="min-w-0 text-sm text-stone-600"><h2 className="text-base font-medium text-stone-900"><bdi>{s.name}</bdi></h2>
            <p>{t(`rx_${s.frequency}` as Key)}{s.weekday && <> · {t(`wd_${s.weekday}` as Key)}</>} · <bdi>{String(s.hour).padStart(2, '0')}:00</bdi> ({s.timeZone})</p><p>{s.sections.map((x: string) => t(`rx_${x}` as Key)).join(', ')}</p>
            <p>{s.isActive ? <>{t('nextRun')} : <bdi>{dateTime(s.nextRunAt)}</bdi></> : t('inactive')}</p>{s.lastError && <p className="text-red-700">{t('rx_failed')}</p>}</div>
          <div className="flex flex-wrap gap-2"><button className="btn" disabled={run.isPending} onClick={() => run.mutate(s.id)}>{t('runNow')}</button><button className="btn-2" onClick={() => update.mutate({ id: s.id, isActive: !s.isActive })}>{t(s.isActive ? 'deactivate' : 'activate')}</button><button className="btn-2" onClick={() => { if (confirm(t('confirmDelete'))) remove.mutate(s.id); }}>{t('delete')}</button></div>
        </li>))}</ul> : <p className="card p-6 text-sm text-stone-500">{t('rx_noSchedule')}</p>)}</Load>
    </>
  );
}

function Runs() {
  const { t, dateTime } = useT();
  const f = useFilters(), { range } = useFormat();
  const query = useGet<Page>(`/reports/runs${qs({ page: f.get('page') })}`);
  return <Load query={query}>{(d) => <DataTable head={[t('name'), t('period'), t('date')]} data={d} filters={f} row={(x) => <tr key={x.id}><td><Link className="font-medium text-brand-700 hover:underline" to={`/reports/runs/${x.id}`}><bdi>{x.name}</bdi></Link></td><td><bdi>{range(x.from, x.to)}</bdi></td><td className="whitespace-nowrap">{dateTime(x.createdAt)}</td></tr>} />}</Load>;
}

function Live() {
  const { t } = useT();
  const l = useLabels(), f = useFilters(), can = useCan();
  const [, setParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  const team = useGet<Page>('/users?pageSize=100', can('crm:read_all') && can('users:read')).data?.items ?? [];
  const p = f.get('p') || '30', custom = p === 'custom';
  const [from, to] = custom ? [f.get('from'), f.get('to')] : preset(p);
  const filters = Object.fromEntries((['country', 'sector', 'assignedTo'] as const).map((k) => [k, f.get(k)]).filter(([, v]) => v));
  const ready = !!from && !!to && from <= to;
  const query = useGet(`/reports${qs({ from, to, timeZone: zone, ...filters })}`, ready);
  // Passer aux dates libres part de la période affichée.
  const choose = (v: string) => setParams((o) => { const n = new URLSearchParams(o); n.set('p', v); if (v === 'custom') { n.set('from', from!); n.set('to', to!); } return n; }, { replace: true });
  return (
    <>
      <div className="no-print mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4 xl:grid-cols-6">
        <Select label={t('period')} value={p} onChange={(e) => choose(e.target.value)} options={[...['7', '30', '90'].map((d): [string, string] => [d, `${d} ${t('daysShort')}`]), ...l.options('pp', ['month', 'lastMonth', 'year', 'custom'])]} />
        {custom && <><Input label={t('rx_from')} type="date" value={from} max={to} onChange={(e) => f.set('from', e.target.value)} /><Input label={t('rx_to')} type="date" value={to} min={from} onChange={(e) => f.set('to', e.target.value)} /></>}
        {team.length > 0 && <Select label={t('owner')} empty={t('all')} value={f.get('assignedTo')} options={team.map((u) => [u.id, u.fullName])} onChange={(e) => f.set('assignedTo', e.target.value)} />}
        <Select label={t('country')} empty={t('all')} value={f.get('country')} options={l.countries} onChange={(e) => f.set('country', e.target.value)} />
        <Select label={t('sector')} empty={t('all')} value={f.get('sector')} options={l.sectors} onChange={(e) => f.set('sector', e.target.value)} />
      </div>
      {ready ? <Load query={query}>{(r) => <ReportView r={r}><button className="btn" onClick={() => setOpen(true)}>{t('rx_schedule')}</button></ReportView>}</Load> : <Note>{t('rx_badPeriod')}</Note>}
      {open && <ScheduleForm filters={filters} onClose={() => setOpen(false)} onDone={() => { setOpen(false); f.set('tab', 'schedules'); }} />}
    </>
  );
}

export function ReportsPage() {
  const { t } = useT();
  const f = useFilters(), tab = f.get('tab') || 'live';
  return <><Header title={t('reports')} /><div className="no-print"><Tabs value={tab} options={[['live', t('rx_live')], ['runs', t('rx_received')], ['schedules', t('rx_scheduled')]]} onChange={(v) => f.set('tab', v === 'live' ? '' : v)} /></div>
    {tab === 'runs' ? <Runs /> : tab === 'schedules' ? <Schedules /> : <Live />}</>;
}
export function ReportRunPage() {
  const { t } = useT();
  const { id } = useParams();
  const query = useGet(`/reports/runs/${id}`);
  return <><Header title={t('reports')}><Link className="btn-2 no-print" to="/reports?tab=runs">{t('rx_received')}</Link></Header><Load query={query}>{(x) => <ReportView r={x.data} name={x.name} runId={x.id} />}</Load></>;
}
