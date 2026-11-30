require('dotenv').config();
const app = require('./app');
const { connectWithRetry } = require('./config/db');

const PORT = process.env.PORT || 4000;

async function startServer() {
  try {
    console.log('====================================================');
    console.log(' Starting Secure Notes App Container Service...    ');
    console.log('====================================================');

    // Connect to database with retry logic for container initialization
    await connectWithRetry();

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`[HTTP] Secure Notes Server listening on port ${PORT}`);
      console.log(`[HTTP] Healthcheck URL: http://localhost:${PORT}/health`);
      console.log(`[HTTP] API Base URL:    http://localhost:${PORT}/api`);
    });
  } catch (err) {
    console.error('[FATAL] Failed to initialize Secure Notes Server:', err);
    process.exit(1);
  }
}

startServer();
