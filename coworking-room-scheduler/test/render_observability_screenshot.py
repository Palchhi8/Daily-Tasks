import json
import os
import subprocess
from PIL import Image, ImageDraw, ImageFont

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL_OUT = os.path.join(ROOT_DIR, 'observability_day22_screenshot.png')
ARTIFACT_DIR = r'C:\Users\jainp\.gemini\antigravity\brain\d07b84e0-1166-4d93-a704-711738c44ab7'
ARTIFACT_OUT = os.path.join(ARTIFACT_DIR, 'observability_day22_screenshot.png')


def run_obs_probe():
    script = r"""
    process.env.OBS_SILENT = 'true';
    const app = require('./src/app');
    const Room = require('./src/models/Room');
    const Booking = require('./src/models/Booking');
    const { generateToken } = require('./src/middleware/auth');
    const { observability } = require('./src/services/observabilityService');

    (async () => {
      const token = generateToken({ _id: 'u1', email: 'alice@acme.com', role: 'MEMBER', name: 'Alice' });
      const db = [];
      let delayMs = 0;

      Room.findOne = async ({ roomId }) => ({ roomId, name: 'Apollo Conference Room A', capacity: 12 });
      Booking.find = (q) => ({
        lean: async () => {
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          return db.filter((b) => b.roomId === q.roomId && b.status === q.status && b.startTime < q.startTime.$lt && b.endTime > q.endTime.$gt);
        }
      });
      Booking.create = async (d) => { db.push(d); return d; };

      const server = app.listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      observability.reset();

      const post = (corr, start, end) => fetch(`${base}/api/bookings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-correlation-id': corr },
        body: JSON.stringify({ roomId: 'room_conference_a', startTime: start, endTime: end, purpose: 'Sync' })
      });

      await post('corr-ok-1', '2026-12-22T09:00:00.000Z', '2026-12-22T10:00:00.000Z');
      await post('corr-ok-2', '2026-12-22T11:00:00.000Z', '2026-12-22T12:00:00.000Z');
      await post('corr-conflict-3', '2026-12-22T11:30:00.000Z', '2026-12-22T12:30:00.000Z');

      const healthyAlert = await (await fetch(`${base}/api/observability/alerts`)).json();

      delayMs = 280;
      await post('corr-incident-slow-db-911', '2026-12-22T15:00:00.000Z', '2026-12-22T16:00:00.000Z');

      const firingAlert = await (await fetch(`${base}/api/observability/alerts`)).json();
      const diagLogs = await (await fetch(`${base}/api/observability/logs?correlationId=corr-incident-slow-db-911`)).json();

      await new Promise((r) => server.close(r));
      console.log(JSON.stringify({ healthyAlert: healthyAlert.data, firingAlert: firingAlert.data, diagLogs: diagLogs.data }));
    })();
    """
    proc = subprocess.run(
        ['node', '-e', script],
        cwd=ROOT_DIR,
        capture_output=True,
        text=True,
        check=True
    )
    return json.loads(proc.stdout.strip())


def run_test_summary():
    env = os.environ.copy()
    env['OBS_SILENT'] = 'true'
    proc = subprocess.run(
        ['node', '--test', 'test/test_observability.js'],
        cwd=ROOT_DIR,
        env=env,
        capture_output=True,
        text=True,
        check=True
    )
    return [ln for ln in proc.stdout.strip().splitlines() if not ln.startswith('[WARN]')]


