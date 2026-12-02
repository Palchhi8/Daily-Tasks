/**
 * Simulated orphaned legacy SLA poller holding port 5050
 * Causes EADDRINUSE when the modern sla-worker-api.js tries to bind.
 */
const net = require('net');
const fs = require('fs');

const PORT = 5050;
const LOG_FILE = process.env.SLA_LOG_FILE || '/var/log/support-desk/sla-worker.log';

const zombieServer = net.createServer((socket) => {
  socket.write('503 Legacy SLA Poller Stalled\n');
  socket.end();
});

zombieServer.listen(PORT, '0.0.0.0', () => {
  const msg = `[${new Date().toISOString()}] [WARN] [PID:${process.pid}] Legacy orphaned SLA poller holding 0.0.0.0:${PORT}\n`;
  fs.appendFileSync(LOG_FILE, msg, 'utf8');
});
