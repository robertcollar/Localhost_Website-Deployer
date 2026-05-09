const express = require('express');
const { exec } = require('child_process');
const path = require('path');
const SmeeClient = require('smee-client');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── CONFIG ────────────────────────────────────────────────────────────────
const PORT        = 3000;
const SMEE_URL    = 'https://smee.io/3lxm8NudzEg1Dxf';
const PROJECT_DIR = __dirname;
// ───────────────────────────────────────────────────────────────────────────

// Start smee tunnel (forwards GitHub webhooks to localhost)
const smee = new SmeeClient({
  source: SMEE_URL,
  target: `http://localhost:${PORT}/webhook`,
  logger: console
});
smee.start();
console.log(`Smee tunnel active: ${SMEE_URL} → localhost:${PORT}/webhook`);

// ── GitHub push webhook ─────────────────────────────────────────────────────
app.post('/webhook', (req, res) => {
  const event = req.headers['x-github-event'];
  if (event !== 'push') return res.sendStatus(200);

  console.log('\n[webhook] Push received — running git pull...');
  res.sendStatus(200);

  exec('git pull', { cwd: PROJECT_DIR }, (err, stdout, stderr) => {
    if (err) {
      console.error('[git pull] Error:', stderr);
      return;
    }
    console.log('[git pull]', stdout.trim());
    console.log('[webhook] Done — localhost preview is up to date.');
  });
});

// ── Manual Vercel production deploy ────────────────────────────────────────
app.post('/deploy', (req, res) => {
  console.log('\n[deploy] Publishing to Vercel...');

  exec('vercel --prod --yes', { cwd: PROJECT_DIR }, (err, stdout, stderr) => {
    if (err) {
      console.error('[vercel] Error:', stderr);
      return res.status(500).json({ ok: false, error: stderr });
    }
    const output = stdout.trim();
    console.log('[vercel]', output);

    // Extract the live URL from vercel output
    const urlMatch = output.match(/https:\/\/[^\s]+\.vercel\.app/);
    const url = urlMatch ? urlMatch[0] : null;
    res.json({ ok: true, url });
  });
});

// ── Status endpoint ─────────────────────────────────────────────────────────
app.get('/status', (req, res) => {
  exec('git log -1 --format="%h %s %cr"', { cwd: PROJECT_DIR }, (err, stdout) => {
    res.json({
      status: 'running',
      lastCommit: err ? 'unknown' : stdout.trim()
    });
  });
});

app.listen(PORT, () => {
  console.log(`\nLocalhost Hub running at http://localhost:${PORT}`);
  console.log('Waiting for GitHub pushes...\n');
});
