import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, qs, useCan, useGet, type Page } from '../api';
import { useT, type Key } from '../i18n';
import { DataTable, ExternalLink, Form, Header, Input, Load, Modal, SearchBox, Section, Select, Textarea, useAction, useFilters, useLabels, Verified } from '../ui';

const VERIF = ['unverified', 'estimated', 'confirmed', 'unknown'];

function CompanyForm({ company, onClose }: { company?: any; onClose: () => void }) {
  const { t } = useT();
  const l = useLabels();
  const nav = useNavigate();
  const [pending, setPending] = useState<any>(null);
  const action = useAction((v: any) => (company ? api('PATCH', `/companies/${company.id}`, v) : api('POST', '/companies', v)), (c) => { onClose(); if (!company) nav(`/companies/${c.id}`); });
  const dup = action.error instanceof ApiError && action.error.code === 'possible_duplicate' ? action.error.details.duplicates : null;
  return (
    <Modal title={t(company ? 'editCompany' : 'newCompany')} onClose={onClose}>
      <Form action={dup ? { ...action, error: null } : action} onCancel={onClose} onSubmit={(v) => { setPending(v); action.mutate(v); }}>
        <Input label={t('name')} name="name" required minLength={2} defaultValue={company?.name} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Select label={t('country')} name="countryCode" empty={t('unknown')} options={l.countries} defaultValue={company?.countryCode ?? ''} />
          <Input label={t('city')} name="city" defaultValue={company?.city} />
          <Select label={t('sector')} name="sectorKey" empty={t('unknown')} options={l.sectors} defaultValue={company?.sectorKey ?? ''} />
          <Select label={t('type')} name="companyType" empty={t('unknown')} options={l.options('ct', ['public', 'private', 'association', 'other'])} defaultValue={company?.companyType ?? ''} />
          <Input label={t('website')} name="website" type="url" placeholder="https://" defaultValue={company?.website} />
          <Input label={t('source')} name="sourceUrl" type="url" placeholder="https://" defaultValue={company?.sourceUrl} />
        </div>
        <Select label={t('verification')} name="verificationStatus" options={l.options('v', VERIF)} defaultValue={company?.verificationStatus ?? 'unverified'} />
        <Textarea label={t('description')} name="description" defaultValue={company?.description} />
        {dup && (
          <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
            <p className="font-medium">{t('duplicateTitle')}</p><p className="mt-1">{t('duplicateText')}</p>
            <ul className="my-2 space-y-1">{dup.map((d: any) => <li key={d.id}><Link className="font-medium underline" to={`/companies/${d.id}`}>{d.name}</Link> · {l.country(d.countryCode)} · {t(`m_${d.match}` as Key)}</li>)}</ul>
            <button type="button" className="btn-2" onClick={() => action.mutate({ ...pending, confirmDuplicate: true })}>{t('createAnyway')}</button>
          </div>
        )}
      </Form>
    </Modal>
  );
}

export function CompaniesPage() {
  const { t } = useT();
  const l = useLabels();
  const can = useCan();
  const f = useFilters();
  const [adding, setAdding] = useState(false);
  const query = useGet<Page>(`/companies${qs(f.all)}`);
  return (
    <>
      <Header title={t('companies')}>{can('companies:write') && <button className="btn" onClick={() => setAdding(true)}>{t('newCompany')}</button>}</Header>
      <div className="mb-4 grid gap-3 sm:grid-cols-3">
        <SearchBox filters={f} />
        <Select label={t('country')} empty={t('all')} options={l.countries} value={f.get('country')} onChange={(e) => f.set('country', e.target.value)} />
        <Select label={t('sector')} empty={t('all')} options={l.sectors} value={f.get('sector')} onChange={(e) => f.set('sector', e.target.value)} />
      </div>
      <Load query={query}>{(data) => <DataTable head={[t('name'), t('country'), t('sector'), t('contacts'), t('verification')]} data={data} filters={f} row={(c) => (
        <tr key={c.id}><td><Link className="font-medium text-brand-700 hover:underline" to={`/companies/${c.id}`}>{c.name}</Link></td><td>{l.country(c.countryCode)}</td><td>{l.sector(c.sectorKey)}</td><td>{c.contactCount}</td><td><Verified status={c.verificationStatus} /></td></tr>)} />}</Load>
      {adding && <CompanyForm onClose={() => setAdding(false)} />}
    </>
  );
}

