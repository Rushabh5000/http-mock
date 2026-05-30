#!/usr/bin/env node
'use strict';

const fs   = require('fs');
const path = require('path');
const http = require('http');

const VERSION = '1.0.0';

// ─── ANSI ─────────────────────────────────────────────────────────────────────
const isTTY  = process.stdout.isTTY;
const c      = (code, t) => isTTY ? `\x1b[${code}m${t}\x1b[0m` : t;
const bold   = t => c('1',  t);
const dim    = t => c('2',  t);
const red    = t => c('31', t);
const green  = t => c('32', t);
const yellow = t => c('33', t);
const cyan   = t => c('36', t);

function statusColor(code) {
  if (code < 300) return green(String(code));
  if (code < 400) return yellow(String(code));
  return red(String(code));
}

// ─── Route matching ───────────────────────────────────────────────────────────
function compilePath(pattern) {
  const keys = [];
  const regexStr = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, (m) => m === '*' ? '.*' : '\\' + m)
    .replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_, name) => {
      keys.push(name);
      return '([^/]+)';
    });
  return { regex: new RegExp(`^${regexStr}$`), keys };
}

function matchRoute(routes, method, pathname) {
  for (const route of routes) {
    const routeMethod = (route.method || 'GET').toUpperCase();
    if (routeMethod !== '*' && routeMethod !== method.toUpperCase()) continue;
    const { regex, keys } = compilePath(route.path);
    const m = regex.exec(pathname);
    if (!m) continue;
    const params = {};
    keys.forEach((k, i) => { params[k] = m[i + 1]; });
    return { route, params };
  }
  return null;
}

// ─── Template substitution ────────────────────────────────────────────────────
function interpolate(val, ctx) {
  if (typeof val === 'string') {
    return val.replace(/\{\{([^}]+)\}\}/g, (_, expr) => {
      const parts = expr.trim().split('.');
      let v = ctx;
      for (const p of parts) v = v?.[p];
      return v !== undefined ? String(v) : '';
    });
  }
  if (Array.isArray(val)) return val.map(v => interpolate(v, ctx));
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = interpolate(v, ctx);
    return out;
  }
  return val;
}

// ─── Init command ─────────────────────────────────────────────────────────────
const STARTER = {
  port: 3000,
  delay: 0,
  routes: [
    { method: 'GET',  path: '/health', status: 200, body: { status: 'ok', time: '{{now}}' } },
    { method: 'GET',  path: '/users',  status: 200, body: [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }] },
    { method: 'GET',  path: '/users/:id', status: 200, body: { id: '{{params.id}}', name: 'User {{params.id}}' } },
    { method: 'POST', path: '/users',  status: 201, body: { id: '123', created: true }, delay: 200 },
    { method: 'DELETE', path: '/users/:id', status: 204, body: null },
    { method: 'GET',  path: '/error',  status: 500, body: { error: 'Internal Server Error' } },
    {
      method: 'GET', path: '/slow', status: 200,
      body: { message: 'This was slow' }, delay: 1500,
      headers: { 'x-custom-header': 'from-mock' }
    }
  ]
};

// ─── Request body reader ──────────────────────────────────────────────────────
function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(JSON.parse(raw)); } catch { resolve(raw || null); }
    });
    req.on('error', () => resolve(null));
  });
}

// ─── Server ───────────────────────────────────────────────────────────────────
function loadConfig(configPath) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    console.error(red(`\nFailed to load config: ${e.message}\n`));
    process.exit(1);
  }
}

