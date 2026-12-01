import { useCallback, useEffect, useState } from 'react';
import { api } from './lib/api';
import { createWebhookSocket } from './lib/socket';
import AuthView from './components/AuthView';
import OrgHeader from './components/OrgHeader';
import EndpointsManager from './components/EndpointsManager';
import DeliveryLogsTable from './components/DeliveryLogsTable';

const TOKEN_STORAGE_KEY = 'webhook_engine_token';

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_STORAGE_KEY) || '');
  const [user, setUser] = useState(null);
  const [organization, setOrganization] = useState(null);
  const [bootstrapping, setBootstrapping] = useState(Boolean(localStorage.getItem(TOKEN_STORAGE_KEY)));
  const [activeTab, setActiveTab] = useState('endpoints');
  const [endpoints, setEndpoints] = useState([]);
  const [logs, setLogs] = useState([]);
  const [socketConnected, setSocketConnected] = useState(false);

  const loadWorkspaceData = useCallback(async (authToken) => {
    const [endpointList, logList] = await Promise.all([
      api.listEndpoints(authToken),
      api.listLogs(authToken),
    ]);
    setEndpoints(endpointList);
    setLogs(logList);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function restoreSession() {
      if (!token) {
        setBootstrapping(false);
        return;
      }

      try {
        const session = await api.me(token);
        if (cancelled) return;
        setUser(session.user);
        setOrganization(session.organization);
        await loadWorkspaceData(token);
      } catch (_err) {
        if (cancelled) return;
        localStorage.removeItem(TOKEN_STORAGE_KEY);
        setToken('');
        setUser(null);
        setOrganization(null);
      } finally {
        if (!cancelled) {
          setBootstrapping(false);
        }
      }
    }

    restoreSession();
    return () => {
      cancelled = true;
    };
  }, [token, loadWorkspaceData]);

  useEffect(() => {
    if (!token || !organization) {
      setSocketConnected(false);
      return undefined;
    }

    const socket = createWebhookSocket(token);

    socket.on('connect', () => setSocketConnected(true));
    socket.on('disconnect', () => setSocketConnected(false));
    socket.on('delivery:update', (update) => {
      if (!update || !update._id) return;
      setLogs((prev) => {
        const idx = prev.findIndex((item) => item._id === update._id);
        if (idx === -1) {
          return [update, ...prev];
        }
        const next = [...prev];
        next[idx] = { ...next[idx], ...update };
        return next;
      });
    });

    return () => {
      socket.disconnect();
      setSocketConnected(false);
    };
  }, [token, organization]);

  async function handleAuthenticated(authResult) {
    setToken(authResult.token);
    setUser(authResult.user);
    setOrganization(authResult.organization);
    await loadWorkspaceData(authResult.token);
  }

  function handleLogout() {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    setToken('');
    setUser(null);
    setOrganization(null);
    setEndpoints([]);
    setLogs([]);
    setSocketConnected(false);
  }

  if (bootstrapping) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center text-sm text-slate-400">
        Restoring tenant session...
      </div>
    );
  }

  if (!token || !organization) {
    return <AuthView onAuthenticated={handleAuthenticated} />;
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <OrgHeader
        organization={organization}
        user={user}
        socketConnected={socketConnected}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        onLogout={handleLogout}
      />

      <main className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-6">
        {activeTab === 'endpoints' ? (
          <EndpointsManager
            token={token}
            endpoints={endpoints}
            onEndpointsChange={setEndpoints}
          />
        ) : (
          <DeliveryLogsTable
            token={token}
            logs={logs}
            endpoints={endpoints}
            onRefresh={() => loadWorkspaceData(token)}
          />
        )}
      </main>
    </div>
  );
}