export function CompanyPage() {
  const { id } = useParams();
  const { t, date } = useT();
  const l = useLabels();
  const can = useCan();
  const nav = useNavigate();
  const [modal, setModal] = useState<'edit' | 'contact' | 'prospect' | null>(null);
  const query = useGet(`/companies/${id}`);
  const addContact = useAction((v: any) => api('POST', '/contacts', { ...v, companyId: id }), () => setModal(null));
  const addProspect = useAction((v: any) => api('POST', '/prospects', { ...v, companyId: id }), (p) => nav(`/prospects/${p.id}`));
  return (
    <Load query={query}>{(c) => (
      <>
        <Header title={c.name}>
          {can('companies:write') && <button className="btn-2" onClick={() => setModal('edit')}>{t('editCompany')}</button>}
          {can('crm:write') && <button className="btn" onClick={() => setModal('prospect')}>{t('toProspect')}</button>}
        </Header>
        <div className="grid items-start gap-5 lg:grid-cols-2">
          <Section title={t('information')}><CompanyInfo c={c} /></Section>
          <Section title={t('contacts')} action={can('companies:write') && <button className="btn-2" onClick={() => setModal('contact')}>{t('add')}</button>}><Contacts items={c.contacts} /></Section>
        </div>
        {modal === 'edit' && <CompanyForm company={c} onClose={() => setModal(null)} />}
        {modal === 'prospect' && <Modal title={t('toProspect')} onClose={() => setModal(null)}><Form action={addProspect} onCancel={() => setModal(null)} onSubmit={addProspect.mutate}><Textarea label={t('needs')} name="needs" /></Form></Modal>}
        {modal === 'contact' && <Modal title={t('newContact')} onClose={() => setModal(null)}>
          <Form action={addContact} onCancel={() => setModal(null)} onSubmit={addContact.mutate}>
            <Input label={t('name')} name="fullName" required minLength={2} /><Input label={t('jobTitle')} name="jobTitle" />
            <div className="grid gap-4 sm:grid-cols-2"><Input label={t('email')} name="email" type="email" /><Input label={t('phone')} name="phone" type="tel" /></div>
            <Input label={t('source')} name="sourceUrl" type="url" placeholder="https://" />
            <Select label={t('verification')} name="verificationStatus" options={l.options('v', VERIF)} />
          </Form></Modal>}
        <p className="mt-4 text-xs text-stone-500">{date(c.collectedAt)}</p>
      </>)}</Load>
  );
}

export function CompanyInfo({ c }: { c: any }) {
  const { t } = useT();
  const l = useLabels();
  const rows: [Key, React.ReactNode][] = [
    ['country', [c.city, l.country(c.countryCode)].filter(Boolean).join(', ')], ['sector', l.sector(c.sectorKey)], ['type', c.companyType && t(`ct_${c.companyType}` as Key)],
    ['website', c.website && <ExternalLink href={c.website} />], ['description', c.description && <span className="whitespace-pre-line">{c.description}</span>], ['source', c.sourceUrl && <ExternalLink href={c.sourceUrl} />], ['verification', <Verified status={c.verificationStatus} />],
  ];
  return <dl className="space-y-2.5 text-sm">{rows.map(([k, v]) => <div key={k} className="grid grid-cols-[8rem_1fr] gap-3"><dt className="text-stone-500">{t(k)}</dt><dd>{v || <span className="text-stone-500">{t('unknown')}</span>}</dd></div>)}</dl>;
}

export function Contacts({ items }: { items: any[] }) {
  const { t } = useT();
  const can = useCan();
  const stop = useAction((id: string) => api('POST', `/contacts/${id}/opt-out`));
  if (!items.length) return <p className="text-sm text-stone-500">{t('none')}</p>;
  return <ul className="divide-y divide-stone-100">{items.map((k) => (
    <li key={k.id} className="py-2.5 text-sm first:pt-0 last:pb-0">
      <div className="flex justify-between gap-3"><span><b className="font-medium">{k.fullName}</b>{k.jobTitle && <span className="text-stone-600"> · {k.jobTitle}</span>}</span><Verified status={k.verificationStatus} /></div>
      <div className="mt-0.5 flex flex-wrap gap-x-4">{k.email && <a dir="ltr" className="text-brand-700" href={`mailto:${k.email}`}>{k.email}</a>}{k.phone && <a dir="ltr" className="text-brand-700" href={`tel:${k.phone}`}>{k.phone}</a>}{!k.email && !k.phone && <span className="text-stone-500">{t('unknown')}</span>}
        {k.optedOut ? <span className="text-xs font-medium text-red-700">{t('optedOut')}</span> : k.email && can('companies:write') && <button className="text-xs text-stone-600 underline" disabled={stop.isPending} onClick={() => { if (confirm(t('confirmOptOut'))) stop.mutate(k.id); }}>{t('optOut')}</button>}</div>
    </li>))}</ul>;
}