function startServer(configPath, port, watchMode, corsMode) {
  let config = loadConfig(configPath);
  const serverPort = port || config.port || 3000;
  const globalDelay = config.delay || 0;

  const server = http.createServer(async (req, res) => {
    const parsed   = new URL(req.url, `http://localhost`);
    const pathname = parsed.pathname;
    const query    = Object.fromEntries(parsed.searchParams);
    const method   = req.method;
    const body     = await readBody(req);
    const start    = Date.now();

    // CORS preflight
    if (corsMode) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    }

    const match = matchRoute(config.routes, method, pathname);

    if (!match) {
      const ms = Date.now() - start;
      console.log(`  ${dim(new Date().toLocaleTimeString())}  ${red(method.padEnd(6))}  ${pathname}  ${red('404')}  ${dim(ms + 'ms')}`);
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found', path: pathname }));
      return;
    }

    const { route, params } = match;
    const delay = route.delay !== undefined ? route.delay : globalDelay;

    if (delay > 0) await new Promise(r => setTimeout(r, delay));

    // Build context for template substitution
    const ctx = { params, query, body, now: new Date().toISOString() };
    const responseBody = route.body !== undefined ? interpolate(route.body, ctx) : null;
    const status = route.status || 200;
    const headers = { 'Content-Type': 'application/json', ...(route.headers || {}) };

    res.writeHead(status, headers);
    if (responseBody !== null) {
      res.end(JSON.stringify(responseBody));
    } else {
      res.end();
    }

    const ms = Date.now() - start;
    const delayNote = delay > 0 ? dim(` +${delay}ms delay`) : '';
    console.log(`  ${dim(new Date().toLocaleTimeString())}  ${cyan(method.padEnd(6))}  ${pathname}  ${statusColor(status)}  ${dim(ms + 'ms')}${delayNote}`);
  });

  server.listen(serverPort, () => {
    console.log(`\n${bold('http-mock')}  ${cyan(path.basename(configPath))}`);
    console.log(dim(`  Server running at http://localhost:${serverPort}`));
    console.log(dim(`  ${config.routes.length} route(s) loaded${corsMode ? ' · CORS enabled' : ''}\n`));

    for (const r of config.routes) {
      const method = (r.method || 'GET').padEnd(6);
      const delayNote = r.delay ? dim(` +${r.delay}ms`) : '';
      console.log(`  ${dim(method)}  ${r.path}  ${dim('→')}  ${statusColor(r.status || 200)}${delayNote}`);
    }
    console.log();
  });

  // Watch config file for changes
  if (watchMode) {
    fs.watch(configPath, () => {
      try {
        const newConfig = loadConfig(configPath);
        config = newConfig;
        console.log(yellow(`\n  Config reloaded — ${config.routes.length} route(s)\n`));
      } catch { /* ignore parse errors during file save */ }
    });
  }

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.error(red(`\nPort ${serverPort} is already in use. Try --port ${serverPort + 1}\n`));
    } else {
      console.error(red(`\nServer error: ${err.message}\n`));
    }
    process.exit(1);
  });
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);

const VALUE_FLAGS = new Set(['--port']);

function getFlag(f) {
  const i = args.indexOf(f);
  return i !== -1 ? args[i + 1] : null;
}
function hasFlag(f) { return args.includes(f); }

const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('-')) {
    if (VALUE_FLAGS.has(args[i])) i++;
  } else positional.push(args[i]);
}

if (hasFlag('--version') || hasFlag('-v')) {
  console.log(`http-mock v${VERSION}`); process.exit(0);
}

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`
${bold('http-mock')} — Local HTTP mock server from a JSON file, zero dependencies

${bold('USAGE')}
  http-mock [mocks.json] [options]
  http-mock init             Create a starter mocks.json

${bold('OPTIONS')}
  --port <n>     Override port from config (default: 3000)
  --watch        Reload config on file change
  --cors         Enable CORS headers
  --version      Show version

${bold('EXAMPLES')}
  http-mock init             # Create starter mocks.json
  http-mock                  # Start server with ./mocks.json
  http-mock api.json         # Use a specific config file
  http-mock --port 4000      # Override port
  http-mock --watch --cors   # Auto-reload, enable CORS
`);
  process.exit(0);
}

// Init command
if (positional[0] === 'init') {
  const outPath = path.join(process.cwd(), 'mocks.json');
  if (fs.existsSync(outPath)) {
    console.error(yellow(`\nmocks.json already exists. Delete it first or use a different path.\n`));
    process.exit(1);
  }
  fs.writeFileSync(outPath, JSON.stringify(STARTER, null, 2) + '\n');
  console.log(green(`\nCreated mocks.json with ${STARTER.routes.length} example routes.`));
  console.log(dim(`  Run: http-mock\n`));
  process.exit(0);
}

// Find config file
const configPath = path.resolve(positional[0] || 'mocks.json');
if (!fs.existsSync(configPath)) {
  console.error(red(`\nConfig file not found: ${configPath}`));
  console.log(dim(`  Run: http-mock init  to create a starter mocks.json\n`));
  process.exit(1);
}

const overridePort = getFlag('--port') ? parseInt(getFlag('--port'), 10) : null;
const watchMode    = hasFlag('--watch');
const corsMode     = hasFlag('--cors');

startServer(configPath, overridePort, watchMode, corsMode);
