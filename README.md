# Webhook Automation Engine

A multi-tenant, real-time webhook delivery and automation platform built with Node.js, Express, MongoDB 7, Redis 7, BullMQ, Socket.io, React, Vite, and Tailwind CSS.

## Key Features

- **Strict Multi-Tenant Isolation**: Every JWT encodes `orgId`; `authMiddleware` attaches `req.orgId` and Socket.io joins clients into `org:${orgId}` rooms so queries and real-time updates remain scoped to a single organization.
- **Distributed Sliding-Window Rate Limiter**: Atomic Redis Lua script (`ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`) keyed by `rate_limit:${orgId}` with unique sorted-set members per request to eliminate same-millisecond collisions, returning `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `Retry-After` headers.
- **Reliable Async Delivery & Dead-Letter Queue**: BullMQ `webhook-delivery` queue with 5 attempts, exponential backoff (`3000` ms base delay), `axios` 5-second request timeout, and automatic dead-lettering to `webhook-dlq` after exhausting retries.
- **HMAC-SHA256 Payload Signing**: Every outgoing webhook carries `X-Webhook-Signature: t=<timestamp>,v1=<hmac_sha256_hex>` signed using the endpoint's 32-byte hex `secretKey`.
- **Real-Time Dashboard**: React + Vite + Tailwind CSS UI with organization API key management, endpoint CRUD & test event triggers, and live Socket.io `delivery:update` streaming with one-click DLQ/failed replay.

## System Architecture

```mermaid
flowchart TD
  Client["React + Vite Dashboard (Socket.io Client)"]
  API["Express API Server (JWT Auth & Tenant Context)"]
  RL["Redis Sliding-Window Rate Limiter (Lua Sorted Sets)"]
  Mongo["MongoDB 7 (Organizations, Users, Endpoints, DeliveryLogs)"]
  Queue["BullMQ Queue (webhook-delivery)"]
  Worker["BullMQ Worker (HMAC-SHA256 + Axios 5s Timeout)"]
  DLQ["BullMQ Dead-Letter Queue (webhook-dlq)"]
  Socket["Socket.io Server (Room: org:orgId)"]
  Target["External Customer Webhook Receiver"]

  Client -->|"HTTPS REST + JWT"| API
  Client <-->|"WebSocket + JWT Handshake"| Socket
  API -->|"ZREMRANGEBYSCORE / ZADD / ZCARD"| RL
  API -->|"Tenant-Scoped Queries"| Mongo
  API -->|"Enqueue Event (5 Attempts, Exp Backoff)"| Queue
  Queue --> Worker
  Worker -->|"POST + X-Webhook-Signature"| Target
  Worker -->|"Update DeliveryLog Status & Latency"| Mongo
  Worker -->|"Emit delivery:update"| Socket
  Worker -->|"After 5 Failed Attempts"| DLQ
```

## Tech Stack

| Layer | Technology |
| --- | --- |
| Backend Runtime | Node.js, Express, `cors`, `dotenv` |
| Auth & Security | `jsonwebtoken`, `bcryptjs`, Node `crypto` (HMAC-SHA256) |
| Database | MongoDB 7, Mongoose |
| Rate Limiting & Queues | Redis 7, `ioredis`, BullMQ, `axios` |
| Real-Time Streaming | Socket.io (`socket.io`, `socket.io-client`) |
| Frontend | React 19, Vite, Tailwind CSS v4, `lucide-react` |
| Infrastructure | Docker Compose (`mongo:7`, `redis:7-alpine`) |

## Project Structure

```text
.
├── docker-compose.yml          # MongoDB 7 & Redis 7 services
├── backend/
│   ├── src/
│   │   ├── config/             # db.js (MongoDB) & redis.js (ioredis + BullMQ connections)
│   │   ├── controllers/        # authController.js
│   │   ├── middleware/         # authMiddleware.js & rateLimiter.js
│   │   ├── models/             # Organization, User, WebhookEndpoint, DeliveryLog
│   │   ├── queues/             # webhookQueue.js (producer, worker, DLQ)
│   │   ├── realtime/           # socket.js (Socket.io auth & delivery:update emitter)
│   │   ├── routes/             # authRoutes, endpointRoutes, eventRoutes, logRoutes
│   │   ├── app.js              # Express app configuration
│   │   └── server.js           # HTTP + Socket.io server & BullMQ worker startup
│   └── tests/                  # Node test runner suites
└── frontend/
    └── src/
        ├── components/         # AuthView, OrgHeader, EndpointsManager, DeliveryLogsTable
        └── lib/                # api.js & socket.js
