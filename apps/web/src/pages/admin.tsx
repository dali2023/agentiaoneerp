import { useState } from 'react';
import { api, CRITERIA, qs, useGet, useReference, useSession, type Page } from '../api';
import { useT, type Key } from '../i18n';
import { DataTable, ErrorNote, Form, Header, Input, Load, Modal, SearchBox, Select, useAction, useFilters, useLabels } from '../ui';

const ROLES = ['sales_rep', 'sales_manager', 'sales_director', 'intelligence_analyst', 'approver', 'viewer', 'tenant_admin'];

export function UsersPage() {
  const { t, dateTime } = useT();
  const l = useLabels();
  const me = useSession((s) => s.me)!;
  const f = useFilters();
  const [adding, setAdding] = useState(false);
  const query = useGet<Page>(`/users${qs(f.all)}`);
  const add = useAction(({ role, ...v }: any) => api('POST', '/users', { ...v, roles: [role] }), () => setAdding(false));
  const update = useAction(({ id, ...b }: any) => api('PATCH', `/users/${id}`, b));
  return (
    <>
      <Header title={t('users')}><button className="btn" onClick={() => setAdding(true)}>{t('newUser')}</button></Header>
      <div className="mb-4 max-w-sm"><SearchBox filters={f} /></div>
      <ErrorNote error={update.error} />
      <Load query={query}>{(data) => <DataTable head={[t('name'), t('role'), t('status'), t('date'), t('action')]} data={data} filters={f} row={(u) => (
        <tr key={u.id}><td><b className="font-medium">{u.fullName}</b><br /><span className="text-stone-600" dir="ltr">{u.email}</span></td><td>{u.roles.map((r: string) => t(`r_${r}` as Key)).join(', ')}</td><td>{t(u.isActive ? 'active' : 'inactive')}</td><td>{u.lastLoginAt && dateTime(u.lastLoginAt)}</td>
          <td>{u.id !== me.id && <button className="btn-2" disabled={update.isPending} onClick={() => update.mutate({ id: u.id, isActive: !u.isActive })}>{t(u.isActive ? 'deactivate' : 'activate')}</button>}</td></tr>)} />}</Load>
      {adding && <Modal title={t('newUser')} onClose={() => setAdding(false)}><Form action={add} onCancel={() => setAdding(false)} onSubmit={add.mutate}>
        <Input label={t('name')} name="fullName" required minLength={2} /><Input label={t('email')} name="email" type="email" required autoComplete="off" />
        <Input label={t('password')} name="password" type="password" required minLength={12} autoComplete="new-password" help={t('passwordHelp')} dir="ltr" />
        <div className="grid gap-4 sm:grid-cols-2"><Select label={t('role')} name="role" options={l.options('r', ROLES)} /><Select label={t('language')} name="language" options={[['fr', 'Français'], ['ar', 'العربية'], ['en', 'English']]} /></div></Form></Modal>}
    </>
  );
}

export function ScoringPage() {
  const { t } = useT();
  return <><Header title={t('weightsTitle')} /><Load query={useReference()}>{(r) => <Weights initial={r.weights} />}</Load></>;
}
function Weights({ initial }: { initial: Record<string, number> }) {
  const { t } = useT();
  const [w, setW] = useState(initial);
  const save = useAction((v: typeof w) => api('PUT', '/scoring/weights', v));
  const total = CRITERIA.reduce((s, c) => s + (w[c] || 0), 0);
  return (
    <form className="card max-w-lg space-y-4 p-5" onSubmit={(e) => { e.preventDefault(); save.mutate(w); }}>
      <p className="text-sm text-stone-600">{t('weightsHelp')}</p>
      {CRITERIA.map((c) => <Input key={c} label={t(`c_${c}` as Key)} type="number" min={0} max={100} step={1} required value={Number.isNaN(w[c]) ? '' : w[c]} onChange={(e) => { save.reset(); setW({ ...w, [c]: e.target.valueAsNumber }); }} />)}
      <ErrorNote error={save.error} />
      <div className="flex items-center justify-between"><p className={`font-medium ${total === 100 ? '' : 'text-red-700'}`}>{t('total')} : {total} / 100</p><span className="flex items-center gap-3">{save.isSuccess && <span role="status" className="text-sm text-brand-700">{t('saved')}</span>}<button className="btn" disabled={total !== 100 || save.isPending}>{t('save')}</button></span></div>
    </form>
  );
}

export function AuditPage() {
  const { t, dateTime } = useT();
  const f = useFilters();
  const query = useGet<Page>(`/audit-logs${qs(f.all)}`);
  return (
    <>
      <Header title={t('audit')} />
      <div className="mb-4 max-w-sm"><SearchBox filters={f} /></div>
      <Load query={query}>{(data) => <DataTable head={[t('date'), t('users'), t('action'), t('details')]} data={data} filters={f} row={(a) => (
        <tr key={a.id}><td className="whitespace-nowrap">{dateTime(a.createdAt)}</td><td>{a.userName ?? '—'}</td><td><code dir="ltr" className="text-xs">{a.action}</code></td><td><code dir="ltr" className="block max-w-md break-words text-xs text-stone-600">{Object.keys(a.details).length ? JSON.stringify(a.details) : ''}</code></td></tr>)} />}</Load>
    </>
  );
}
