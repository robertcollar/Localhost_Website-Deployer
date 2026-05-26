const express  = require('express');
const fs       = require('fs');
const path     = require('path');
const { execSync, spawn, spawnSync } = require('child_process');
const os       = require('os');
const https    = require('https');

const app  = express();
const PORT = 3000;
const HOME = os.homedir();
// INSTALL_ROOT: read from C:\ProgramData\localhost-manager\install-root.txt
// Written there at install time so SYSTEM service and user processes both find it.
const PROGRAMDATA_DIR = 'C:\\ProgramData\\localhost-manager';
const INSTALL_ROOT = (() => {
  const candidates = [
    path.join(PROGRAMDATA_DIR, 'install-root.txt'),                              // machine-wide (preferred)
    path.join(HOME, '.localhost-manager', 'install-root.txt'),                   // user home fallback
  ];
  for (const c of candidates) {
    try { const v = fs.readFileSync(c,'utf8').trim(); if(v) return v; } catch {}
  }
  return path.join(HOME, '.localhost-manager');
})();
const REGISTRY     = path.join(INSTALL_ROOT, 'registry.json');
const CREDS_FILE   = path.join(INSTALL_ROOT, 'credentials.json');
const GITHUB_ROOT  = (() => {
  const candidates = [
    path.join(PROGRAMDATA_DIR, 'github-root.txt'),
    path.join(INSTALL_ROOT, 'github-root.txt'),
  ];
  for (const c of candidates) {
    try { const v = fs.readFileSync(c,'utf8').trim(); if(v) return v; } catch {}
  }
  return 'C:\\Github';
})();
const NSSM         = 'C:\\tools\\nssm\\nssm.exe';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// -- registry helpers ----------------------------------------------------------
const readReg  = () => { try { return JSON.parse(fs.readFileSync(REGISTRY,'utf8')); } catch { return {sites:[]}; } };
const writeReg = d  => fs.writeFileSync(REGISTRY, JSON.stringify(d,null,2));

// -- Credential helpers -- plain JSON (DPAPI abandoned: SYSTEM account cant decrypt user-scoped DPAPI)
function readCreds() {
  try { return JSON.parse(fs.readFileSync(CREDS_FILE, "utf8")); }
  catch { return {}; }
}
function saveCreds(obj) {
  try { fs.writeFileSync(CREDS_FILE, JSON.stringify(obj, null, 2), "utf8"); return true; }
  catch(e) { console.error("saveCreds failed:", e.message); return false; }
}

// -- NSSM + sc.exe helpers -----------------------------------------------------
function nssmExists() { return fs.existsSync(NSSM); }

// Get service status via sc.exe (always available on Windows, no NSSM needed)
function scServiceStatus(svcName) {
  try {
    const r = spawnSync('sc.exe', ['query', svcName], {encoding:'utf8'});
    const out = (r.stdout||'').toUpperCase();
    if (out.includes('RUNNING'))      return 'running';
    if (out.includes('PAUSED'))       return 'stopped';
    if (out.includes('STOPPED'))      return 'stopped';
    if (out.includes('START_PENDING'))return 'starting';
    if (out.includes('STOP_PENDING')) return 'stopping';
    if (out.includes('1060') || out.includes('does not exist') || r.status === 1060) return 'not_installed';
    if (out.includes('DISABLED'))     return 'disabled';
    return 'not_installed';
  } catch { return 'unknown'; }
}

// Enable a disabled service via sc.exe then start it
function scEnableAndStart(svcName) {
  try {
    spawnSync('sc.exe', ['config', svcName, 'start=', 'demand'], {encoding:'utf8'});
    spawnSync('sc.exe', ['start',  svcName],                     {encoding:'utf8'});
    return true;
  } catch { return false; }
}

function nssmServiceStatus(svcName) {
  // Try NSSM first, fall back to sc.exe
  if (nssmExists()) {
    try {
      const r = spawnSync(NSSM, ['status', svcName], {encoding:'utf8'});
      const out = (r.stdout||'').trim().toLowerCase();
      if (out.includes('running'))      return 'running';
      if (out.includes('stopped'))      return 'stopped';
      if (out.includes('paused'))       return 'paused';
      if (out.includes('disabled'))     return 'disabled';
      if (out.includes('not installed') || r.status !== 0) return scServiceStatus(svcName);
    } catch {}
  }
  return scServiceStatus(svcName);
}

