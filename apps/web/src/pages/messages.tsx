import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, qs, useCan, useGet, type Page } from '../api';
import { useLang, useT, type Key } from '../i18n';
import { DataTable, ErrorNote, ExternalLink, Form, Header, Input, Load, Modal, Note, Pager, Score, Section, Select, Tabs, Textarea, useAction, useFilters, useLabels, Verified } from '../ui';

const LANGS: [string, string][] = [['fr', 'Français'], ['ar', 'العربية'], ['en', 'English']];
const BUSY = ['drafting', 'approved', 'sending'];
const TONE: Record<string, string> = { sent: 'text-brand-700', pending: 'text-amber-800', approved: 'text-brand-700', failed: 'text-red-700', uncertain: 'text-red-700', rejected: 'text-red-700' };
export const MessageStatus = ({ s }: { s: string }) => { const { t } = useT(); return <span className={`font-medium ${TONE[s] ?? 'text-stone-600'}`}>{t(`mg_${s}` as Key)}</span>; };
const REPLY_TONE: Record<string, string> = { reply: 'text-brand-700', stop: 'text-red-700', bounce: 'text-red-700' };
const ReplyKind = ({ k }: { k: string }) => { const { t } = useT(); return <span className={`font-medium ${REPLY_TONE[k] ?? 'text-stone-600'}`}>{t(`rp_${k}` as Key)}</span>; };
function Reply({ r }: { r: any }) {
  const { t, dateTime } = useT();
  return (
    <div className="text-sm">
      <p><ReplyKind k={r.kind} /> · <bdi>{dateTime(r.receivedAt)}</bdi></p>
      {r.kind !== 'bounce' && <p className="text-xs text-stone-500">{r.fromName && <bdi>{r.fromName} </bdi>}<bdi dir="ltr">{r.fromAddress}</bdi>{r.matchedBy === 'address' && <> · {t('matchedByAddress')}</>}</p>}
      {r.subject && <p className="mt-1 font-medium"><bdi>{r.subject}</bdi></p>}
      {r.body && <p dir="auto" className="mt-1 whitespace-pre-line [overflow-wrap:anywhere]">{r.body}</p>}
      {r.attachments.length > 0 && <p className="mt-1 text-xs text-stone-600">{t('attachmentsInMailbox')} <bdi>{r.attachments.join(', ')}</bdi></p>}
    </div>
  );
}
function Replies() {
  const { t } = useT();
  const f = useFilters();
  const query = useGet<Page>(`/email/replies${qs({ page: f.get('page') })}`);
  return <Load query={query}>{(d) => d.items.length ? <div className="card max-w-3xl"><ul className="divide-y divide-stone-100">{d.items.map((r: any) => <li key={r.id} className="p-4"><p className="mb-1"><Link className="font-medium text-brand-700 hover:underline" to={`/messages/${r.messageId}`}>{r.companyName}</Link></p><Reply r={r} /></li>)}</ul><Pager data={d} filters={f} /></div> : <p className="text-sm text-stone-500">{t('noReplies')}</p>}</Load>;
}
const rtl = (lang: string) => (lang === 'ar' ? 'rtl' : 'ltr');

/** Le message tel qu'il partira, signature et mention de désinscription comprises. */
function Mail({ s, lang }: { s: any; lang: string }) {
  const { t } = useT();
  return (
    <div className="rounded-md border border-stone-200">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 border-b border-stone-200 bg-stone-50 px-4 py-3 text-sm">
        <dt className="text-stone-600">{t('mailTo')}</dt><dd className="break-words"><bdi>{s.to.name}</bdi> <bdi dir="ltr" className="font-medium">{s.to.address}</bdi></dd>
        <dt className="text-stone-600">{t('mailFrom')}</dt><dd className="break-words"><bdi>{s.from.name}</bdi> <bdi dir="ltr">{s.from.address}</bdi></dd>
        <dt className="text-stone-600">{t('mailSubject')}</dt><dd className="font-medium"><bdi>{s.subject}</bdi></dd>
      </dl>
      <p dir={rtl(lang)} className="whitespace-pre-line [overflow-wrap:anywhere] px-4 py-3 text-sm">{s.text}</p>
    </div>
  );
}