```

## Setup & Running Locally

### 1. Start MongoDB 7 and Redis 7 with Docker

```powershell
docker compose up -d
docker compose ps
```

### 2. Configure and Start the Backend

```powershell
cd backend
cp .env.example .env
npm install
npm run dev
```

The backend runs on `http://localhost:5000` by default.

### 3. Configure and Start the Frontend

```powershell
cd frontend
cp .env.example .env
npm install
npm run dev
```

The Vite dashboard runs on `http://localhost:5173`.

### 4. Run Tests & Builds

```powershell
npm --prefix backend test
npm --prefix frontend run build
```

## API Reference

All protected routes require `Authorization: Bearer <jwt>`.

### Authentication (`/api/auth`)

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/auth/register` | Public | Creates a new `Organization` and an `admin` `User`, returning `{ token, organization, user }`. |
| `POST` | `/api/auth/login` | Public | Authenticates user credentials and returns `{ token, user, organization }`. |
| `GET` | `/api/auth/me` | JWT | Returns current `user` and `organization` scoped to `req.orgId`. |

### Webhook Endpoints (`/api/endpoints`)

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/endpoints` | JWT | Creates a `WebhookEndpoint` (`targetUrl`, `subscribedEvents`, optional `secretKey` or auto-generated 32-byte hex). |
| `GET` | `/api/endpoints` | JWT | Lists all endpoints belonging to `req.orgId`. |
| `PATCH` | `/api/endpoints/:id/toggle` | JWT | Toggles `isActive` (or updates fields on `PATCH /api/endpoints/:id`). |
| `DELETE` | `/api/endpoints/:id` | JWT | Deletes an endpoint scoped to `req.orgId`. |

### Event Trigger & Rate Limiting (`/api/events`)

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/events/trigger` | JWT + Rate Limiter | Accepts `{ eventId?, eventType?, payload? }`, enqueues delivery jobs for active matching endpoints, and returns `202` `{ status: "accepted", eventId, orgId }`. |

Every response from `/api/events/trigger` includes:
- `X-RateLimit-Limit` (default `60` requests per `60` seconds per organization)
- `X-RateLimit-Remaining`
- `Retry-After` (seconds until window slot opens when `429 Too Many Requests` is returned)

### Delivery Logs & Replay (`/api/logs`)

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/logs` | JWT | Lists delivery logs scoped to `req.orgId` (supports `?status=`, `?endpointId=`, `?eventId=`, `?page=`, `?limit=`). |
| `POST` | `/api/logs/:logId/replay` | JWT | Re-enqueues a `dlq`, `failed`, or `retrying` delivery log onto `webhook-delivery` (`202`). |

### Real-Time Socket.io Events

Connect to `http://localhost:5000` with `{ auth: { token } }`. Clients are verified on handshake and joined to `org:${orgId}`.

- **`delivery:update`**: Emitted whenever a delivery log is created (`pending`) or updated (`delivered`, `retrying`, `dlq`) with `{ _id, orgId, endpointId, targetUrl, eventId, eventType, status, attemptCount, responseCode, latencyMs, errorMessage }`.

## Verifying `X-Webhook-Signature`

Receivers can verify webhook authenticity by splitting `X-Webhook-Signature` (`t=<timestamp>,v1=<signature>`) and computing an HMAC-SHA256 over `${timestamp}.${rawBody}`:

```js
const crypto = require('crypto');

function verifySignature(rawBody, signatureHeader, secretKey) {
  const parts = Object.fromEntries(signatureHeader.split(',').map((p) => p.split('=')));
  const expected = crypto
    .createHmac('sha256', secretKey)
    .update(`${parts.t}.${rawBody}`)
    .digest('hex');

  return crypto.timingSafeEqual(Buffer.from(parts.v1, 'hex'), Buffer.from(expected, 'hex'));
}
```