function nssmAction(action, svcName) {
  try {
    // Try NSSM first
    if (nssmExists()) {
      // If service is disabled, re-enable it first
      const status = nssmServiceStatus(svcName);
      if ((action === 'start' || action === 'restart') && status === 'disabled') {
        spawnSync('sc.exe', ['config', svcName, 'start=', 'demand'], {encoding:'utf8'});
      }
      const r = spawnSync(NSSM, [action, svcName], {encoding:'utf8'});
      const out = ((r.stdout||'')+(r.stderr||'')).trim();
      if (r.status === 0) return { ok:true,  output: out };
      // NSSM failed -- try sc.exe fallback for start/stop
    }
    // sc.exe fallback
    if (action === 'start') {
      scEnableAndStart(svcName);
      const r2 = spawnSync('sc.exe', ['start', svcName], {encoding:'utf8'});
      return { ok: r2.status === 0, output: (r2.stdout||'')+(r2.stderr||'') };
    }
    if (action === 'stop') {
      const r2 = spawnSync('sc.exe', ['stop', svcName], {encoding:'utf8'});
      return { ok: r2.status === 0, output: (r2.stdout||'')+(r2.stderr||'') };
    }
    if (action === 'restart') {
      spawnSync('sc.exe', ['stop',  svcName], {encoding:'utf8'});
      setTimeout(()=>{}, 1500);
      const r2 = spawnSync('sc.exe', ['start', svcName], {encoding:'utf8'});
      return { ok: r2.status === 0, output: (r2.stdout||'')+(r2.stderr||'') };
    }
    return { ok:false, output: 'unknown action' };
  } catch(e) { return { ok:false, output:e.message }; }
}

// -- Static service definitions ------------------------------------------------
// These are always shown in the Services panel.
// Each site in the registry also gets a dynamic entry.
const STATIC_SERVICES = [
  {
    id:          'localhost-manager',
    name:        'Localhost Manager Dashboard',
    description: 'The main control panel at http://localhost:3000. Controls all other services and handles GitHub pushes and Vercel deploys.',
    port:        3000,
    system:      true
  }
];

const SYSTEM_PORTS = [
  { port:3000, domain:'localhost-manager', label:'Dashboard (this app)', system:true }
  // Port 3001 is reserved for wheelnamer.com -- it appears in Your Sites once that repo is cloned
];

// -- API: registry -------------------------------------------------------------
app.get('/api/registry', (_,res) => res.json({ sites:readReg().sites, system:SYSTEM_PORTS }));

app.get('/api/github-root', (_,res) => res.json({ root: GITHUB_ROOT }));

