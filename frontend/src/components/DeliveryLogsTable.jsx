import { useState } from 'react';
import { RotateCcw, RefreshCw, AlertCircle } from 'lucide-react';
import { api } from '../lib/api';

const STATUS_STYLES = {
  delivered: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300',
  pending: 'bg-sky-500/10 border-sky-500/30 text-sky-300',
  retrying: 'bg-amber-500/10 border-amber-500/30 text-amber-300',
  dlq: 'bg-rose-500/10 border-rose-500/30 text-rose-300',
  failed: 'bg-rose-500/10 border-rose-500/30 text-rose-300',
};

const FILTERS = ['all', 'pending', 'delivered', 'retrying', 'dlq'];

export default function DeliveryLogsTable({ token, logs, endpoints, onRefresh }) {
  const [statusFilter, setStatusFilter] = useState('all');
  const [replayingId, setReplayingId] = useState(null);
  const [error, setError] = useState('');

  const endpointUrlMap = Object.fromEntries(endpoints.map((ep) => [ep._id, ep.targetUrl]));

  const visibleLogs =
    statusFilter === 'all' ? logs : logs.filter((log) => log.status === statusFilter);

  async function handleReplay(logId) {
    setError('');
    setReplayingId(logId);
    try {
      await api.replayLog(token, logId);
    } catch (err) {
      setError(err.message || 'Failed to replay delivery');
    } finally {
      setReplayingId(null);
    }
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-sm text-rose-300">
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          {FILTERS.map((status) => (
            <button
              key={status}
              type="button"
              onClick={() => setStatusFilter(status)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium capitalize transition cursor-pointer ${
                statusFilter === status
                  ? 'bg-indigo-600 text-white'
                  : 'border border-slate-800 bg-slate-900 text-slate-400 hover:text-white'
              }`}
            >
              {status}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={onRefresh}
          className="inline-flex items-center gap-1.5 self-start rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition cursor-pointer"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </button>
      </div>

      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 bg-slate-950/60 text-slate-400 uppercase tracking-wider">
              <tr>
                <th className="px-4 py-3 font-medium">Event ID</th>
                <th className="px-4 py-3 font-medium">Target URL</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Attempts</th>
                <th className="px-4 py-3 font-medium">HTTP Code</th>
                <th className="px-4 py-3 font-medium">Latency</th>
                <th className="px-4 py-3 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {visibleLogs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-sm text-slate-400">
                    No delivery logs found. Trigger a test event to watch live deliveries arrive here.
                  </td>
                </tr>
              ) : (
                visibleLogs.map((log) => {
                  const targetUrl = log.targetUrl || endpointUrlMap[log.endpointId] || log.endpointId;
                  const canReplay = ['dlq', 'failed', 'retrying'].includes(log.status);
                  const badgeStyle =
                    STATUS_STYLES[log.status] || 'bg-slate-800 border-slate-700 text-slate-300';

                  return (
                    <tr key={log._id} className="hover:bg-slate-800/30 transition">
                      <td className="px-4 py-3 font-mono text-slate-200 whitespace-nowrap">
                        {log.eventId}
                      </td>
                      <td className="px-4 py-3 text-slate-300 max-w-xs truncate" title={targetUrl}>
                        {targetUrl}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium uppercase ${badgeStyle}`}
                        >
                          {log.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-300">{log.attemptCount ?? 0}</td>
                      <td className="px-4 py-3 font-mono text-slate-300">
                        {log.responseCode ?? '—'}
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-300">
                        {log.latencyMs !== null && log.latencyMs !== undefined ? `${log.latencyMs} ms` : '—'}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        {canReplay ? (
                          <button
                            type="button"
                            disabled={replayingId === log._id}
                            onClick={() => handleReplay(log._id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 disabled:opacity-50 px-2.5 py-1 text-xs font-medium text-amber-300 transition cursor-pointer"
                          >
                            <RotateCcw className="h-3 w-3" />
                            {replayingId === log._id ? 'Replaying...' : 'Replay'}
                          </button>
                        ) : (
                          <span className="text-slate-600">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
