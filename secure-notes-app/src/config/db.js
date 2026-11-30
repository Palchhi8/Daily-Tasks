const mongoose = require('mongoose');

const MONGO_URI =
  process.env.MONGO_URI ||
  'mongodb://notes_admin:SecureMongoPassword987!@localhost:27017/secure_notes_db?authSource=admin';

/**
 * Connects to MongoDB with retry logic to handle container orchestration startup
 */
async function connectWithRetry(retries = 10, delay = 2000) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      console.log(`[DB] Attempting connection to MongoDB (Attempt ${attempt}/${retries})...`);
      const conn = await mongoose.connect(MONGO_URI, {
        serverSelectionTimeoutMS: 5000
      });
      console.log(`[DB] Successfully connected to MongoDB at ${conn.connection.host}:${conn.connection.port}`);
      console.log(`[DB] Database Name: ${conn.connection.name}`);
      return conn;
    } catch (err) {
      console.warn(`[DB WARN] MongoDB connection failed (Attempt ${attempt}/${retries}): ${err.message}`);
      if (attempt === retries) {
        console.error('[DB FATAL] Could not connect to MongoDB after multiple retries.');
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function isDbConnected() {
  return mongoose.connection.readyState === 1;
}

module.exports = { connectWithRetry, isDbConnected };