app.get('/api/scan-repos', (_,res) => {
  try {
    const fs2 = require('fs');
    const path2 = require('path');
    if (!fs2.existsSync(GITHUB_ROOT)) return res.json({ repos: [] });
    const entries = fs2.readdirSync(GITHUB_ROOT, { withFileTypes: true });
    const repos = entries
      .filter(e => e.isDirectory() && fs2.existsSync(path2.join(GITHUB_ROOT, e.name, '.git')))
      .map(e => ({ name: e.name, path: path2.join(GITHUB_ROOT, e.name) }));
    res.json({ repos });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/ports/available', (_,res) => {
  const taken = new Set([...SYSTEM_PORTS.map(s=>s.port), ...readReg().sites.map(s=>s.port)]);
  const av = []; for(let p=3002;p<=3099;p++) if(!taken.has(p)) av.push(p);
  res.json({ available:av });
});

// Helper: install a site as an NSSM Windows service
function installSiteService(svcName, siteDir, port) {
  try {
    if (!fs.existsSync(NSSM)) return { ok:false, error:'NSSM not found at '+NSSM };
    const candidates = [
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Program Files (x86)\\nodejs\\node.exe',
      path.join(HOME,'AppData','Roaming','nvm','current','node.exe')
    ];
    const nodePath = candidates.find(p => fs.existsSync(p)) || 'node';

    // Write a minimal static file server as lm-server.cjs (CommonJS, unaffected by package.json type:module)
    const srvFile = path.join(siteDir, 'lm-server.cjs');
    if (!fs.existsSync(srvFile)) {
      const staticSrv = [
        `'use strict';`,
        `const http=require('http'),fs=require('fs'),path=require('path');`,
        `const PORT=process.env.PORT||${port};`,
        `const DIST=path.join(__dirname,'dist');`,
        `const ROOT=fs.existsSync(DIST)?DIST:__dirname;`,
        `const MIME={'html':'text/html; charset=utf-8','css':'text/css','js':'application/javascript',`,
        `  'mjs':'application/javascript','json':'application/json','png':'image/png',`,
        `  'jpg':'image/jpeg','jpeg':'image/jpeg','gif':'image/gif','svg':'image/svg+xml',`,
        `  'ico':'image/x-icon','woff2':'font/woff2','woff':'font/woff','ttf':'font/ttf',`,
        `  'mp4':'video/mp4','webp':'image/webp','txt':'text/plain'};`,
        `const server=http.createServer((req,res)=>{`,
        `  try{`,
        `    let p=path.join(ROOT,decodeURIComponent(req.url.split('?')[0]));`,
        `    if(!p.startsWith(ROOT)){res.writeHead(403);return res.end('Forbidden');}`,
        `    if(fs.existsSync(p)&&fs.statSync(p).isDirectory())p=path.join(p,'index.html');`,
        `    if(!fs.existsSync(p)){res.writeHead(404);return res.end('404 Not found: '+req.url);}`,
        `    const ext=path.extname(p).slice(1).toLowerCase();`,
        `    res.writeHead(200,{'Content-Type':MIME[ext]||'application/octet-stream','Cache-Control':'no-cache'});`,
        `    fs.createReadStream(p).pipe(res);`,
        `  }catch(e){res.writeHead(500);res.end('Error: '+e.message);}`,
        `});`,
        `server.on('error',e=>{console.error('Server error:',e.message);process.exit(1);});`,
        `server.listen(PORT,'0.0.0.0',()=>console.log('Serving '+ROOT+' on port '+PORT));`,
        `process.on('uncaughtException',e=>console.error('Uncaught:',e.message));`
      ].join('\n');
      fs.writeFileSync(srvFile, staticSrv, 'utf8');
    }

    spawnSync(NSSM, ['install', svcName, nodePath],                          {encoding:'utf8'});
    spawnSync(NSSM, ['set', svcName, 'AppDirectory',      siteDir],          {encoding:'utf8'});
    spawnSync(NSSM, ['set', svcName, 'AppParameters',     'lm-server.cjs'],  {encoding:'utf8'});
    spawnSync(NSSM, ['set', svcName, 'AppEnvironmentExtra', `PORT=${port}`], {encoding:'utf8'});
    spawnSync(NSSM, ['set', svcName, 'Start', 'SERVICE_AUTO_START'],         {encoding:'utf8'});
    spawnSync(NSSM, ['set', svcName, 'AppStdout', path.join(siteDir,'service.log')],       {encoding:'utf8'});
    spawnSync(NSSM, ['set', svcName, 'AppStderr', path.join(siteDir,'service-error.log')], {encoding:'utf8'});
    spawnSync(NSSM, ['set', svcName, 'AppRotateFiles', '1'],                 {encoding:'utf8'});
    spawnSync(NSSM, ['start', svcName],                                      {encoding:'utf8'});
    return { ok:true };
  } catch(e) { return { ok:false, error:e.message }; }
}

// Helper: stop and remove an NSSM service
function removeSiteService(svcName) {
  try {
    if (fs.existsSync(NSSM)) {
      spawnSync(NSSM, ['stop',   svcName],           {encoding:'utf8'});
      spawnSync(NSSM, ['remove', svcName, 'confirm'],{encoding:'utf8'});
    } else {
      spawnSync('sc.exe', ['stop',   svcName], {encoding:'utf8'});
      spawnSync('sc.exe', ['delete', svcName], {encoding:'utf8'});
    }
    return { ok:true };
  } catch(e) { return { ok:false, error:e.message }; }
}

app.post('/api/sites', (req,res) => {
  const {domain,port,dir} = req.body;
  if(!domain||!port) return res.status(400).json({error:'domain and port required'});
  const reg   = readReg();
  const taken = [...SYSTEM_PORTS.map(s=>s.port), ...reg.sites.map(s=>s.port)];
  if(taken.includes(+port)) return res.status(409).json({error:'port taken'});
  const siteDir = dir || `${GITHUB_ROOT}\\${domain}`;
  reg.sites.push({ domain, port:+port, dir:siteDir, added:new Date().toISOString() });
  writeReg(reg);
  const svcResult = installSiteService(`lm-site-${port}`, siteDir, port);
  res.json({ok:true, service:svcResult});
});

app.delete('/api/sites/:port', (req,res) => {
  const port = +req.params.port;
  const reg  = readReg();
  const site = reg.sites.find(s => s.port === port);
  reg.sites  = reg.sites.filter(s => s.port !== port);
  writeReg(reg);
  if (site) removeSiteService(`lm-site-${port}`);
  res.json({ok:true});
});

// -- API: port status (via netstat) --------------------------------------------
app.get('/api/status', (_,res) => {
  const ports = [...SYSTEM_PORTS, ...readReg().sites].map(s=>s.port);
  const out   = {};
  ports.forEach(p => {
    try {
      const r = execSync(`netstat -ano | findstr ":${p} "`,{stdio:['pipe','pipe','pipe']}).toString();
      out[p]  = r.includes('LISTENING') ? 'running' : 'stopped';
    } catch { out[p]='stopped'; }
  });
  res.json(out);
});

// -- API: services (NSSM) ------------------------------------------------------
app.get('/api/services', (_,res) => {
  try {
    const reg = readReg();

    // Helper: check if a port is responding
    function portStatus(port) {
      try {
        const { spawnSync } = require('child_process');
        const r = spawnSync('cmd.exe',['/c',`netstat -ano | findstr :${port}`],{encoding:'utf8',timeout:2000});
        return (r.stdout||'').includes(':'+port) ? 'running' : 'stopped';
      } catch { return 'unknown'; }
    }

    // Helper: check scheduled task status
    // Task Scheduler returns 'Ready' even when running - check port instead
    function taskStatus(name) {
      try {
        const r = spawnSync('cmd.exe',['/c','schtasks','/query','/tn',name,'/fo','LIST'],{encoding:'utf8',timeout:3000,shell:false});
        if (r.status !== 0) return 'not_installed';
        if ((r.stdout||'').includes('Disabled')) return 'disabled';
        // Task exists - check if process is actually listening on port 3000
        const p = spawnSync('cmd.exe',['/c','netstat -ano | findstr :3000 | findstr LISTENING'],{encoding:'utf8',timeout:2000});
        return (p.stdout||'').trim().length > 0 ? 'running' : 'stopped';
      } catch { return 'unknown'; }
    }

    const services = [
      {
        id: 'LocalhostHub', name: 'Localhost Manager Dashboard',
        description: 'The main control panel at http://localhost:3000. Auto-starts on login via Windows Task Scheduler.',
        port: 3000, system: true,
        nssm_available: true,
        status: taskStatus('LocalhostHub')
      },
      ...(Array.isArray(reg.sites) ? reg.sites : []).map(s => ({
        id:          `lm-site-${s.port}`,
        name:        `Dev Server \u2014 ${s.domain}`,
        description: `Local development server for ${s.domain}, running at http://localhost:${s.port}. Serves files from ${s.dir||`${GITHUB_ROOT}\\${s.domain}`}.`,
        port:        s.port,
        dir:         s.dir || `${GITHUB_ROOT}\\${s.domain}`,
        domain:      s.domain,
        system:      false,
        status:      portStatus(s.port)
      }))
    ];

    res.json(services);
  } catch(e) {
    console.error('/api/services error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Helper: schtasks action for Task Scheduler services (dashboard)
function schtasksAction(action, taskName) {
  try {
    const cmd = action === 'start' ? 'run' : 'end';
    const r = spawnSync('schtasks', ['/'+cmd, '/tn', taskName], {encoding:'utf8'});
    return { ok: r.status === 0, output: (r.stdout||'')+(r.stderr||'') };
  } catch(e) { return { ok: false, error: e.message }; }
}

app.post('/api/services/:id/start', (req,res) => {
  const {id} = req.params;
  if (id === 'LocalhostHub') {
    const r = schtasksAction('start', 'LocalhostHub');
    return r.ok ? res.json({ok:true, message:'Dashboard started'}) : res.status(500).json({error: r.output||'start failed'});
  }
  const status = scServiceStatus(id);
  if (status === 'not_installed') {
    const reg  = readReg();
    const port = parseInt(id.replace('lm-site-',''));
    const site = reg.sites.find(s => s.port === port);
    if (site) {
      const installed = installSiteService(id, site.dir || `${GITHUB_ROOT}\\${site.domain}`, port);
      if (!installed.ok) return res.status(500).json({error: 'Auto-install failed: '+(installed.error||'')});
      return res.json({ok:true, message:`Service "${id}" installed and started`});
    }
  }
  const result = nssmAction('start', id);
  const out = (result.output||'').toLowerCase();
  if(result.ok || out.includes('already') || out.includes('running')) {
    res.json({ok:true, message:`Service "${id}" started`});
  } else {
    res.status(500).json({error: result.output || 'start failed'});
  }
});

app.post('/api/services/:id/stop', (req,res) => {
  const {id} = req.params;
  if (id === 'LocalhostHub') {
    const r = schtasksAction('stop', 'LocalhostHub');
    return r.ok ? res.json({ok:true, message:'Dashboard stopped'}) : res.status(500).json({error: r.output||'stop failed'});
  }
  const result = nssmAction('stop', id);
  const out = (result.output||'').toLowerCase();
  if(result.ok || out.includes('already') || out.includes('stopped')) {
    res.json({ok:true, message:`Service "${id}" stopped`});
  } else {
    res.status(500).json({error: result.output || 'stop failed'});
  }
});

app.post('/api/services/:id/restart', (req,res) => {
  const {id} = req.params;
  if (id === 'LocalhostHub') {
    schtasksAction('stop', 'LocalhostHub');
    setTimeout(() => {
      const r = schtasksAction('start', 'LocalhostHub');
      r.ok ? res.json({ok:true, message:'Dashboard restarted'}) : res.status(500).json({error: r.output||'restart failed'});
    }, 2000);
    return;
  }
  const result = nssmAction('restart', id);
  if(result.ok) res.json({ok:true, message:`Service "${id}" restarted`});
  else res.status(500).json({error: result.output || 'restart failed'});
});

// Register a site as an NSSM service (called when adding a new site)
app.post('/api/services/:id/install', (req,res) => {
  const {id} = req.params;
  const {exe, args, workdir, displayName} = req.body;
  if(!nssmExists()) return res.status(503).json({error:'NSSM not found'});
  try {
    // Remove any old registration first
    spawnSync(NSSM, ['remove', id, 'confirm'], {encoding:'utf8'});
    // Install new service
    spawnSync(NSSM, ['install', id, exe], {encoding:'utf8'});
    if(args)        spawnSync(NSSM, ['set', id, 'AppParameters',  args],        {encoding:'utf8'});
    if(workdir)     spawnSync(NSSM, ['set', id, 'AppDirectory',   workdir],      {encoding:'utf8'});
    if(displayName) spawnSync(NSSM, ['set', id, 'DisplayName',    displayName],  {encoding:'utf8'});
    spawnSync(NSSM, ['set', id, 'Start', 'SERVICE_AUTO_START'], {encoding:'utf8'});
    spawnSync(NSSM, ['set', id, 'AppStdout', path.join(INSTALL_ROOT, `${id}.log`)], {encoding:'utf8'});
    spawnSync(NSSM, ['set', id, 'AppStderr', path.join(INSTALL_ROOT, `${id}-err.log`)], {encoding:'utf8'});
    res.json({ok:true});
  } catch(e) { res.status(500).json({error:e.message}); }
});

// -- API: credentials ----------------------------------------------------------
app.get('/api/creds', (_,res) => {
  const c = readCreds();
  res.json({
    github_connected: !!c.github_token,
    github_user:      c.github_login || c.github_user || '',
    vercel_connected: !!c.vercel_token && !c.vercel_skip,
    vercel_user:      c.vercel_user || ''
  });
});

app.post('/api/creds/github', async (req,res) => {
  const {token,username} = req.body;
  if(!token) return res.status(400).json({error:'token required'});
  try {
    const r = await new Promise((resolve,reject) => {
      const opts={hostname:'api.github.com',path:'/user',headers:{Authorization:`token ${token}`,'User-Agent':'localhost-manager',Accept:'application/vnd.github.v3+json'}};
      https.get(opts,r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(d)}));}).on('error',reject);
    });
    if(r.status!==200) return res.status(401).json({error:'Invalid token or missing repo scope'});
    const p=r.body, creds=readCreds();
    creds.github_token=token; creds.github_user=username||p.email||p.login; creds.github_login=p.login;
    saveCreds(creds);
    execSync(`git config --global user.name "${p.login}"`,{stdio:'pipe'});
    res.json({ok:true,login:p.login,name:p.name});
  } catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/creds/vercel', async (req,res) => {
  const {token}=req.body;
  if(!token) return res.status(400).json({error:'token required'});
  try {
    const r=await new Promise((resolve,reject)=>{
      const opts={hostname:'api.vercel.com',path:'/v2/user',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'}};
      https.get(opts,r=>{let d='';r.on('data',c=>d+=c);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(d)}));}).on('error',reject);
    });
    if(r.status!==200) return res.status(401).json({error:'Invalid Vercel token'});
    const p=r.body.user, creds=readCreds();
    creds.vercel_token=token; creds.vercel_user=p.name||p.username; creds.vercel_skip=false;
    saveCreds(creds);
    res.json({ok:true,name:p.name,username:p.username});
  } catch(e){res.status(500).json({error:e.message});}
});

