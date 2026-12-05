const { createClient } = require('redis');

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

let redisClient = null;
let redisReady = false;

async function connectRedis() {
  if (redisClient && redisReady) return redisClient;

  redisClient = createClient({
    url: REDIS_URL,
    socket: {
      reconnectStrategy: (retries) => {
        if (retries > 10) {
          return new Error('Redis max reconnection attempts reached');
        }
        return Math.min(retries * 200, 2000);
      }
    }
  });

  redisClient.on('ready', () => {
    redisReady = true;
    console.log(`[REDIS] Connected and ready at ${REDIS_URL}`);
  });

  redisClient.on('error', (err) => {
    redisReady = false;
    console.warn(`[REDIS WARN] Cache unavailable (${err.message}). Falling back to MongoDB.`);
  });

  redisClient.on('end', () => {
    redisReady = false;
  });

  try {
    await redisClient.connect();
  } catch (err) {
    redisReady = false;
    console.warn(`[REDIS WARN] Initial connection failed: ${err.message}. App will run in cache-bypass mode.`);
  }

  return redisClient;
}

function getRedisClient() {
  return redisClient;
}

function isRedisReady() {
  return Boolean(redisClient && redisReady && redisClient.isOpen);
}

/**
 * Allows unit/integration tests to inject an isolated in-memory Redis store
 * when executing offline without a live Redis daemon.
 */
function setRedisClientForTest(mockClient, ready = true) {
  redisClient = mockClient;
  redisReady = ready;
}

module.exports = {
  connectRedis,
  getRedisClient,
  isRedisReady,
  setRedisClientForTest
};
