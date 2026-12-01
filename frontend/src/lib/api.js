const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';

async function request(path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed with status ${res.status}`);
    err.status = res.status;
    err.headers = res.headers;
    throw err;
  }

  return { data, headers: res.headers, status: res.status };
}

export const api = {
  baseUrl: API_URL,

  async register({ organizationName, email, password, planTier = 'free' }) {
    const { data } = await request('/api/auth/register', {
      method: 'POST',
      body: { organizationName, email, password, planTier },
    });
    return data;
  },

  async login({ email, password }) {
    const { data } = await request('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    return data;
  },

  async me(token) {
    const { data } = await request('/api/auth/me', { token });
    return data;
  },

  async listEndpoints(token) {
    const { data } = await request('/api/endpoints', { token });
    return data.endpoints || [];
  },

  async createEndpoint(token, { targetUrl, subscribedEvents, secretKey }) {
    const body = { targetUrl, subscribedEvents };
    if (secretKey) {
      body.secretKey = secretKey;
    }
    const { data } = await request('/api/endpoints', {
      method: 'POST',
      token,
      body,
    });
    return data.endpoint;
  },

  async toggleEndpoint(token, id) {
    const { data } = await request(`/api/endpoints/${id}/toggle`, {
      method: 'PATCH',
      token,
    });
    return data.endpoint;
  },

  async deleteEndpoint(token, id) {
    const { data } = await request(`/api/endpoints/${id}`, {
      method: 'DELETE',
      token,
    });
    return data;
  },

  async triggerEvent(token, { eventType = '*', eventId, payload } = {}) {
    const body = { eventType, payload: payload ?? { test: true, sentAt: new Date().toISOString() } };
    if (eventId) {
      body.eventId = eventId;
    }
    const { data, headers } = await request('/api/events/trigger', {
      method: 'POST',
      token,
      body,
    });
    return {
      ...data,
      rateLimit: {
        limit: headers.get('X-RateLimit-Limit'),
        remaining: headers.get('X-RateLimit-Remaining'),
        retryAfter: headers.get('Retry-After'),
      },
    };
  },

  async listLogs(token, { status } = {}) {
    const params = new URLSearchParams();
    if (status && status !== 'all') {
      params.set('status', status);
    }
    const query = params.toString() ? `?${params.toString()}` : '';
    const { data } = await request(`/api/logs${query}`, { token });
    return data.logs || [];
  },

  async replayLog(token, logId) {
    const { data } = await request(`/api/logs/${logId}/replay`, {
      method: 'POST',
      token,
    });
    return data;
  },
};
