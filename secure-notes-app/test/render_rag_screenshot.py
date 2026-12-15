import json
import os
import subprocess
from PIL import Image, ImageDraw, ImageFont

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL_OUT = os.path.join(ROOT_DIR, 'rag_prototype_screenshot.png')
ARTIFACT_DIR = r'C:\Users\jainp\.gemini\antigravity\brain\d07b84e0-1166-4d93-a704-711738c44ab7'
ARTIFACT_OUT = os.path.join(ARTIFACT_DIR, 'rag_prototype_screenshot.png')


def run_node_probe():
    script = r"""
    const { createRagService } = require('./src/services/ragService');
    (async () => {
      const rag = createRagService();
      const q1 = await rag.ask({ query: 'How does Secure Notes prevent key or IV reuse across notes?', topK: 2 });
      const q2 = await rag.ask({ query: 'Are plaintext notes stored in Redis cache, and when is access control checked?', topK: 2 });
      const notFound = await rag.ask({ query: 'Does Secure Notes support WebAuthn FIDO2 passkeys or FaceID login?', topK: 2 });
      const userAdminDoc = await rag.ask({ query: 'What is the emergency JWT_SECRET rollover containment runbook?', actingRole: 'USER', topK: 2 });
      const adminDoc = await rag.ask({ query: 'What is the emergency JWT_SECRET rollover containment runbook?', actingRole: 'ADMIN', topK: 2 });
      console.log(JSON.stringify({ q1, q2, notFound, userAdminDoc, adminDoc }));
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
    proc = subprocess.run(
        ['node', '--test', 'test/test_rag_pipeline.js'],
        cwd=ROOT_DIR,
        capture_output=True,
        text=True,
        check=True
    )
    return proc.stdout.strip().splitlines()


def load_font(size, bold=False):
    candidates = [
        r'C:\Windows\Fonts\consolab.ttf' if bold else r'C:\Windows\Fonts\consola.ttf',
        r'C:\Windows\Fonts\seguisb.ttf' if bold else r'C:\Windows\Fonts\segoeui.ttf',
    ]
    for p in candidates:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def wrap_line(text, width=102):
    words = text.split()
    lines, cur = [], ''
    for w in words:
        if len(cur) + len(w) + 1 <= width:
            cur = f'{cur} {w}'.strip()
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def render():
    probe = run_node_probe()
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
    draw.text((28, 18), 'Day-19: Tiny RAG Mini-Prototype — Secure Notes App', font=f_title, fill='#f8fafc')
    draw.text((28, 50), 'POST /api/rag/ask (JWT) | 4 Security Docs | ACL Classification Pre-Filter | Strictly Grounded + NOT FOUND', font=f_sub, fill='#94a3b8')

    # Left Card: Grounded Answers + Retrieved Chunks
    draw.rounded_rectangle([28, 102, 790, 515], radius=12, fill='#111827', outline='#334155', width=1)
    draw.text((44, 118), 'Retrieved Chunks & Context-Grounded Answers', font=f_h, fill='#38bdf8')

    y = 148
    for idx, (label, item, accent) in enumerate([
        ('Query 1 (Encryption)', probe['q1'], '#38bdf8'),
        ('Query 2 (Redis + ACL)', probe['q2'], '#34d399'),
    ], start=1):
        top = item['retrievedChunks'][0]
        draw.rounded_rectangle([44, y, 774, y + 165], radius=8, fill='#1e293b', outline=accent, width=1)
        q_title = f"{label}: \"{item['query']}\""
        if len(q_title) > 74:
            q_title = q_title[:71] + '..."'
        draw.text((56, y + 8), q_title, font=f_h, fill=accent)
        draw.text((56, y + 32), f"Chunk: {top['chunkId']} | cos={top['cosineSimilarity']:.4f} | ACL={top['classification']}", font=f_mono, fill='#a5f3fc')
        ans_lines = wrap_line(f"Grounded Answer: {item['answer']}", width=94)[:5]
        ay = y + 54
        for al in ans_lines:
            draw.text((56, ay), al, font=f_mono, fill='#e2e8f0')
            ay += 19
        y += 178

    # Right Card: "Not Found" + RBAC Clearance Guards
    draw.rounded_rectangle([808, 102, 1252, 515], radius=12, fill='#111827', outline='#334155', width=1)
    draw.text((824, 118), 'Not-Found & Access-Control Guards', font=f_h, fill='#fb7185')

    # Case 1: Unsupported Feature -> NOT_FOUND
    draw.rounded_rectangle([824, 150, 1236, 305], radius=8, fill='#2b161b', outline='#fb7185', width=1)
    draw.text((836, 158), 'Case A: Unsupported Feature ("Not Found")', font=f_h, fill='#fda4af')
    nf_q = wrap_line(f"Q: {probe['notFound']['query']}", width=49)
    ny = 184
    for l in nf_q:
        draw.text((836, ny), l, font=f_mono, fill='#ffe4e6')
        ny += 18
    draw.text((836, ny + 4), f"Status: {probe['notFound']['status']} | Chunks: 0", font=f_mono, fill='#fca5a5')
    nf_a = wrap_line(f"A: {probe['notFound']['answer']}", width=49)[:2]
    ny += 24
    for l in nf_a:
        draw.text((836, ny), l, font=f_mono, fill='#fecdd3')
        ny += 18

    # Case 2: RBAC ADMIN_ONLY doc enforcement
    draw.rounded_rectangle([824, 322, 1236, 498], radius=8, fill='#172536', outline='#fbbf24', width=1)
    draw.text((836, 330), 'Case B: RBAC Clearance on Admin Runbook', font=f_h, fill='#fbbf24')
    draw.text((836, 358), 'Doc: doc-ir-04 (classification: ADMIN_ONLY)', font=f_mono, fill='#fde68a')
    draw.text((836, 382), f"USER role  -> {probe['userAdminDoc']['status']} (0 chunks)", font=f_mono, fill='#fca5a5')
    adm_top = probe['adminDoc']['retrievedChunks'][0]
    draw.text((836, 404), f"ADMIN role -> {probe['adminDoc']['status']} ({adm_top['chunkId']})", font=f_mono, fill='#4ade80')
    adm_a = wrap_line(f"A: {probe['adminDoc']['answer']}", width=49)[:3]
    ay = 428
    for l in adm_a:
        draw.text((836, ay), l, font=f_mono, fill='#e2e8f0')
        ay += 18

    # Bottom Terminal Card
    draw.rounded_rectangle([28, 534, 1252, 876], radius=12, fill='#090d16', outline='#334155', width=1)
    draw.text((44, 550), '$ npm run test:rag  (node --test test/test_rag_pipeline.js)', font=f_h, fill='#fbbf24')

    ty = 582
    for raw_line in test_lines[:13]:
        line = (
            raw_line.replace('✔', '[PASS]')
            .replace('▶', '>')
            .replace('ℹ', '*')
        )
        col = '#4ade80' if ('[PASS]' in line or 'pass ' in line or 'fail 0' in line) else '#cbd5e1'
        draw.text((44, ty), line[:135], font=f_mono, fill=col)
        ty += 21

    img.save(LOCAL_OUT)
    os.makedirs(ARTIFACT_DIR, exist_ok=True)
    img.save(ARTIFACT_OUT)
    print(f'Saved screenshots to {LOCAL_OUT} and {ARTIFACT_OUT}')


if __name__ == '__main__':
    render()
