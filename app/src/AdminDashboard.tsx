import React, { useState, useEffect, useCallback } from 'react';
import { i18n } from './services/i18n';

interface DashboardData {
  users: {
    total: number;
    byPlan: { free: number; basic: number; pro: number };
    recent: any[];
    activeSessions: number;
  };
  leads: {
    total: number;
    byStatus: { status: string; c: number }[];
    perUser: { email: string; lead_count: number; subscription_plan: string }[];
  };
  email: { total: number; pending: number; scheduled: number; sent: number; failed: number };
  revenue: { paid: number; pipeline: number };
  recentActivity: { type: string; description: string; created_at: string }[];
  env: { gemini: boolean; googleOAuth: boolean; smtp: boolean; adminSecret: boolean; appUrl: string };
  timestamp: string;
}

const Pill = ({ ok, label }: { ok: boolean; label: string }) => (
  <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-bold ${ok ? 'u-bg-success-soft u-text-success' : 'u-bg-danger-soft u-text-danger'}`}>
    <span className={`w-1.5 h-1.5 rounded-full ${ok ? 'u-bg-success' : 'u-bg-danger'}`} />
    {label}
  </span>
);

const Stat = ({ label, value, sub }: { label: string; value: string | number; sub?: string }) => (
  <div className="p-5 rounded-2xl bg-white/5 border border-white/10 space-y-1">
    <p className="type-caption uppercase tracking-widest opacity-40 font-bold">{label}</p>
    <p className="text-2xl font-light tabular-nums">{value}</p>
    {sub && <p className="type-caption opacity-40">{sub}</p>}
  </div>
);

export default function AdminDashboard() {
  const t = i18n.t;
  const [secret, setSecret] = useState('');
  const [input, setInput] = useState('');
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState('');
  const [lastRefresh, setLastRefresh] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);

  // Step 1: Authenticate via email login (get session token for an is_admin user)
  const [authToken, setAuthToken] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [adminLoginLoading, setAdminLoginLoading] = useState(false);
  const [adminLoginError, setAdminLoginError] = useState('');

  // SECURE: No sessionStorage - secret only in memory
  // Authentication is verified server-side via secure session/cookie

  // Step 1: Email login — must produce a session for a user with is_admin=1
  const handleAdminLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminLoginError('');
    setAdminLoginLoading(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: adminEmail, password: adminPassword })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t('adminLoginFailed'));
      if (!data.user || !data.user.is_admin) {
        throw new Error(t('adminAccessRequired'));
      }
      setAuthToken(data.token);
      setAdminLoginError('');
    } catch (err: any) {
      setAdminLoginError(err.message);
    } finally {
      setAdminLoginLoading(false);
    }
  };

  const fetch_ = useCallback(async (s: string) => {
    // Use GET with header for secret (more semantically correct for read-only data)
    // requireAdmin needs BOTH x-admin-secret AND a valid session token for an is_admin user
    const r = await fetch('/api/admin/dashboard', {
      method: 'GET',
      headers: { 'x-admin-secret': s, 'Authorization': `Bearer ${authToken}` }
    });
    if (!r.ok) throw new Error('Forbidden');
    return r.json() as Promise<DashboardData>;
  }, [authToken]);

  const load = useCallback(async (s: string) => {
    setIsLoading(true);
    try {
      const d = await fetch_(s);
      setData(d);
      setSecret(s);
      setLastRefresh(new Date().toLocaleTimeString());
      setError('');
      setConsecutiveFailures(0);
    } catch {
      setError(t('adminInvalidSecret'));
      setConsecutiveFailures(prev => prev + 1);
    } finally {
      setIsLoading(false);
    }
  }, [fetch_]);

  // Auto-refresh with exponential backoff on failure
  useEffect(() => {
    if (!secret) return;

    // Backoff: 30s → 60s → 120s after consecutive failures
    const baseInterval = 30000;
    const backoffMultiplier = Math.min(Math.pow(2, consecutiveFailures), 4);
    const intervalMs = baseInterval * backoffMultiplier;

    const id = setInterval(() => load(secret), intervalMs);
    return () => clearInterval(id);
  }, [secret, load, consecutiveFailures]);

  // Auto-logout after 30 minutes of inactivity
  useEffect(() => {
    if (!secret) return;

    let inactivityTimeout: NodeJS.Timeout;
    const resetTimer = () => {
      clearTimeout(inactivityTimeout);
      inactivityTimeout = setTimeout(() => {
        setSecret('');
        setData(null);
        setError(t('adminSessionExpired'));
      }, 30 * 60 * 1000); // 30 minutes
    };

    // Reset on user activity
    const events = ['mousedown', 'keydown', 'touchstart', 'scroll'];
    events.forEach(e => document.addEventListener(e, resetTimer));
    resetTimer();

    return () => {
      clearTimeout(inactivityTimeout);
      events.forEach(e => document.removeEventListener(e, resetTimer));
    };
  }, [secret]);

  // Step 1: Email login gate — must authenticate as a user with is_admin=1
  if (!authToken) {
    return (
      <div className="min-h-screen bg-[var(--surface-base)] text-[var(--text-primary)] flex items-center justify-center">
        <div className="w-full max-w-sm space-y-6 p-8 rounded-3xl bg-white/5 border border-white/10">
          <div>
            <h1 className="text-xl font-light">LEADJIN <span className="u-text-info">{t('adminBadge')}</span></h1>
            <p className="text-xs opacity-40 mt-1">{t('adminAuthTitle')}</p>
          </div>
          <p className="text-xs opacity-40">
            {t('adminAuthHelp')}
          </p>
          {adminLoginError && <p className="text-xs u-text-danger">{adminLoginError}</p>}
          <form onSubmit={handleAdminLogin} className="space-y-4">
            <input
              type="email" placeholder={t('adminEmailPlaceholder')} required
              value={adminEmail} onChange={e => setAdminEmail(e.target.value)}
              className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm outline-none focus:u-border-info-soft"
            />
            <input
              type="password" placeholder={t('password')} required
              value={adminPassword} onChange={e => setAdminPassword(e.target.value)}
              className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm outline-none focus:u-border-info-soft"
            />
            <button
              type="submit" disabled={adminLoginLoading}
              className="w-full u-bg-info hover:u-bg-info disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold rounded-xl py-3 text-sm transition-colors"
            >
              {adminLoginLoading ? t('adminSigningIn') : t('adminSignInContinue')}
            </button>
          </form>
        </div>
      </div>
    );
  }

  if (!secret || error) {
    return (
      <div className="min-h-screen bg-[var(--surface-base)] text-[var(--text-primary)] flex items-center justify-center">
        <div className="w-full max-w-sm space-y-6 p-8 rounded-3xl bg-white/5 border border-white/10">
          <div>
            <h1 className="text-xl font-light">LEADJIN <span className="u-text-info">{t('adminBadge')}</span></h1>
            <p className="text-xs opacity-40 mt-1">{t('adminDevDashboard')}</p>
          </div>
          <p className="text-xs opacity-40">
            {t('adminSecretHelp')}
          </p>
          <button
            onClick={() => { setAuthToken(''); setAdminEmail(''); setAdminPassword(''); setAdminLoginError(''); setSecret(''); setError(''); }}
            className="type-caption opacity-40 hover:opacity-80 underline u-text-info-soft hover:u-text-info"
          >
            {t('adminSignOutSwitch')}
          </button>
          <input
            type="password"
            placeholder={t('adminSecretPlaceholder')}
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && load(input)}
            className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm outline-none focus:u-border-info-soft"
          />
          <button
            onClick={() => load(input)}
            disabled={isLoading || !input.trim()}
            className="w-full u-bg-info hover:u-bg-info disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold rounded-xl py-3 text-sm transition-colors"
          >
            {isLoading ? t('adminVerifying') : t('adminAccessDashboard')}
          </button>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="min-h-screen bg-[var(--surface-base)] text-[var(--text-primary)] flex items-center justify-center">
        <p className="text-xs opacity-40 animate-pulse">{t('loading')}</p>
      </div>
    );
  }

  const deliveryRate = data.email.total > 0 ? Math.round((data.email.sent / data.email.total) * 100) : 0;

  return (
    <div className="min-h-screen bg-[var(--surface-base)] text-[var(--text-primary)] font-sans">
      {/* Header */}
      <div className="border-b border-white/10 px-8 py-4 flex items-center justify-between">
        <div className="flex items-center gap-4">
          <h1 className="text-sm font-bold tracking-wider">LEADJIN <span className="u-text-info">{t('adminBadgeUpper')}</span></h1>
          <span className="type-caption opacity-30 font-mono">{data.env.appUrl}</span>
        </div>
        <div className="flex items-center gap-4">
          <span className="type-caption opacity-30">{t('adminRefreshed')} {lastRefresh} {t('adminAutoRefresh')}</span>
          <button onClick={() => load(secret)} className="type-caption opacity-40 hover:opacity-80 border border-white/10 px-3 py-1.5 rounded-lg transition-opacity">
            {t('adminRefreshNow')}
          </button>
          <button onClick={() => { setSecret(''); setData(null); setError(''); setAuthToken(''); setAdminEmail(''); setAdminPassword(''); setAdminLoginError(''); }}
            className="type-caption opacity-40 hover:opacity-80 border border-white/10 px-3 py-1.5 rounded-lg transition-opacity">
            {t('adminLogout')}
          </button>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-8 py-10 space-y-10">

        {/* Environment Config */}
        <section className="space-y-3">
          <p className="type-caption uppercase tracking-widest opacity-40 font-bold">{t('adminEnvConfig')}</p>
          <div className="flex flex-wrap gap-2">
            <Pill ok={data.env.gemini} label="GEMINI_API_KEY" />
            <Pill ok={data.env.googleOAuth} label="GOOGLE_OAUTH" />
            <Pill ok={data.env.smtp} label="SMTP" />
            <Pill ok={data.env.adminSecret} label="ADMIN_SECRET" />
          </div>
        </section>

        {/* Top Stats */}
        <section className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4">
          <Stat label={t('adminTotalUsers')} value={data.users.total} sub={`${data.users.activeSessions} ${t('adminActiveSessions')}`} />
          <Stat label={t('adminPlanFree')} value={data.users.byPlan.free} />
          <Stat label={t('adminPlanBasic')} value={data.users.byPlan.basic} />
          <Stat label={t('adminPlanPro')} value={data.users.byPlan.pro} />
          <Stat label={t('totalLeads')} value={data.leads.total} />
          <Stat label={t('adminRevenuePaid')} value={`$${data.revenue.paid.toLocaleString()}`} sub={`$${data.revenue.pipeline.toLocaleString()} ${t('adminPipeline')}`} />
        </section>

        {/* Email Health */}
        <section className="space-y-3">
          <p className="type-caption uppercase tracking-widest opacity-40 font-bold">{t('adminEmailHealth')}</p>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
            <Stat label={t('adminTotalQueued')} value={data.email.total} />
            <Stat label={t('adminPendingNow')} value={data.email.pending} />
            <Stat label={t('adminScheduled')} value={data.email.scheduled} sub={t('adminDay37')} />
            <Stat label={t('adminSent')} value={data.email.sent} />
            <Stat label={t('adminFailed')} value={data.email.failed} sub={`${deliveryRate}% ${t('adminDeliveryRate')}`} />
          </div>
          {/* Delivery bar */}
          <div className="h-2 rounded-full bg-white/5 overflow-hidden">
            <div className="h-full u-bg-success transition-all" style={{ width: `${deliveryRate}%` }} />
          </div>
        </section>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">

          {/* Lead Pipeline */}
          <section className="space-y-3">
            <p className="type-caption uppercase tracking-widest opacity-40 font-bold">{t('adminLeadPipelineAll')}</p>
            <div className="rounded-2xl bg-white/5 border border-white/10 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-white/10">
                    <th className="text-left p-4 type-caption uppercase tracking-widest opacity-40">{t('status')}</th>
                    <th className="text-right p-4 type-caption uppercase tracking-widest opacity-40">{t('adminCount')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {data.leads.byStatus.map((s: any) => (
                    <tr key={s.status}>
                      <td className="p-4 font-mono text-xs">{s.status}</td>
                      <td className="p-4 text-right font-mono text-xs">{s.c}</td>
                    </tr>
                  ))}
                  {data.leads.byStatus.length === 0 && (
                    <tr><td colSpan={2} className="p-4 text-center opacity-30 text-xs">{t('adminNoLeads')}</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Leads Per User */}
          <section className="space-y-3">
            <p className="type-caption uppercase tracking-widest opacity-40 font-bold">{t('adminTopUsers')}</p>
            <div className="rounded-2xl bg-white/5 border border-white/10 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-white/10">
                    <th className="text-left p-4 type-caption uppercase tracking-widest opacity-40">{t('adminUser')}</th>
                    <th className="text-left p-4 type-caption uppercase tracking-widest opacity-40">{t('adminPlan')}</th>
                    <th className="text-right p-4 type-caption uppercase tracking-widest opacity-40">{t('leadsCount')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {data.leads.perUser.map((u: any, i: number) => (
                    <tr key={i}>
                      <td className="p-4 font-mono text-xs truncate max-w-[180px]">{u.email}</td>
                      <td className="p-4">
                        <span className={`type-caption px-2 py-0.5 rounded-full font-bold ${u.subscription_plan === 'pro' ? 'u-bg-info-soft u-text-info' : u.subscription_plan === 'basic' ? 'u-bg-accent-soft u-text-accent' : 'bg-white/10 text-white/50'}`}>
                          {u.subscription_plan}
                        </span>
                      </td>
                      <td className="p-4 text-right font-mono text-xs">{u.lead_count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        {/* Recent Users */}
        <section className="space-y-3">
          <p className="type-caption uppercase tracking-widest opacity-40 font-bold">{t('adminRecentRegistrations')}</p>
          <div className="rounded-2xl bg-white/5 border border-white/10 overflow-hidden">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-white/10">
                  <th className="text-left p-4 type-caption uppercase tracking-widest opacity-40">{t('email')}</th>
                  <th className="text-left p-4 type-caption uppercase tracking-widest opacity-40">{t('adminPlan')}</th>
                  <th className="text-right p-4 type-caption uppercase tracking-widest opacity-40">{t('adminSearches')}</th>
                  <th className="text-right p-4 type-caption uppercase tracking-widest opacity-40">{t('adminJoined')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {data.users.recent.map((u: any) => (
                  <tr key={u.id}>
                    <td className="p-4 font-mono text-xs">{u.email}</td>
                    <td className="p-4">
                      <span className={`type-caption px-2 py-0.5 rounded-full font-bold ${u.subscription_plan === 'pro' ? 'u-bg-info-soft u-text-info' : u.subscription_plan === 'basic' ? 'u-bg-accent-soft u-text-accent' : 'bg-white/10 text-white/50'}`}>
                        {u.subscription_plan}
                      </span>
                    </td>
                    <td className="p-4 text-right font-mono text-xs">{u.monthly_searches_used} / {u.monthly_searches_limit === -1 ? '∞' : u.monthly_searches_limit}</td>
                    <td className="p-4 text-right font-mono text-xs opacity-50">{new Date(u.created_at).toLocaleDateString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Recent Activity */}
        <section className="space-y-3">
          <p className="type-caption uppercase tracking-widest opacity-40 font-bold">{t('adminRecentActivity')}</p>
          <div className="rounded-2xl bg-white/5 border border-white/10 divide-y divide-white/5">
            {data.recentActivity.length === 0 && (
              <p className="p-4 text-xs opacity-30 text-center">{t('adminNoActivity')}</p>
            )}
            {data.recentActivity.map((a: any, i: number) => (
              <div key={i} className="flex items-start gap-4 p-4">
                <span className={`mt-0.5 type-caption px-2 py-0.5 rounded-full font-mono font-bold shrink-0 ${a.type === 'EMAIL_SENT' ? 'u-bg-success-soft u-text-success' : a.type === 'STATUS_CHANGE' ? 'u-bg-info-soft u-text-info' : 'bg-white/10 text-white/50'}`}>
                  {a.type}
                </span>
                <p className="text-xs opacity-60 flex-1">{a.description}</p>
                <p className="type-caption opacity-30 font-mono shrink-0">{new Date(a.created_at).toLocaleString()}</p>
              </div>
            ))}
          </div>
        </section>

        <div className="pt-4 text-center">
          <p className="type-caption opacity-20 font-mono">LEADJIN {t('adminBadge')} · {data.timestamp}</p>
        </div>
      </div>
    </div>
  );
}
