import json
import os
import subprocess
from PIL import Image, ImageDraw, ImageFont

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL_OUT = os.path.join(ROOT_DIR, 'semantic_search_screenshot.png')
ARTIFACT_DIR = r'C:\Users\jainp\.gemini\antigravity\brain\d07b84e0-1166-4d93-a704-711738c44ab7'
ARTIFACT_OUT = os.path.join(ARTIFACT_DIR, 'semantic_search_screenshot.png')


def run_node_probe():
    script = r"""
    const { createApp } = require('./src/app');
    (async () => {
      const app = createApp();
      const s = app.locals.semanticSearchService;
      const q1 = await s.search({ query: 'database sockets leaking when shutting down API', topK: 2 });
      const q2 = await s.search({ query: 'corporate signin keeps bouncing back to Okta IdP', topK: 2 });
      const q3 = await s.search({ query: 'prevent spam clicks from inflating answer karma', topK: 2, onlyAccepted: true });
      const offTopic = await s.search({ query: 'best sourdough pizza dough hydration ratio', topK: 3 });

      // Moderate q_102 to HIDDEN and verify MEMBER exclusion
      app.locals.qaService.moderatePost({
        questionId: 'q_102',
        actorRole: 'MODERATOR',
        targetStatus: 'HIDDEN',
        reason: 'PII redaction'
      });
      const memberHidden = await s.search({ query: 'corporate signin keeps bouncing back to Okta IdP', actingRole: 'MEMBER' });
      const modHidden = await s.search({ query: 'corporate signin keeps bouncing back to Okta IdP', actingRole: 'MODERATOR' });

      console.log(JSON.stringify({ q1, q2, q3, offTopic, memberHiddenCount: memberHidden.count, modHiddenTop: modHidden.matches[0] }));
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
        ['node', '--test', 'test/integration/semanticSearch.test.js'],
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


def render():
    probe = run_node_probe()
    test_lines = run_test_summary()

    W, H = 1280, 860
    img = Image.new('RGB', (W, H), '#0f172a')
    draw = ImageDraw.Draw(img)

    f_title = load_font(22, bold=True)
    f_sub = load_font(14, bold=False)
    f_h = load_font(16, bold=True)
    f_body = load_font(13, bold=False)
    f_mono = load_font(13, bold=False)

    # Header bar
    draw.rectangle([0, 0, W, 82], fill='#1e293b')
    draw.text((28, 18), 'Day-18: Embeddings & Semantic Search — Community Q&A Platform', font=f_title, fill='#f8fafc')
    draw.text((28, 50), 'GET /api/questions/search | Structure-Aware Chunking (500/80) | Moderation Pre-Filter | Hybrid Q&A Re-Ranker', font=f_sub, fill='#94a3b8')

    # Left card: Pipeline & Chunking Spec
    draw.rounded_rectangle([28, 102, 410, 470], radius=12, fill='#111827', outline='#334155', width=1)
    draw.text((44, 118), 'Pipeline Architecture & Guardrails', font=f_h, fill='#38bdf8')
    specs = [
        '1. Source Text:',
        '   Question = Title + Tags + Body',
        '   Answer   = Parent Title + Window',
        '',
        '2. Chunking:',
        '   500 chars (~125 tok), 80 overlap',
        '   Excludes PII (authorId/reason)',
        '',
        '3. Embedding Adapter:',
        '   Live: text-embedding-004',
        '   CI:   128-d L2-normalized dense',
        '',
        '4. Pre-Filter & Re-Ranking:',
        '   Block HIDDEN/REMOVED for MEMBER',
        '   Threshold: cosine >= 0.25',
        '   hybrid = 0.8*cos + accept + vote'
    ]
    y = 152
    for line in specs:
        color = '#e2e8f0' if not line.startswith(('1.', '2.', '3.', '4.')) else '#a5f3fc'
        draw.text((44, y), line, font=f_mono, fill=color)
        y += 19

    # Right card: 3 Evaluation Queries + Failure Cases
    draw.rounded_rectangle([430, 102, 1252, 470], radius=12, fill='#111827', outline='#334155', width=1)
    draw.text((448, 118), 'Live Evaluation Queries & Failure Case Verification', font=f_h, fill='#34d399')

    rows = [
        ('Eval 1', probe['q1']['query'], probe['q1']['matches'][0], '#38bdf8'),
        ('Eval 2', probe['q2']['query'], probe['q2']['matches'][0], '#34d399'),
        ('Eval 3 (Accepted)', probe['q3']['query'], probe['q3']['matches'][0], '#c084fc'),
    ]
    ry = 154
    for label, qtext, m, accent in rows:
        draw.rounded_rectangle([448, ry, 1234, ry + 68], radius=8, fill='#1e293b', outline=accent, width=1)
        draw.text((460, ry + 8), f'{label}: "{qtext}"', font=f_h, fill=accent)
        meta = (f"Top Match: {m['chunkId']}  |  cos={m['cosineSimilarity']:.4f}  "
                f"|  hybrid={m['hybridScore']:.4f}  |  accepted={m['isAccepted']}  |  score={m['score']}")
        draw.text((460, ry + 36), meta, font=f_mono, fill='#e2e8f0')
        ry += 80

    # Failure guard box
    draw.rounded_rectangle([448, ry, 1234, ry + 78], radius=8, fill='#2b161b', outline='#fb7185', width=1)
    draw.text((460, ry + 8), 'Failure Guards Verified:', font=f_h, fill='#fda4af')
    draw.text(
        (460, ry + 32),
        f"Off-topic ('sourdough pizza'): noRelevantMatch={probe['offTopic']['noRelevantMatch']}, count={probe['offTopic']['count']} (min cos >= 0.25)",
        font=f_mono,
        fill='#fecdd3'
    )
    draw.text(
        (460, ry + 52),
        f"HIDDEN q_102 -> MEMBER results={probe['memberHiddenCount']} (blocked), MODERATOR audit=1 ({probe['modHiddenTop']['parentQuestionStatus']})",
        font=f_mono,
        fill='#fecdd3'
    )

    # Bottom terminal panel: node --test output
    draw.rounded_rectangle([28, 494, 1252, 838], radius=12, fill='#090d16', outline='#334155', width=1)
    draw.text((44, 510), '$ npm run test:search  (node --test test/integration/semanticSearch.test.js)', font=f_h, fill='#fbbf24')

    ty = 542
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