// -- API: git push -------------------------------------------------------------
app.post('/api/git/push', (req,res) => {
  const {port}=req.body;
  const reg=readReg(), site=reg.sites.find(s=>s.port===+port);
  if(!site) return res.status(404).json({error:'site not found'});
  const dir=site.dir||path.join(GITHUB_ROOT,site.domain);
  if(!fs.existsSync(dir)) return res.status(404).json({error:`directory not found: ${dir}`});
  try {
    const {github_token:token}=readCreds();
    const remote=execSync('git remote get-url origin',{cwd:dir,stdio:['pipe','pipe','pipe']}).toString().trim();
    const authed=remote.replace(/https:\/\/(.*@)?/,'https://'+token+'@');
    execSync(`git remote set-url origin "${authed}"`,{cwd:dir,stdio:'pipe'});
    const dirty=execSync('git status --short',{cwd:dir,stdio:['pipe','pipe','pipe']}).toString().trim();
    if(dirty){
      execSync('git add -A',{cwd:dir,stdio:'pipe'});
      execSync(`git commit -m "auto-save ${new Date().toISOString()}"`,{cwd:dir,stdio:'pipe'});
    }
    execSync('git push',{cwd:dir,stdio:'pipe'});
    res.json({ok:true,committed:!!dirty});
  } catch(e){res.status(500).json({error:e.message});}
});

