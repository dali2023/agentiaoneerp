import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { ApiError, login, logout, restore, useCan, useGet, useSession } from './api';
import { useLang, useT, type Key, type Lang } from './i18n';
import './index.css';
import { AuditPage, ScoringPage, UsersPage } from './pages/admin';
import { CompaniesPage, CompanyPage } from './pages/companies';
import { DashboardPage, PipelinePage, TasksPage } from './pages/crm';
import { ApprovalsPage, EmailSettingsPage, MessagePage, MessagesPage } from './pages/messages';
import { NotificationsPage, TenderPage, TendersPage, WatchPage } from './pages/tenders';
import { LeadSearchPage } from './pages/lead-search';
import { LeadPage, LeadSettingsPage, LeadsPage } from './pages/leads';
import { MissionPage, MissionsPage, SourcesPage } from './pages/research';
import { ProspectPage, ProspectsPage } from './pages/prospects';
import { ReportRunPage, ReportsPage } from './pages/reports';
import { Form, Input, useAction } from './ui';

const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, retry: (n, e) => n < 1 && !(e instanceof ApiError && e.status >= 400 && e.status < 500) } } });
// Fin de session (déconnexion ou expiration) : aucune donnée ne reste pour l'utilisateur suivant.
useSession.subscribe((s, prev) => { if (prev.me && !s.me) client.clear(); });

function LangSelect() {
  const { lang, setLang } = useLang();
  const { t } = useT();
  return <select aria-label={t('language')} className="field" value={lang} onChange={(e) => setLang(e.target.value as Lang)}><option value="fr">Français</option><option value="ar">العربية</option><option value="en">English</option></select>;
}

function Login() {
  const { t } = useT();
  const action = useAction(login, (me) => { if (!localStorage.getItem('lang')) useLang.getState().setLang(me.language); });
  return (
    <main className="grid min-h-screen place-items-center p-4">
      <div className="w-full max-w-sm">
        <h1 className="text-2xl font-semibold text-brand-900">ONE AI Sales Intelligence</h1>
        <p className="mb-6 mt-1 text-sm text-stone-600">{t('loginLead')}</p>
        <div className="card p-5">
          <Form action={action} submit={t('login')} onSubmit={(v) => action.mutate(v as any)}>
            <Input label={t('organization')} name="organization" required autoComplete="organization" autoCapitalize="none" dir="ltr" />
            <Input label={t('email')} name="email" type="email" required autoComplete="username" />
            <Input label={t('password')} name="password" type="password" required autoComplete="current-password" dir="ltr" />
          </Form>
        </div>
        <div className="mt-4 w-36"><LangSelect /></div>
      </div>
    </main>
  );
}

const NAV: [string, Key, string][] = [
  ['/', 'dashboard', 'reports:read'], ['/reports', 'reports', 'reports:read'], ['/leads', 'leads', 'crm:read'], ['/prospects', 'prospects', 'crm:read'], ['/pipeline', 'pipeline', 'crm:read'], ['/tasks', 'tasks', 'crm:read'],
  ['/tenders', 'tenders', 'tenders:read'], ['/watch', 'watches', 'ai:manage'], ['/messages', 'messages', 'crm:read'], ['/approvals', 'approvals', 'messages:approve'], ['/research', 'research', 'ai:run'], ['/companies', 'companies', 'companies:read'],
  ['/lead-settings', 'leadSettings', 'leads:manage'], ['/sources', 'sources', 'ai:manage'], ['/email', 'emailSettings', 'messages:manage'], ['/scoring', 'settings', 'scoring:manage'], ['/users', 'users', 'users:manage'], ['/audit', 'audit', 'audit:read'],
];