def load_font(size, bold=False):
    candidates = [
        r'C:\Windows\Fonts\consolab.ttf' if bold else r'C:\Windows\Fonts\consola.ttf',
        r'C:\Windows\Fonts\seguisb.ttf' if bold else r'C:\Windows\Fonts\segoeui.ttf',
    ]
    for p in candidates:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def render():
    probe = run_obs_probe()
    test_lines = run_test_summary()

    W, H = 1280, 900
    img = Image.new('RGB', (W, H), '#0f172a')
    draw = ImageDraw.Draw(img)

    f_title = load_font(22, bold=True)
    f_sub = load_font(14, bold=False)
    f_h = load_font(16, bold=True)
    f_mono = load_font(13, bold=False)

    # Header
    draw.rectangle([0, 0, W, 82], fill='#1e293b')
    draw.text((28, 18), 'Day-22: Observability — Coworking Room Scheduler', font=f_title, fill='#f8fafc')
    draw.text((28, 50), 'Structured JSON Logs | X-Correlation-Id Tracing | 3 Core Metrics | Slow Overlap Alert & Incident Diagnosis', font=f_sub, fill='#94a3b8')

    # Left Card: 3 Metrics + Alert Status
    draw.rounded_rectangle([28, 102, 610, 520], radius=12, fill='#111827', outline='#334155', width=1)
    draw.text((44, 118), '3 Key Metrics & Alert Transition (OK -> FIRING)', font=f_h, fill='#38bdf8')

    fa = probe['firingAlert']
    m = fa['metrics']
    lat = m['booking_overlap_check_duration_ms']
    conf = m['booking_overlap_conflicts_total']
    http = m['api_http_requests_total']

    lines_left = [
        f"Metric 1: booking_overlap_check_duration_ms",
        f"   count={lat['count']} | avg={lat['avgMs']}ms | p95={lat['p95Ms']}ms | max={lat['maxMs']}ms",
        "",
        f"Metric 2: booking_overlap_conflicts_total",
        f"   attempts={conf['totalAttempts']} | confirmed={conf['confirmedCount']} | conflicts={conf['conflictCount']} ({conf['conflictRatePct']}%)",
        "",
        f"Metric 3: api_http_requests_total",
        f"   total={http['total']} | 2xx={http['byStatusFamily']['2xx']} | 4xx={http['byStatusFamily']['4xx']} | 5xx={http['byStatusFamily']['5xx']}",
        "",
        f"Alert: {fa['alertName']}",
        f"   Before Incident -> state={probe['healthyAlert']['state']}",
        f"   After 280ms Lag -> state={fa['state']} (severity={fa['severity']})",
    ]
    ly = 152
    for ln in lines_left:
        col = '#a5f3fc' if ln.startswith(('Metric', 'Alert')) else '#e2e8f0'
        if 'FIRING' in ln:
            col = '#fb7185'
        elif 'state=OK' in ln:
            col = '#4ade80'
        draw.text((44, ly), ln, font=f_mono, fill=col)
        ly += 22

    # Trigger reason box inside Left Card
    draw.rounded_rectangle([44, 424, 592, 502], radius=8, fill='#2b161b', outline='#fb7185', width=1)
    draw.text((56, 434), 'Alert Triggered Reason(s):', font=f_h, fill='#fda4af')
    ry = 460
    for r in fa['triggeredReasons'][:2]:
        draw.text((56, ry), f"- {r[:68]}", font=f_mono, fill='#ffe4e6')
        ry += 18

    # Right Card: Correlation Trace & Diagnosis Logs
    draw.rounded_rectangle([628, 102, 1252, 520], radius=12, fill='#111827', outline='#334155', width=1)
    draw.text((644, 118), 'Incident Diagnosis via correlationId Logs', font=f_h, fill='#34d399')
    draw.text((644, 146), 'Query: GET /api/observability/logs?correlationId=corr-incident-slow-db-911', font=f_mono, fill='#94a3b8')

    dy = 178
    for log in probe['diagLogs']:
        is_slow = log.get('slowQueryDetected') is True
        border = '#fb7185' if is_slow else '#334155'
        bg = '#2b161b' if is_slow else '#1e293b'
        draw.rounded_rectangle([644, dy, 1236, dy + 68], radius=8, fill=bg, outline=border, width=1)
        hdr = f"[{log['level']}] event={log['event']} | corr={log['correlationId']}"
        draw.text((656, dy + 8), hdr, font=f_mono, fill='#fda4af' if is_slow else '#a5f3fc')
        detail = f"room={log.get('roomId', '-')} | durationMs={log.get('durationMs', '-')} | status={log.get('statusCode', '-')} | slow={log.get('slowQueryDetected', False)}"
        draw.text((656, dy + 36), detail, font=f_mono, fill='#ffe4e6' if is_slow else '#e2e8f0')
        dy += 80

    # Bottom Terminal Panel
    draw.rounded_rectangle([28, 538, 1252, 878], radius=12, fill='#090d16', outline='#334155', width=1)
    draw.text((44, 554), '$ npm run test:obs  (node --test test/test_observability.js)', font=f_h, fill='#fbbf24')

    ty = 586
    for raw_line in test_lines[:12]:
        line = (
            raw_line.replace('✔', '[PASS]')
            .replace('▶', '>')
            .replace('ℹ', '*')
        )
        col = '#4ade80' if ('[PASS]' in line or 'pass ' in line or 'fail 0' in line) else '#cbd5e1'
        draw.text((44, ty), line[:135], font=f_mono, fill=col)
        ty += 22

    img.save(LOCAL_OUT)
    os.makedirs(ARTIFACT_DIR, exist_ok=True)
    img.save(ARTIFACT_OUT)
    print(f'Saved screenshots to {LOCAL_OUT} and {ARTIFACT_OUT}')


if __name__ == '__main__':
    render()
