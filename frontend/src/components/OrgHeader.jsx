import { useState } from 'react';
import { KeyRound, Copy, Check, Eye, EyeOff, LogOut, Radio, Webhook, Activity } from 'lucide-react';

export default function OrgHeader({
  organization,
  user,
  socketConnected,
  activeTab,
  onTabChange,
  onLogout,
}) {
  const [showKey, setShowKey] = useState(false);
  const [copied, setCopied] = useState(false);

  const apiKey = organization?.apiKey || 'Unavailable';
  const maskedKey =
    apiKey.length > 14 ? `${apiKey.slice(0, 12)}••••••••••••${apiKey.slice(-4)}` : apiKey;

  async function handleCopyKey() {
    if (!organization?.apiKey) return;
    await navigator.clipboard.writeText(organization.apiKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-4">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400">
              <Webhook className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold text-white">
                  {organization?.name || 'Organization'}
                </h1>
                <span className="rounded-full bg-indigo-500/15 border border-indigo-500/30 px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide text-indigo-300">
                  {organization?.planTier || 'free'}
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border ${
                    socketConnected
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                      : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                  }`}
                >
                  <Radio className="h-3 w-3" />
                  {socketConnected ? 'Live' : 'Connecting'}
                </span>
              </div>
              <p className="text-xs text-slate-400">{user?.email}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs">
              <KeyRound className="h-3.5 w-3.5 text-slate-400" />
              <span className="text-slate-400">API Key:</span>
              <code className="font-mono text-slate-200">{showKey ? apiKey : maskedKey}</code>
              <button
                type="button"
                onClick={() => setShowKey((prev) => !prev)}
                className="text-slate-400 hover:text-white p-0.5 cursor-pointer"
                title={showKey ? 'Hide API Key' : 'Reveal API Key'}
              >
                {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                onClick={handleCopyKey}
                className="text-slate-400 hover:text-white p-0.5 cursor-pointer"
                title="Copy API Key"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </div>

            <button
              type="button"
              onClick={onLogout}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign Out
            </button>
          </div>
        </div>

        <nav className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={() => onTabChange('endpoints')}
            className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition cursor-pointer ${
              activeTab === 'endpoints'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-white hover:bg-slate-800/70'
            }`}
          >
            <Webhook className="h-3.5 w-3.5" />
            Webhook Endpoints
          </button>
          <button
            type="button"
            onClick={() => onTabChange('logs')}
            className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition cursor-pointer ${
              activeTab === 'logs'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-white hover:bg-slate-800/70'
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            Live Delivery Logs
          </button>
        </nav>
      </div>
    </header>
  );
}
