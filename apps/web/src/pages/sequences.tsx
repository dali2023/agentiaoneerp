import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, useCan, useGet } from '../api';
import { useT, type Key } from '../i18n';
import { ErrorNote, Form, Input, Load, Modal, Note, Section, Select, Textarea, useAction, useLabels } from '../ui';

const CHANNELS = ['website', 'ads', 'social', 'trade_show', 'referral', 'phone', 'partner', 'search', 'other'];
const VARIABLES = ['{{nom}}', '{{entreprise}}', '{{responsable}}'];
const blank = (first: boolean) => ({ key: Math.random(), delayDays: first ? 0 : 4, mode: 'template', subject: '', body: '', instructions: null });

function SequenceForm({ seq, onClose }: { seq?: any; onClose: () => void }) {
  const { t } = useT();
  const l = useLabels();
  const ai = useGet('/ai/status', useCan()('ai:run')).data?.configured;
  const [lang, setLang] = useState(seq?.language ?? 'fr');
  const [autoOn, setAutoOn] = useState<string>(seq?.autoOn ?? '');
  const [channels, setChannels] = useState<string[]>(seq?.channels ?? []);
  const [steps, setSteps] = useState<any[]>(seq ? seq.steps.map((s: any) => ({ ...s, key: Math.random() })) : [blank(true)]);
  const set = (i: number, o: object) => setSteps(steps.map((s, n) => (n === i ? { ...s, ...o } : s)));
  const save = useAction((v: any) => api(seq ? 'PATCH' : 'POST', `/lead-sequences${seq ? `/${seq.id}` : ''}`, {
    name: v.name, language: lang, autoOn: autoOn || null, channels: autoOn ? channels : [], minPoints: autoOn && v.minPoints !== null ? Number(v.minPoints) : null,
    steps: steps.map(({ key: _, ...s }) => ({ ...s, delayDays: Number(s.delayDays), ...(s.mode === 'ai' ? { subject: '', body: '' } : { instructions: null }) })) }), onClose);
  const dir = lang === 'ar' ? 'rtl' : 'ltr';
  return (
    <Modal title={t(seq ? 'edit' : 'newSequence')} onClose={onClose}><Form action={save} onCancel={onClose} onSubmit={save.mutate}>
      <div className="grid gap-4 sm:grid-cols-2"><Input label={t('name')} name="name" required minLength={2} maxLength={120} defaultValue={seq?.name} /><Select label={t('language')} options={[['fr', 'Français'], ['ar', 'العربية'], ['en', 'English']]} value={lang} onChange={(e) => setLang(e.target.value)} /></div>
      <Select label={t('sequenceStart')} options={[['', t('auto_none')], ...l.options('auto', ['new', 'no_answer'])]} value={autoOn} onChange={(e) => setAutoOn(e.target.value)} />
      {autoOn && <><fieldset><legend className="mb-1 text-sm font-medium">{t('ruleChannels')}</legend><div className="grid gap-x-4 sm:grid-cols-2">{l.options('ch', CHANNELS).map(([k, n]) => <label key={k} className="flex items-center gap-2 py-0.5 text-sm"><input type="checkbox" className="size-4 accent-brand-700" checked={channels.includes(k)} onChange={() => setChannels(channels.includes(k) ? channels.filter((x) => x !== k) : [...channels, k])} />{n}</label>)}</div></fieldset>
        <Input label={`${t('minPoints')} (${t('optional')})`} name="minPoints" type="number" step={1} defaultValue={seq?.minPoints ?? ''} /><p className="text-xs text-stone-500">{t('autoHelp')}</p></>}
      <p className="text-sm text-stone-600">{t('variablesHelp')} {VARIABLES.map((v) => <code key={v} dir="ltr" className="me-2 rounded bg-stone-100 px-1">{v}</code>)}</p>
      {steps.map((s, i) => (
        <fieldset key={s.key} className="space-y-3 border-t border-stone-200 pt-3"><legend className="pe-2 text-sm font-semibold">{t('mail')} {i + 1}</legend>
          <div className="grid gap-3 sm:grid-cols-2"><Input label={t(i ? 'daysAfterPrevious' : 'daysAfterStart')} type="number" required min={i ? 1 : 0} max={180} value={s.delayDays} onChange={(e) => set(i, { delayDays: e.target.value })} />
            <Select label={t('writing')} options={l.options('wm', ai || s.mode === 'ai' ? ['template', 'ai'] : ['template'])} value={s.mode} onChange={(e) => set(i, { mode: e.target.value })} /></div>
          {s.mode === 'ai' ? <><Textarea label={`${t('instructions')} (${t('optional')})`} maxLength={2000} value={s.instructions ?? ''} onChange={(e) => set(i, { instructions: e.target.value || null })} /><p className="text-xs text-stone-500">{t('draftPrivacy')}</p></>
            : <><Input label={t('mailSubject')} required maxLength={200} dir={dir} value={s.subject} onChange={(e) => set(i, { subject: e.target.value })} /><Textarea label={t('text')} required rows={6} maxLength={10000} dir={dir} value={s.body} onChange={(e) => set(i, { body: e.target.value })} /></>}
          {steps.length > 1 && <button type="button" className="btn-2" aria-label={`${t('delete')} : ${t('mail')} ${i + 1}`} onClick={() => setSteps(steps.filter((_, n) => n !== i))}>{t('delete')}</button>}
        </fieldset>))}
      {steps.length < 8 && <button type="button" className="btn-2" onClick={() => setSteps([...steps, blank(false)])}>{t('addMail')}</button>}
      <p className="text-xs text-stone-500">{t('autoAdded')}</p>
    </Form></Modal>
  );
}