// -- API: Vercel deploy --------------------------------------------------------
app.post('/api/deploy/vercel', (req,res) => {
  const {port}=req.body;
  const reg=readReg(), site=reg.sites.find(s=>s.port===+port);
  if(!site) return res.status(404).json({error:'site not found'});
  const dir=site.dir||path.join(GITHUB_ROOT,site.domain);
  if(!fs.existsSync(dir)) return res.status(404).json({error:`directory not found: ${dir}`});
  const creds=readCreds();
  if(!creds.vercel_token) return res.status(401).json({error:'No Vercel token -- add it in Settings first'});
  try {
    try { execSync('git add -A && git commit -m "pre-deploy" && git push',{cwd:dir,stdio:'pipe',shell:true}); } catch{}
    const proc=spawn('vercel',['--prod','--yes','--token',creds.vercel_token],{cwd:dir,env:{...process.env,VERCEL_TOKEN:creds.vercel_token},detached:true,stdio:['ignore','pipe','pipe']});
    let out='';
    proc.stdout.on('data',d=>out+=d); proc.stderr.on('data',d=>out+=d);
    proc.on('close',code=>{
      const urlMatch=out.match(/https:\/\/[^\s]+\.vercel\.app/);
      const url=urlMatch?urlMatch[0]:null;
      if(code===0){
        reg.sites=reg.sites.map(s=>s.port===+port?{...s,deploy_url:url,deployed_at:new Date().toISOString()}:s);
        writeReg(reg); res.json({ok:true,url});
      } else { res.status(500).json({error:'Vercel deploy failed',output:out.slice(-500)}); }
    });
    proc.unref();
  } catch(e){res.status(500).json({error:e.message});}
});

