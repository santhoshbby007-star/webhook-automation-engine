const Redis = require('ioredis');

function createRedisClient(url = process.env.REDIS_URL || 'redis://localhost:6379') {
  const client = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 3,
  });

  client.on('error', (err) => {
    console.error('[Redis] Connection error:', err.message);
  });

  return client;
}

function createBullMQConnection(url = process.env.REDIS_URL || 'redis://localhost:6379') {
  const client = new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
  });

  client.on('error', (err) => {
    console.error('[BullMQ Redis] Connection error:', err.message);
  });

  return client;
}

const redis = createRedisClient();

async function connectRedis() {
  if (redis.status === 'wait') {
    await redis.connect();
  }
  return redis;
}

async function disconnectRedis() {
  if (redis.status === 'ready' || redis.status === 'connecting' || redis.status === 'connect') {
    await redis.quit();
  }
}

module.exports = {
  createRedisClient,
  createBullMQConnection,
  redis,
  connectRedis,
  disconnectRedis,
};