function Evidence({ m }: { m: any }) {
  const { t } = useT();
  const used = m.usedFacts.map((i: number) => m.facts[i]).filter(Boolean);
  if (!m.aiGenerated) return null;
  return (
    <div className="text-sm">
      {m.rationale && <p><b className="font-medium">{t('rationale')} : </b><bdi>{m.rationale}</bdi></p>}
      <details className="mt-2"><summary className="cursor-pointer text-stone-600">{t('factsUsed')} ({used.length})</summary>
        {used.length ? <ul className="mt-2 space-y-2">{used.map((f: any, i: number) => <li key={i} className="border-s-2 border-stone-300 ps-3"><p className="text-xs text-stone-500">{t(`ft_${f.type}` as Key)}</p><p className="whitespace-pre-line break-words"><bdi>{f.text}</bdi></p>{f.url && <ExternalLink href={f.url} />}</li>)}</ul> : <p className="mt-2 text-stone-500">{t('none')}</p>}</details>
    </div>
  );
}
function Risk({ a }: { a: any }) {
  const { t } = useT();
  const c = a.risk === 'high' ? 'bg-red-100 text-red-900' : a.risk === 'medium' ? 'bg-amber-100 text-amber-900' : 'bg-brand-100 text-brand-900';
  return <div className="flex flex-wrap items-center gap-2 text-sm"><span className={`rounded px-2 py-0.5 font-medium ${c}`}>{t(`rk_${a.risk}` as Key)}</span><span className="text-stone-600">{a.riskReasons.map((r: string) => t(`rr_${r}` as Key)).join(' · ')}</span></div>;
}

export function MessageForm({ prospectId, contacts = [], lead, onClose }: { prospectId?: string; contacts?: any[]; lead?: any; onClose: () => void }) {
  const { t } = useT();
  const l = useLabels();
  const nav = useNavigate();
  const lang = useLang((s) => s.lang);
  const ai = useGet('/ai/status', useCan()('ai:run'));
  const [useAi, setUseAi] = useState<boolean | null>(null);
  const withAi = useAi ?? !!ai.data?.configured;
  const reachable = contacts.filter((k) => k.email && !k.optedOut);
  const action = useAction((v: any) => api('POST', '/messages', { ...v, ...(lead ? { leadId: lead.id } : { prospectId }), useAi: withAi }), (m) => nav(`/messages/${m.id}`));
  return (
    <Modal title={t('newMessage')} onClose={onClose}>
      {!lead && !reachable.length ? <p className="text-sm">{t('noReachable')}</p> : (
        <Form action={action} submit={t(withAi ? 'prepare' : 'writeMyself')} onCancel={onClose} onSubmit={(v) => action.mutate(v)}>
          {lead ? <p className="text-sm"><span className="text-stone-600">{t('mailTo')} : </span><bdi>{lead.fullName}</bdi> <bdi dir="ltr">{lead.email}</bdi></p> : <Select label={t('recipient')} name="contactId" options={reachable.map((k) => [k.id, `${k.fullName}${k.jobTitle ? ` · ${k.jobTitle}` : ''}`])} />}
          <div className="grid gap-4 sm:grid-cols-2"><Select label={t('messageKind')} name="kind" options={l.options('mk', ['prospecting', 'follow_up'])} /><Select label={t('language')} name="language" options={LANGS} defaultValue={lang} /></div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-brand-700" checked={withAi} disabled={!ai.data?.configured} onChange={(e) => setUseAi(e.target.checked)} />{t('draftWithAi')}</label>
          {withAi ? <><Textarea label={`${t('instructions')} (${t('optional')})`} name="instructions" maxLength={2000} /><p className="text-xs text-stone-500">{t('draftPrivacy')}</p></> : !ai.data?.configured && <p className="text-xs text-stone-500">{t('aiOff')}</p>}
        </Form>)}
    </Modal>
  );
}

