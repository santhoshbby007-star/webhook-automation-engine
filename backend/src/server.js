require('dotenv').config();

const http = require('http');
const app = require('./app');
const { connectDB, disconnectDB } = require('./config/db');
const { connectRedis, disconnectRedis } = require('./config/redis');
const { startWebhookWorker, closeWebhookQueues } = require('./queues/webhookQueue');
const { initSocket, closeSocket } = require('./realtime/socket');

const PORT = Number(process.env.PORT) || 5000;

async function startServer() {
  await connectDB();
  console.log('[MongoDB] Connected');

  await connectRedis();
  console.log('[Redis] Connected');

  const httpServer = http.createServer(app);
  initSocket(httpServer);
  console.log('[Socket.io] Attached to HTTP server');

  startWebhookWorker();
  console.log('[BullMQ] Webhook worker started');

  httpServer.listen(PORT, () => {
    console.log(`[Server] Listening on port ${PORT}`);
  });

  const shutdown = async (signal) => {
    console.log(`[Server] Received ${signal}, shutting down gracefully...`);
    httpServer.close(async () => {
      await Promise.allSettled([closeSocket(), closeWebhookQueues(), disconnectDB(), disconnectRedis()]);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('[Startup Error]', err);
  process.exit(1);
});