function Shell() {
  const { t } = useT();
  const can = useCan();
  const me = useSession((s) => s.me)!;
  const [open, setOpen] = useState(false);
  const { pathname } = useLocation();
  useEffect(() => setOpen(false), [pathname]);
  const unread = useGet('/notifications?pageSize=1', true, undefined, 60_000).data?.unread ?? 0;
  const signOut = useAction(() => logout());
  return (
    <div className="min-h-screen md:flex">
      <aside className="no-print border-stone-200 bg-white md:sticky md:top-0 md:flex md:h-screen md:w-60 md:shrink-0 md:flex-col md:border-e">
        <div className="flex items-center justify-between border-b border-stone-200 p-4">
          <div className="min-w-0"><p className="font-semibold text-brand-900">ONE AI</p><p className="truncate text-xs text-stone-500">{me.tenantName}</p></div>
          <button className="btn-2 md:hidden" aria-expanded={open} onClick={() => setOpen(!open)}>{t('menu')}</button>
        </div>
        <div className={`${open ? 'flex' : 'hidden'} flex-1 flex-col justify-between border-b border-stone-200 md:flex md:border-0`}>
          <nav className="space-y-0.5 p-2">{NAV.filter(([, , p]) => can(p)).map(([to, k]) => (
            <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => `block rounded-md px-3 py-2 text-sm ${isActive ? 'bg-brand-50 font-medium text-brand-900' : 'text-stone-700 hover:bg-stone-100'}`}>{t(k)}</NavLink>))}</nav>
          <div className="space-y-2 p-4"><NavLink to="/notifications" className="flex items-center justify-between rounded-md py-1 text-sm text-stone-700 hover:underline">{t('notifications')}{unread > 0 && <span className="rounded-full bg-brand-700 px-2 text-xs font-medium leading-5 text-white">{unread}</span>}</NavLink><p className="truncate text-sm">{me.fullName}</p><LangSelect /><button className="btn-2 w-full" onClick={() => signOut.mutate(undefined)}>{t('logout')}</button></div>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-4 md:p-8">
        <Routes>
          <Route path="/" element={<DashboardPage />} /><Route path="/prospects" element={<ProspectsPage />} /><Route path="/prospects/:id" element={<ProspectPage />} />
          <Route path="/leads" element={<LeadsPage />} /><Route path="/leads/search/:id" element={<LeadSearchPage />} /><Route path="/leads/:id" element={<LeadPage />} /><Route path="/lead-settings" element={<LeadSettingsPage />} />
          <Route path="/pipeline" element={<PipelinePage />} /><Route path="/tasks" element={<TasksPage />} />
          <Route path="/companies" element={<CompaniesPage />} /><Route path="/companies/:id" element={<CompanyPage />} />
          <Route path="/research" element={<MissionsPage />} /><Route path="/research/:id" element={<MissionPage />} /><Route path="/sources" element={<SourcesPage />} />
          <Route path="/messages" element={<MessagesPage />} /><Route path="/messages/:id" element={<MessagePage />} /><Route path="/approvals" element={<ApprovalsPage />} /><Route path="/email" element={<EmailSettingsPage />} />
          <Route path="/tenders" element={<TendersPage />} /><Route path="/tenders/:id" element={<TenderPage />} /><Route path="/watch" element={<WatchPage />} /><Route path="/notifications" element={<NotificationsPage />} />
          <Route path="/reports" element={<ReportsPage />} /><Route path="/reports/runs/:id" element={<ReportRunPage />} />
          <Route path="/scoring" element={<ScoringPage />} /><Route path="/users" element={<UsersPage />} /><Route path="/audit" element={<AuditPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </div>
  );
}

function App() {
  const { me, ready } = useSession();
  const { t } = useT();
  useEffect(() => { void restore(); }, []);
  if (!ready) return <p role="status" className="p-8 text-sm text-stone-500">{t('loading')}</p>;
  return me ? <Shell /> : <Login />;
}

createRoot(document.getElementById('root')!).render(<StrictMode><QueryClientProvider client={client}><BrowserRouter><App /></BrowserRouter></QueryClientProvider></StrictMode>);