export function MessagesPage() {
  const { t, dateTime } = useT();
  const f = useFilters();
  const tab = f.get('tab') || 'to_review';
  const query = useGet<Page>(`/messages${qs({ status: tab === 'all' ? '' : tab, page: f.get('page') })}`, !['follow', 'replies'].includes(tab), (d) => !!d?.items.some((m) => BUSY.includes(m.status)));
  return (
    <>
      <Header title={t('messages')} />
      <Tabs value={tab} onChange={(v) => f.set('tab', v)} options={[['to_review', t('tabDrafts')], ['pending', t('mg_pending')], ['outgoing', t('tabSent')], ['replies', t('replies')], ['all', t('all')], ['follow', t('followUps')]]} />
      {tab === 'follow' ? <FollowUps /> : tab === 'replies' ? <Replies /> : <Load query={query}>{(d) => <DataTable head={[t('company'), t('recipient'), t('mailSubject'), t('status'), t('date')]} data={d} filters={f} row={(m) => (
        <tr key={m.id}><td><Link className="font-medium text-brand-700 hover:underline" to={`/messages/${m.id}`}>{m.companyName}</Link></td><td>{m.contactName}</td><td><bdi>{m.subject || '…'}</bdi></td><td><MessageStatus s={m.status} />{m.reply && <> · <ReplyKind k={m.reply} /></>}</td><td>{dateTime(m.sentAt ?? m.updatedAt)}</td></tr>)} />}</Load>}
    </>
  );
}

function FollowUps() {
  const { t, date } = useT();
  const f = useFilters();
  const can = useCan();
  const lang = useLang((s) => s.lang);
  const [picked, setPicked] = useState<string[]>([]);
  const query = useGet<Page>(`/follow-ups${qs({ page: f.get('page') })}`);
  const ai = useGet('/ai/status', can('ai:run'));
  const action = useAction((v: any) => api('POST', '/messages/batch-drafts', { ...v, prospectIds: picked }), () => { setPicked([]); });
  const usable = can('crm:write') && !!ai.data?.configured;
  return (
    <>
      <p className="mb-4 max-w-prose text-sm text-stone-600">{t('followHelp')}</p>
      {action.data && <Note>{action.data.created.length} {t('draftsStarted')} <Link className="underline" to="/messages?tab=to_review">{t('tabDrafts')}</Link>{action.data.skipped.length > 0 && <> · {action.data.skipped.length} {t('draftsSkipped')}</>}</Note>}
      <Load query={query}>{(d) => (
        <div className="card overflow-hidden">
          {d.items.length ? <div className="overflow-x-auto"><table className="w-full"><thead className="border-b border-stone-200"><tr>{usable && <th scope="col"><span className="sr-only">{t('choose')}</span></th>}<th scope="col">{t('company')}</th><th scope="col">{t('score')}</th><th scope="col">{t('reason')}</th><th scope="col">{t('lastActivity')}</th></tr></thead>
            <tbody className="divide-y divide-stone-100">{d.items.map((p: any) => (
              <tr key={p.id}>{usable && <td><input type="checkbox" aria-label={p.companyName} className="size-4 accent-brand-700" disabled={!p.reachable || (picked.length >= 20 && !picked.includes(p.id))} checked={picked.includes(p.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, p.id] : picked.filter((x) => x !== p.id))} /></td>}
                <td><Link className="font-medium text-brand-700 hover:underline" to={`/prospects/${p.id}`}>{p.companyName}</Link>{!p.reachable && <span className="block text-xs text-stone-500">{t('noReachable')}</span>}</td><td><Score p={p} /></td><td>{t(`fr_${p.reason}` as Key)}</td><td>{p.lastActivityAt ? date(p.lastActivityAt) : t('never')}</td></tr>))}</tbody></table></div> : <p className="p-6 text-sm text-stone-500">{t('noFollowUps')}</p>}
          <Pager data={d} filters={f} />
        </div>)}</Load>
      {can('ai:run') && ai.data && !ai.data.configured && <div className="mt-4"><Note>{t('aiOff')}</Note></div>}
      {picked.length > 0 && <div className="card mt-4 max-w-xl p-4"><Form action={action} submit={`${t('prepare')} (${picked.length})`} onSubmit={(v) => action.mutate(v)}><Select label={t('language')} name="language" options={LANGS} defaultValue={lang} /><Textarea label={`${t('instructions')} (${t('optional')})`} name="instructions" maxLength={2000} /><p className="text-xs text-stone-500">{t('draftPrivacy')}</p></Form></div>}
    </>
  );
}

