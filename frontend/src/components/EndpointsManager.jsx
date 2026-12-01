import { useState } from 'react';
import {
  Plus,
  Copy,
  Check,
  Eye,
  EyeOff,
  Trash2,
  Send,
  Power,
  AlertCircle,
  CheckCircle2,
} from 'lucide-react';
import { api } from '../lib/api';

export default function EndpointsManager({ token, endpoints, onEndpointsChange }) {
  const [targetUrl, setTargetUrl] = useState('');
  const [eventsInput, setEventsInput] = useState('*');
  const [secretKeyInput, setSecretKeyInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revealedSecrets, setRevealedSecrets] = useState({});
  const [copiedId, setCopiedId] = useState(null);
  const [sendingEventType, setSendingEventType] = useState('webhook.test');

  async function handleCreate(e) {
    e.preventDefault();
    setError('');
    setNotice('');
    setSubmitting(true);

    try {
      const subscribedEvents = eventsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const created = await api.createEndpoint(token, {
        targetUrl: targetUrl.trim(),
        subscribedEvents: subscribedEvents.length ? subscribedEvents : ['*'],
        secretKey: secretKeyInput.trim() || undefined,
      });

      onEndpointsChange([created, ...endpoints]);
      setTargetUrl('');
      setEventsInput('*');
      setSecretKeyInput('');
      setNotice(`Created endpoint ${created.targetUrl}`);
    } catch (err) {
      setError(err.message || 'Failed to create endpoint');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggle(endpoint) {
    setError('');
    try {
      const updated = await api.toggleEndpoint(token, endpoint._id);
      onEndpointsChange(endpoints.map((ep) => (ep._id === updated._id ? updated : ep)));
    } catch (err) {
      setError(err.message || 'Failed to toggle endpoint');
    }
  }

  async function handleDelete(id) {
    setError('');
    try {
      await api.deleteEndpoint(token, id);
      onEndpointsChange(endpoints.filter((ep) => ep._id !== id));
    } catch (err) {
      setError(err.message || 'Failed to delete endpoint');
    }
  }

  async function handleCopySecret(endpoint) {
    await navigator.clipboard.writeText(endpoint.secretKey);
    setCopiedId(endpoint._id);
    setTimeout(() => setCopiedId(null), 1800);
  }

  async function handleSendTestEvent(eventTypeOverride) {
    setError('');
    setNotice('');
    const eventType = eventTypeOverride || sendingEventType.trim() || '*';
    try {
      const res = await api.triggerEvent(token, {
        eventType,
        payload: {
          source: 'dashboard',
          eventType,
          timestamp: new Date().toISOString(),
        },
      });
      const quota =
        res.rateLimit?.remaining !== null && res.rateLimit?.limit !== null
          ? ` (Rate limit remaining: ${res.rateLimit.remaining}/${res.rateLimit.limit})`
          : '';
      setNotice(`Triggered ${eventType} → ${res.eventId}${quota}`);
    } catch (err) {
      setError(err.message || 'Failed to send test event');
    }
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-sm text-rose-300">
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3.5 text-sm text-emerald-300">
          <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <form
          onSubmit={handleCreate}
          className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4"
        >
          <div>
            <h2 className="text-sm font-semibold text-white">Add Webhook Endpoint</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Leave secret blank to auto-generate a 32-byte HMAC-SHA256 signing key.
            </p>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">Target URL</label>
            <input
              type="url"
              required
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="https://webhook.site/your-endpoint"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              Subscribed Events (comma-separated)
            </label>
            <input
              type="text"
              value={eventsInput}
              onChange={(e) => setEventsInput(e.target.value)}
              placeholder="invoice.paid, order.created, *"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              Signing Secret (optional)
            </label>
            <input
              type="text"
              value={secretKeyInput}
              onChange={(e) => setSecretKeyInput(e.target.value)}
              placeholder="Auto-generated 32-byte hex"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 py-2 text-sm font-medium text-white transition cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            {submitting ? 'Creating...' : 'Create Endpoint'}
          </button>
        </form>

        <div className="lg:col-span-2 space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
            <div>
              <h2 className="text-sm font-semibold text-white">Trigger Event</h2>
              <p className="text-xs text-slate-400">
                Dispatches via POST /api/events/trigger to active matching endpoints.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={sendingEventType}
                onChange={(e) => setSendingEventType(e.target.value)}
                placeholder="webhook.test"
                className="w-40 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-mono text-white focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => handleSendTestEvent()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3.5 py-1.5 text-xs font-medium text-white transition cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" />
                Send Test Event
              </button>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 overflow-hidden">
            <div className="border-b border-slate-800 px-5 py-3.5 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                Configured Endpoints ({endpoints.length})
              </h3>
            </div>

            {endpoints.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-400">
                No webhook endpoints configured yet. Add one on the left to start receiving deliveries.
              </div>
            ) : (
              <div className="divide-y divide-slate-800">
                {endpoints.map((ep) => {
                  const isRevealed = Boolean(revealedSecrets[ep._id]);
                  const maskedSecret =
                    ep.secretKey && ep.secretKey.length > 12
                      ? `${ep.secretKey.slice(0, 8)}••••••••••••${ep.secretKey.slice(-6)}`
                      : ep.secretKey;

                  return (
                    <div key={ep._id} className="p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium border ${
                              ep.isActive
                                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                                : 'bg-slate-800 border-slate-700 text-slate-400'
                            }`}
                          >
                            {ep.isActive ? 'Active' : 'Inactive'}
                          </span>
                          <span className="text-sm font-medium text-white truncate">{ep.targetUrl}</span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {(ep.subscribedEvents || []).map((ev) => (
                            <span
                              key={ev}
                              className="rounded-md bg-slate-950 border border-slate-800 px-2 py-0.5 text-[11px] font-mono text-indigo-300"
                            >
                              {ev}
                            </span>
                          ))}
                        </div>

                        <div className="flex items-center gap-2 text-xs text-slate-400">
                          <span>HMAC Secret:</span>
                          <code className="font-mono text-slate-300 break-all">
                            {isRevealed ? ep.secretKey : maskedSecret}
                          </code>
                          <button
                            type="button"
                            onClick={() =>
                              setRevealedSecrets((prev) => ({ ...prev, [ep._id]: !prev[ep._id] }))
                            }
                            className="text-slate-400 hover:text-white p-0.5 cursor-pointer"
                            title={isRevealed ? 'Hide secret' : 'Reveal secret'}
                          >
                            {isRevealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCopySecret(ep)}
                            className="text-slate-400 hover:text-white p-0.5 cursor-pointer"
                            title="Copy HMAC secret"
                          >
                            {copiedId === ep._id ? (
                              <Check className="h-3.5 w-3.5 text-emerald-400" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleSendTestEvent(ep.subscribedEvents?.[0] || '*')}
                          className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/30 bg-indigo-500/10 hover:bg-indigo-500/20 px-2.5 py-1.5 text-xs font-medium text-indigo-300 transition cursor-pointer"
                          title="Send Test Event"
                        >
                          <Send className="h-3.5 w-3.5" />
                          Test
                        </button>
                        <button
                          type="button"
                          onClick={() => handleToggle(ep)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition cursor-pointer"
                          title={ep.isActive ? 'Disable endpoint' : 'Enable endpoint'}
                        >
                          <Power className="h-3.5 w-3.5" />
                          {ep.isActive ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(ep._id)}
                          className="inline-flex items-center rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 p-1.5 text-rose-300 transition cursor-pointer"
                          title="Delete endpoint"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