export function Sequences({ adding, onAdded }: { adding: boolean; onAdded: () => void }) {
  const { t } = useT();
  const can = useCan();
  const query = useGet('/lead-sequences');
  const [editing, setEditing] = useState<any>(null);
  const activate = useAction((s: any) => api('POST', `/lead-sequences/${s.id}/active`, { isActive: !s.isActive }));
  const remove = useAction((id: string) => api('DELETE', `/lead-sequences/${id}`));
  return (
    <>
      <p className="mb-4 max-w-prose text-sm text-stone-600">{t('sequencesHelp')}</p>
      <ErrorNote error={activate.error ?? remove.error} />
      <Load query={query}>{(d) => <>
        {!d.emailReady && <Note>{t('b_email_not_configured')}{can('messages:manage') && <> <Link className="underline" to="/email">{t('emailSettings')}</Link></>}</Note>}
        {d.items.length ? <ul className="space-y-4">{d.items.map((s: any) => <li key={s.id} className="card p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0"><h2 className="font-medium"><bdi>{s.name}</bdi>{!s.isActive && <span className="font-normal text-stone-600"> · {t('paused')}</span>}</h2>
              <p className="text-sm text-stone-600">{t(`auto_${s.autoOn ?? 'none'}` as Key)}{s.channels.length > 0 && <> · {s.channels.map((c: string) => t(`ch_${c}` as Key)).join(', ')}</>}{s.minPoints !== null && <> · {t('minPoints')} : <bdi>{s.minPoints}</bdi></>}</p></div>
            <div className="flex flex-wrap gap-2"><button className="btn-2" onClick={() => setEditing(s)}>{t('edit')}</button><button className="btn-2" disabled={activate.isPending} onClick={() => activate.mutate(s)}>{t(s.isActive ? 'pause' : 'resume')}</button>{s.started === 0 && <button className="btn-2" onClick={() => { if (confirm(t('confirmDelete'))) remove.mutate(s.id); }}>{t('delete')}</button>}</div>
          </div>
          <p className="mt-3 text-sm">{t('sq_started')} : {s.started} · {t('sq_running')} : {s.running} · {t('sq_replied')} : {s.replied}{s.started > 0 && ` (${Math.round((100 * s.replied) / s.started)} %)`} · {t('ls_converted')} : {s.converted} · {t('sq_opted_out')} : {s.optedOut}</p>
          <div className="mt-3 overflow-x-auto"><table className="w-full"><thead><tr>{[t('mail'), t('delay'), t('mailSubject'), t('sentCount'), t('sq_replied')].map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead><tbody className="divide-y divide-stone-100">{s.steps.map((x: any, i: number) => <tr key={i}><td>{i + 1}</td><td>{x.delayDays} {t('daysShort')}</td><td>{x.mode === 'ai' ? t('wm_ai') : <bdi>{x.subject}</bdi>}</td><td>{s.stepResults[i]?.sent ?? 0}</td><td>{s.stepResults[i]?.replied ?? 0}</td></tr>)}</tbody></table></div>
        </li>)}</ul> : <p className="card p-6 text-sm text-stone-500">{t('none')}</p>}</>}</Load>
      {(adding || editing) && <SequenceForm key={editing?.id ?? 'new'} seq={editing ?? undefined} onClose={() => { setEditing(null); onAdded(); }} />}
    </>
  );
}

/** Choix d'une séquence pour un ou plusieurs leads. */
export function StartSequence({ leadIds, onDone }: { leadIds: string[]; onDone?: () => void }) {
  const { t } = useT();
  const can = useCan();
  const query = useGet('/lead-sequences');
  const start = useAction((v: any) => api('POST', `/lead-sequences/${v.sequenceId}/enroll`, { leadIds }), onDone);
  const skipped: string[] = [...new Set<string>((start.data?.skipped ?? []).map((s: any) => s.reason))];
  return (
    <Load query={query}>{(d) => {
      const list = d.items.filter((s: any) => s.isActive);
      if (!list.length) return <p className="text-sm">{t('noSequence')} {can('leads:manage') && <Link className="text-brand-700 underline" to="/lead-settings?tab=sequences">{t('newSequence')}</Link>}</p>;
      return <>
        {start.data && <div className="mb-3"><Note>{t('sq_started')} : {start.data.started.length}{skipped.length > 0 && <> · {t('leftOut')} : {start.data.skipped.length} ({skipped.map((r) => t(`sk_${r}` as Key)).join(', ')})</>}</Note></div>}
        {leadIds.length > 0 && <Form action={start} submit={leadIds.length > 1 ? `${t('startSequence')} (${leadIds.length})` : t('startSequence')} onSubmit={start.mutate}><Select label={t('sequence')} name="sequenceId" options={list.map((s: any): [string, string] => [s.id, s.name])} /></Form>}
      </>;
    }}</Load>
  );
}

export function LeadSequence({ l, write }: { l: any; write: boolean }) {
  const { t, dateTime } = useT();
  const stop = useAction(() => api('POST', `/leads/${l.id}/stop-sequence`));
  const s = l.sequence;
  if (!s && !write) return null;
  return (
    <Section title={t('sequences')}>
      {s && <div className="mb-3 space-y-1 text-sm">
        <p><b className="font-medium"><bdi>{s.name}</bdi></b> · {t(`sq_${s.status}` as Key)}{s.stopReason && ` : ${t(`sr_${s.stopReason}` as Key)}`}</p>
        {s.status === 'active' && <p className="text-stone-600">{t('mail')} {Math.min(s.step + 1, s.steps)} / {s.steps} · {!s.isActive ? t('paused') : s.nextAt ? <>{t('plannedFor')} <bdi>{dateTime(s.nextAt)}</bdi></> : s.messageId && <Link className="text-brand-700 underline" to={`/messages/${s.messageId}`}>{t('waitingPerson')}</Link>}</p>}
      </div>}
      {s?.status === 'active' ? write && <><ErrorNote error={stop.error} /><button className="btn-2" disabled={stop.isPending} onClick={() => stop.mutate(undefined)}>{t('stopSequence')}</button></>
        : write && (!l.email ? <p className="text-sm text-stone-500">{t('sk_no_email')}</p> : l.optedOut ? <p className="text-sm text-stone-500">{t('optedOut')}</p> : <StartSequence leadIds={[l.id]} />)}
    </Section>
  );
}