export function MessagePage() {
  const { id } = useParams();
  const { t, dateTime } = useT();
  const can = useCan();
  const nav = useNavigate();
  const [editing, setEditing] = useState(false);
  const query = useGet(`/messages/${id}`, true, (m) => BUSY.includes(m?.status));
  const save = useAction((v: any) => api('PATCH', `/messages/${id}`, { subject: v.subject ?? '', body: v.body ?? '' }), () => setEditing(false));
  const act = useAction((path: string) => api('POST', `/messages/${id}/${path}`));
  const resolve = useAction((outcome: string) => api('POST', `/messages/${id}/resolve`, { outcome }));
  const remove = useAction(() => api('DELETE', `/messages/${id}`), () => nav('/messages'));
  return (
    <Load query={query}>{(m) => {
      const write = can('crm:write'), open = ['draft', 'failed', 'rejected'].includes(m.status);
      const form = write && (editing || (open && !m.preview));
      const last = m.approvals[0];
      return (
        <>
          <Header title={m.companyName}><Link className="btn-2" to={m.leadId ? `/leads/${m.leadId}` : `/prospects/${m.prospectId}`}>{t(m.leadId ? 'openLead' : 'openProspect')}</Link></Header>
          <p className="mb-4 text-sm text-stone-600"><MessageStatus s={m.status} /> · {t(`mk_${m.kind}` as Key)}{m.sentAt && <> · {dateTime(m.sentAt)}</>}</p>
          {m.status === 'drafting' && <Note>{t('draftingText')}</Note>}
          {m.errorCode && m.status !== 'uncertain' && <div role="alert" className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900"><p>{t(`w_${m.errorCode}` as Key)}{m.status === 'approved' && ` ${t('willRetry')}`}</p>{m.errorDetail && <p dir="ltr" className="mt-1 break-words text-start text-xs">{m.errorDetail}</p>}</div>}
          {m.status === 'uncertain' && <Note><p>{t('uncertainText')}</p>{can('messages:approve') && <div className="mt-3 flex flex-wrap gap-2"><button className="btn-2" disabled={resolve.isPending} onClick={() => resolve.mutate('sent')}>{t('wasSent')}</button><button className="btn-2" disabled={resolve.isPending} onClick={() => resolve.mutate('not_sent')}>{t('wasNotSent')}</button></div>}<ErrorNote error={resolve.error} /></Note>}
          {last?.status === 'rejected' && m.status === 'rejected' && last.note && <Note><b>{last.decidedName} : </b><bdi>{last.note}</bdi></Note>}
          {m.blocked && open && m.blocked !== 'empty_content' && <Note>{t(`b_${m.blocked}` as Key)}{m.blocked === 'email_not_configured' && can('messages:manage') && <> <Link className="underline" to="/email">{t('emailSettings')}</Link></>}</Note>}
          {m.unsupported.length > 0 && open && <Note><b className="font-medium">{t('checkFacts')} : </b><bdi dir="ltr">{m.unsupported.join(' · ')}</bdi></Note>}
          <div className="grid items-start gap-5 lg:grid-cols-[2fr_1fr]">
            <div className="space-y-4">
              {form && m.status !== 'drafting' ? <Section title={t('content')}>
                <Form key={m.updatedAt} action={save} submit={t('save')} onCancel={editing ? () => setEditing(false) : undefined} onSubmit={(v) => save.mutate(v)}>
                  <p className="text-sm"><span className="text-stone-600">{t('mailTo')} : </span><bdi>{m.contact.fullName}</bdi> <bdi dir="ltr">{m.contact.email}</bdi></p>
                  <Input label={t('mailSubject')} name="subject" maxLength={200} defaultValue={m.subject} dir={rtl(m.language)} /><Textarea label={t('text')} name="body" rows={12} maxLength={10000} defaultValue={m.body} dir={rtl(m.language)} />
                  <p className="text-xs text-stone-500">{t('autoAdded')}</p>
                  {['pending', 'approved'].includes(m.status) && <p className="text-sm text-amber-900">{t('editCancels')}</p>}
                </Form></Section>
                : (last && ['pending', 'approved', 'sending', 'sent', 'uncertain'].includes(m.status) ? <Mail s={last.snapshot} lang={m.language} /> : m.preview && <Mail s={m.preview} lang={m.language} />)}
              {write && !editing && !['drafting', 'cancelled'].includes(m.status) && <div className="flex flex-wrap gap-2">
                {open && m.preview && <button className="btn" disabled={act.isPending} onClick={() => act.mutate('submit')}>{t('submit')}</button>}
                {(open && m.preview) || ['pending', 'approved'].includes(m.status) ? <button className="btn-2" onClick={() => setEditing(true)}>{t('edit')}</button> : null}
                {['pending', 'approved'].includes(m.status) && <button className="btn-2" disabled={act.isPending} onClick={() => act.mutate('withdraw')}>{t('withdraw')}</button>}
                {m.status === 'draft' && !m.approvals.length && !m.enrollmentId && <button className="btn-2 !text-red-800" disabled={remove.isPending} onClick={() => { if (confirm(t('confirmDelete'))) remove.mutate(undefined); }}>{t('delete')}</button>}
                {m.status === 'pending' && can('messages:approve') && <Link className="btn" to="/approvals">{t('approvals')}</Link>}
              </div>}
              <ErrorNote error={act.error ?? remove.error} />
              <Evidence m={m} />
            </div>
            <div className="space-y-5">
              <Section title={t('recipient')}><p className="text-sm font-medium">{m.contact.fullName}</p><p className="text-sm text-stone-600">{m.contact.jobTitle}</p><p className="text-sm"><bdi dir="ltr">{m.contact.email ?? t('unknown')}</bdi></p>{m.leadId ? <p className="text-sm text-stone-600">{t(m.contact.consentAt ? 'consentGiven' : 'rr_no_consent')}</p> : <Verified status={m.contact.verificationStatus} />}{m.contact.sourceUrl && <p className="mt-1 text-sm"><ExternalLink href={m.contact.sourceUrl} /></p>}</Section>
              {m.replies.length > 0 && <Section title={t('replies')}><ul className="space-y-4">{m.replies.map((r: any) => <li key={r.id}><Reply r={r} /></li>)}</ul></Section>}
              <Section title={t('decisions')}>{m.approvals.length ? <ol className="space-y-3 text-sm">{m.approvals.map((a: any) => <li key={a.id}><p className="font-medium">{t(`ap_${a.status}` as Key)}</p><p className="text-xs text-stone-500">{t('requestedBy')} <bdi>{a.requestedName}</bdi> · <bdi>{dateTime(a.createdAt)}</bdi>{a.decidedName && <><br />{t('decidedBy')} <bdi>{a.decidedName}</bdi> · <bdi>{dateTime(a.decidedAt)}</bdi></>}</p>{a.note && <p><bdi>{a.note}</bdi></p>}</li>)}</ol> : <p className="text-sm text-stone-500">{t('none')}</p>}</Section>
            </div>
          </div>
        </>);
    }}</Load>
  );
}

function ApprovalCard({ a }: { a: any }) {
  const { t, dateTime } = useT();
  const [rejecting, setRejecting] = useState(false);
  const action = useAction((v: { decision: string; note?: string | null }) => api('POST', `/approvals/${a.id}/decision`, { ...v, contentHash: a.contentHash }), () => setRejecting(false));
  return (
    <li className="card space-y-4 p-4">
      <div><h2 className="font-medium">{t('actionEmail')} · <Link className="text-brand-700 hover:underline" to={a.leadId ? `/leads/${a.leadId}` : `/prospects/${a.prospectId}`}>{a.companyName}</Link></h2><p className="mt-0.5 text-sm text-stone-600">{t(`mk_${a.kind}` as Key)} · {t('requestedBy')} <bdi>{a.requestedName}</bdi> · <bdi>{dateTime(a.createdAt)}</bdi>{a.jobTitle && <> · <bdi>{a.jobTitle}</bdi></>}</p></div>
      <Risk a={a} />
      {a.status === 'pending' && a.repliedAt && <Note>{t('repliedSince')} <bdi>{dateTime(a.repliedAt)}</bdi></Note>}
      <Mail s={a.snapshot} lang={/[\u0600-\u06ff]/.test(a.snapshot.text.slice(0, 40)) ? 'ar' : 'fr'} />
      <Evidence m={a} />
      {a.status === 'pending' ? <>
        <ErrorNote error={action.error} />
        {rejecting ? <Form action={{ ...action, error: null }} submit={t('refuse')} onCancel={() => setRejecting(false)} onSubmit={(v) => action.mutate({ decision: 'reject', note: v.note })}><Textarea label={`${t('rejectWhy')} (${t('optional')})`} name="note" maxLength={1000} /></Form>
          : <div className="flex flex-wrap gap-2"><button className="btn" disabled={action.isPending} onClick={() => action.mutate({ decision: 'approve' })}>{t('approveSend')}</button><button className="btn-2" onClick={() => setRejecting(true)}>{t('refuse')}</button><Link className="btn-2" to={`/messages/${a.messageId}`}>{t('openEdit')}</Link></div>}
      </> : <p className="text-sm"><b className="font-medium">{t(`ap_${a.status}` as Key)}</b> · <bdi>{a.decidedName}</bdi> · <bdi>{dateTime(a.decidedAt)}</bdi>{a.note && <> · <bdi>{a.note}</bdi></>} · <MessageStatus s={a.messageStatus} /></p>}
    </li>
  );
}
export function ApprovalsPage() {
  const { t } = useT();
  const f = useFilters();
  const tab = f.get('tab') || 'pending';
  const query = useGet<Page>(`/approvals${qs({ status: tab, page: f.get('page'), pageSize: 10 })}`);
  return (
    <>
      <Header title={t('approvals')} />
      <p className="mb-4 max-w-prose text-sm text-stone-600">{t('approvalsHelp')}</p>
      <Tabs value={tab} onChange={(v) => f.set('tab', v)} options={[['pending', t('mg_pending')], ['decided', t('decisions')]]} />
      <Load query={query}>{(d) => <>{d.items.length ? <ul className="max-w-3xl space-y-4">{d.items.map((a) => <ApprovalCard key={a.id} a={a} />)}</ul> : <p className="text-sm text-stone-500">{t('nothingPending')}</p>}{d.total > d.pageSize && <div className="card mt-4 max-w-3xl"><Pager data={d} filters={f} /></div>}</>}</Load>
    </>
  );
}

export function EmailSettingsPage() {
  const { t } = useT();
  const query = useGet('/email/settings');
  return <><Header title={t('emailSettings')} /><div className="max-w-2xl"><Load query={query}>{(s) => <EmailForm s={s} />}</Load><div className="mt-5"><Mailbox /></div></div></>;
}
function Mailbox() {
  const { t } = useT();
  const query = useGet('/email/mailbox');
  return <Section title={t('mailbox')}><p className="mb-4 text-sm text-stone-600">{t('mailboxHelp')}</p><Load query={query}>{(s) => <MailboxForm key={s.updatedAt} s={s} />}</Load></Section>;
}
function MailboxForm({ s }: { s: any }) {
  const { t, dateTime } = useT();
  const [security, setSecurity] = useState<string>(s.security ?? 'tls');
  const save = useAction((v: any) => api('PUT', '/email/mailbox', { ...v, security, port: Number(v.port) }));
  const read = useAction(() => api('POST', '/email/mailbox/read'));
  const remove = useAction(() => api('DELETE', '/email/mailbox'));
  return (
    <>
      {!s.canStorePassword && <Note>{t('noStore')}</Note>}
      {s.connected && <div className="mb-4 space-y-2 text-sm">
        <p>{s.lastReadAt ? <>{t('lastRead')} <bdi>{dateTime(s.lastReadAt)}</bdi></> : t('neverRead')}</p>
        {s.lastError && !read.data && <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-900"><p>{t(`w_${s.lastError}` as Key)}</p><p dir="ltr" className="mt-1 break-words text-start text-xs">{s.lastErrorDetail}</p></div>}
        <div className="flex flex-wrap gap-2"><button className="btn-2" disabled={read.isPending} onClick={() => read.mutate(undefined)}>{t(read.isPending ? 'testing' : 'readNow')}</button><button className="btn-2" disabled={remove.isPending} onClick={() => { if (confirm(t('confirmDisconnect'))) remove.mutate(undefined); }}>{t('disconnect')}</button></div>
        <ErrorNote error={read.error ?? remove.error} />
        {read.data && (read.data.ok ? <p role="status" className="font-medium text-brand-700">{t('readDone')} {read.data.examined} · {t('replies')} : {read.data.replies} · {t('rp_auto')} : {read.data.auto} · {t('rp_bounce')} : {read.data.bounces}</p> : <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-900"><p>{t(`w_${read.data.code}` as Key)}</p><p dir="ltr" className="mt-1 break-words text-start text-xs">{read.data.detail}</p></div>)}
      </div>}
      <Form action={save} submit={t(s.connected ? 'save' : 'connect')} onSubmit={(v) => { read.reset(); save.mutate(v); }}>
        <Input label={t('imapHost')} name="host" required dir="ltr" autoCapitalize="none" placeholder="imap.example.com" defaultValue={s.host} />
        <div className="grid gap-4 sm:grid-cols-2"><Select label={t('smtpSecurity')} value={security} onChange={(e) => setSecurity(e.target.value)} options={[['tls', 'SSL/TLS (993)'], ['starttls', 'STARTTLS (143)'], ...(s.allowPlain ? [['none', t('noEncryption')] as [string, string]] : [])]} />
          <Input key={security} label={t('port')} name="port" type="number" required dir="ltr" defaultValue={security === s.security && s.port ? s.port : security === 'tls' ? 993 : 143} /></div>
        <Input label={t('imapUser')} name="username" required dir="ltr" autoComplete="off" defaultValue={s.username ?? s.repliesTo} />
        <Input label={t('password')} name="password" type="password" dir="ltr" autoComplete="new-password" required={!s.connected} help={s.connected ? t('passwordKept') : t('imapPassword')} />
        <Input label={t('folder')} name="folder" required dir="ltr" defaultValue={s.folder ?? 'INBOX'} />
      </Form>
    </>
  );
}
function EmailForm({ s }: { s: any }) {
  const { t } = useT();
  const [security, setSecurity] = useState<string>(s.security);
  const save = useAction((v: any) => api('PUT', '/email/settings', v));
  const test = useAction(() => api('POST', '/email/settings/test'));
  return (
    <div className="space-y-5">
      <Section title={t('sendServer')}>
        {!s.canStorePassword && <Note>{t('noStore')}</Note>}
        <p className="mb-4 text-sm text-stone-600">{t('smtpHelp')}</p>
        <Form key={s.updatedAt} action={save} onSubmit={(v) => { test.reset(); save.mutate({ ...v, security, port: Number(v.port), dailyLimit: Number(v.dailyLimit), followUpDays: Number(v.followUpDays), requireSecondPerson: v.requireSecondPerson === 'on' }); }}>
          <Input label={t('smtpHost')} name="host" required dir="ltr" autoCapitalize="none" placeholder="smtp.example.com" defaultValue={s.host} />
          <div className="grid gap-4 sm:grid-cols-2"><Select label={t('smtpSecurity')} value={security} onChange={(e) => setSecurity(e.target.value)} options={[['starttls', 'STARTTLS (587)'], ['tls', 'SSL/TLS (465)'], ...(s.allowPlain ? [['none', t('noEncryption')] as [string, string]] : [])]} />
            <Input key={security} label={t('port')} name="port" type="number" required dir="ltr" defaultValue={security === s.security && s.port ? s.port : security === 'tls' ? 465 : security === 'starttls' ? 587 : 25} /></div>
          <Input label={t('smtpUser')} name="username" dir="ltr" autoComplete="off" defaultValue={s.username} />
          <Input label={t('password')} name="password" type="password" dir="ltr" autoComplete="new-password" help={s.hasPassword ? t('passwordKept') : t('keyHelp')} />
          <div className="grid gap-4 sm:grid-cols-2"><Input label={t('fromName')} name="fromName" required maxLength={120} defaultValue={s.fromName} /><Input label={t('fromEmail')} name="fromEmail" type="email" required defaultValue={s.fromEmail} /></div>
          <Input label={`${t('replyTo')} (${t('optional')})`} name="replyTo" type="email" defaultValue={s.replyTo} />
          <Textarea label={t('signature')} name="signature" required minLength={2} maxLength={2000} rows={4} defaultValue={s.signature} />
          <p className="text-xs text-stone-500">{t('signatureHelp')} {t(s.unsubscribeLink ? 'unsubLink' : 'unsubReply')}</p>
          <div className="grid gap-4 sm:grid-cols-2"><Input label={t('dailyLimit')} name="dailyLimit" type="number" min={0} max={2000} required defaultValue={s.dailyLimit} /><Input label={t('followUpDays')} name="followUpDays" type="number" min={1} max={365} required defaultValue={s.followUpDays} /></div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="requireSecondPerson" className="size-4 accent-brand-700" defaultChecked={s.requireSecondPerson} />{t('secondPerson')}</label>
        </Form>
        {save.isSuccess && <p role="status" className="mt-3 text-sm font-medium text-brand-700">{t('saved')}</p>}
      </Section>
      {s.host && <Section title={t('testSend')}><p className="mb-3 text-sm text-stone-600">{t('testSendHelp')}</p><button className="btn-2" disabled={test.isPending} onClick={() => test.mutate(undefined)}>{t(test.isPending ? 'testing' : 'testSend')}</button>
        <div className="mt-3"><ErrorNote error={test.error} />{test.data && (test.data.ok ? <p role="status" className="text-sm font-medium text-brand-700">{t('testSent')} <bdi dir="ltr">{test.data.to}</bdi></p> : <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900"><p>{t(`w_${test.data.code}` as Key)}</p><p dir="ltr" className="mt-1 break-words text-start text-xs">{test.data.detail}</p></div>)}</div></Section>}
    </div>
  );
}