// -- API: dashboard commands ---------------------------------------------------
app.post('/api/reregister-task', (req,res) => {
  const {password}=req.body;
  if(!password) return res.status(400).json({error:'password required'});
  const creds=readCreds();
  const winUser=creds.windows_user||(process.env.USERDOMAIN+''+process.env.USERNAME);
  const nodePath=process.execPath;
  const serverJs=path.join(__dirname,'server.js');
  try { execSync('schtasks /delete /tn LocalhostHub /f',{stdio:'pipe'}); } catch(e){}
  try {
    const xml=`<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${winUser}</UserId></LogonTrigger></Triggers><Principals><Principal id="Author"><UserId>${winUser}</UserId><LogonType>Password</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings><Actions><Exec><Command>${nodePath}</Command><Arguments>"${serverJs}"</Arguments><WorkingDirectory>${__dirname}</WorkingDirectory></Exec></Actions></Task>`;
    const xmlFile=path.join(os.tmpdir(),'localhosthub-task.xml');
    fs.writeFileSync(xmlFile,xml,{encoding:'utf16le'});
    execSync(`schtasks /create /tn LocalhostHub /xml "${xmlFile}" /ru "${winUser}" /rp "${password}" /f`,{stdio:'pipe'});
    fs.unlinkSync(xmlFile);
    const c=readCreds(); c.windows_user=winUser; saveCreds(c);
    res.json({ok:true});
  } catch(e){ res.status(500).json({error:e.message.includes('Access')||e.message.includes('password')?'Incorrect password -- please try again':e.message}); }
});
app.post('/api/cmd/:cmd', (req,res) => {
  const {cmd}=req.params;
  try {
    if(cmd==='start')      spawn('cmd.exe',['/c','lm','start'],{detached:true,stdio:'ignore',shell:true}).unref();
    else if(cmd==='stop')  spawn('cmd.exe',['/c','lm','stop'], {detached:true,stdio:'ignore',shell:true}).unref();
    else if(cmd==='open')  spawn('cmd.exe',['/c','start','http://localhost:3000'],{detached:true,stdio:'ignore',shell:true}).unref();
    else return res.status(400).json({error:'unknown command'});
    res.json({ok:true});
  } catch(e){res.status(500).json({error:e.message});}
});


// -- API: SYSTEM account credential check --------------------------------------
// GET /api/check-credentials
// Verifies the NSSM SYSTEM account can read AND write credentials.json.
// Hit this from the dashboard Diagnostics section after install.
app.get('/api/check-credentials', (_,res) => {
  const results = { path: CREDS_FILE, read: null, write: null, error: null };

  // 1. Read test
  let creds;
  try {
    const raw = fs.readFileSync(CREDS_FILE, 'utf8');
    creds = JSON.parse(raw);
    results.read = 'ok';
  } catch(e) {
    results.read  = 'FAIL';
    results.error = `Read error: ${e.message}`;
    return res.json({ success: false, ...results });
  }

  // 2. Write test -- stamps a _lastSystemCheck timestamp (harmless)
  try {
    creds._lastSystemCheck = new Date().toISOString();
    fs.writeFileSync(CREDS_FILE, JSON.stringify(creds, null, 2), 'utf8');
    results.write = 'ok';
  } catch(e) {
    results.write = 'FAIL';
    results.error = `Write error: ${e.message}`;
    return res.json({ success: false, ...results });
  }

  res.json({ success: true, ...results });
});

app.listen(PORT, ()=>console.log(`\n  localhost manager  ->  http://localhost:${PORT}\n`));