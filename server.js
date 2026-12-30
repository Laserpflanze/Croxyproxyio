'use strict';

/*
 * MiniProxy — a CroxyProxy-style web proxy.
 *
 * - Proxies every HTTP request through /p/<encoded-target-url>
 * - Rewrites HTML (links, src, srcset, forms, meta refresh, inline styles)
 * - Rewrites CSS (url(), @import)
 * - Injects a client-side hook that patches fetch / XHR / WebSocket /
 *   EventSource / window.open / history.pushState so that JS-made requests
 *   are proxied too, plus a Croxy-style address bar.
 * - Tunnels WebSocket connections (server handles the HTTP upgrade).
 * - Scopes cookies per target site (pv.<hash>.<name>) so logins work.
 * - Strips CSP / X-Frame-Options / COOP / COEP from responses.
 */

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cheerio = require('cheerio');

const app = express();
app.disable('x-powered-by');

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.PASSWORD || '';
const PREFIX = '/p/';
const MAX_REWRITE_BYTES = 30 * 1024 * 1024;
const PUBLIC_DIR = path.join(__dirname, 'public');

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 256 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 256 });

// Headers we never forward to the target.
const REQ_DROP = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
  'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'accept-encoding', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto',
  'x-forwarded-for', 'x-forwarded-port', 'x-forwarded-protocol',
]);

// Headers we never pass through untouched (some are rewritten separately).
const RES_DROP = new Set([
  'connection', 'keep-alive', 'transfer-encoding',
  'content-security-policy', 'content-security-policy-report-only',
  'x-frame-options', 'cross-origin-embedder-policy',
  'cross-origin-embedder-policy-report-only', 'cross-origin-opener-policy',
  'cross-origin-opener-policy-report-only', 'cross-origin-resource-policy',
  'strict-transport-security', 'permissions-policy', 'feature-policy',
  'report-to', 'reporting-endpoints', 'expect-ct', 'alt-svc', 'alt-used',
  'link', 'origin-agent-cluster', 'set-cookie', 'location', 'refresh',
]);

const INDEX_HTML = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
const HOOK_JS = fs.readFileSync(path.join(PUBLIC_DIR, 'hook.js'), 'utf8');

/* ------------------------------ URL helpers ------------------------------ */

function hashHost(host) {
  return crypto.createHash('sha1').update(host.toLowerCase()).digest('hex').slice(0, 10);
}

// Encode a target URL into a proxied path.
// Path part is fully encoded; query string and fragment stay raw so the
// browser's relative-URL resolution keeps working.
function encUrl(u) {
  let a;
  try {
    a = u instanceof URL ? new URL(u.href) : new URL(String(u));
  } catch (e) {
    return String(u);
  }
  const search = a.search || '';
  const hash = a.hash || '';
  a.hash = '';
  a.search = '';
  return PREFIX + encodeURIComponent(a.href) + search + hash;
}

// Decode /p/<encoded> back into a URL object.
function parseTarget(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl, 'http://internal.invalid');
  } catch (e) {
    return null;
  }
  if (!u.pathname.startsWith(PREFIX)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(u.pathname.slice(PREFIX.length));
  } catch (e) {
    decoded = u.pathname.slice(PREFIX.length);
  }
  // Keep the encoded query when present, otherwise use our raw query.
  let target = decoded + u.search;
  if (!/^(https?|wss?):\/\//i.test(target)) target = decoded;
  try {
    const t = new URL(target);
    if (!/^https?:$/.test(t.protocol) && !/^wss?:$/.test(t.protocol)) return null;
    t.hash = '';
    return t;
  } catch (e) {
    return null;
  }
}

function isSkippableUrl(t) {
  return (
    !t ||
    t.startsWith('#') ||
    /^(data|blob|javascript|mailto|tel|about|sms|ftp|file|ws|wss|chrome|magnet|market|intent):/i.test(t)
  );
}

// Resolve an attribute value against a base target URL and return a proxied path.
function proxyAttr(raw, base) {
  const t = String(raw).trim();
  if (isSkippableUrl(t)) return raw;
  let u;
  try {
    u = new URL(t, base);
  } catch (e) {
    return raw;
  }
  if (!/^https?:$/.test(u.protocol)) return raw;
  return encUrl(u);
}

function rewriteSrcset(value, base) {
  return String(value)
    .split(',')
    .map((part) => {
      const t = part.trim();
      if (!t) return '';
      const m = t.match(/^(\S+)(\s+.+)?$/);
      if (!m) return t;
      return proxyAttr(m[1], base) + (m[2] || '');
    })
    .filter(Boolean)
    .join(', ');
}

/* ------------------------------ rewriting ------------------------------ */

function rewriteCss(css, base) {
  return String(css)
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => {
      const p = proxyAttr(u, base);
      if (p === u) return m;
      return 'url(' + (q || '"') + p + (q || '"') + ')';
    })
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => {
      const p = proxyAttr(u, base);
      if (p === u) return m;
      return '@import ' + q + p + q;
    });
}

const HTML_URL_ATTRS = [
  'href', 'src', 'srcset', 'action', 'formaction', 'poster', 'data',
  'cite', 'background', 'longdesc', 'xlink:href',
];

function rewriteHtml(html, target) {
  const $ = cheerio.load(html);
  const base = target.href;

  // meta tags: drop CSP / referrer policy, rewrite meta refresh.
  $('meta').each((_, el) => {
    const he = String($(el).attr('http-equiv') || '').toLowerCase();
    const name = String($(el).attr('name') || '').toLowerCase();
    if (he === 'content-security-policy' || he === 'content-security-policy-report-only' || he === 'x-frame-options') {
      $(el).remove();
    } else if (name === 'referrer') {
      $(el).remove();
    } else if (he === 'refresh') {
      const c = String($(el).attr('content') || '');
      const m = c.match(/^\s*(\d+)\s*;\s*url\s*=\s*(.+?)\s*$/i);
      if (m && m[2]) {
        const p = proxyAttr(m[2].replace(/^['"]|['"]$/g, ''), base);
        if (p !== m[2]) $(el).attr('content', m[1] + '; url=' + p);
      }
    }
  });

  // <base>: rewrite so relative URLs resolve inside the proxy.
  $('base').each((_, el) => {
    const h = $(el).attr('href');
    if (h) $(el).attr('href', proxyAttr(h, base));
    else $(el).removeAttr('target');
  });

  // SRI / CSP nonces would break rewritten resources.
  $('[integrity]').each((_, el) => $(el).removeAttr('integrity'));
  $('[nonce]').each((_, el) => $(el).removeAttr('nonce'));

  // Rewrite URL-bearing attributes.
  $('*').each((_, el) => {
    if (!el.attribs) return;
    for (const a of HTML_URL_ATTRS) {
      const v = el.attribs[a];
      if (v == null) continue;
      el.attribs[a] = a === 'srcset' ? rewriteSrcset(v, base) : proxyAttr(v, base);
    }
  });

  // Inline styles + <style> blocks.
  $('[style]').each((_, el) => {
    const s = el.attribs.style;
    if (s && s.includes('url(')) el.attribs.style = rewriteCss(s, base);
  });
  $('style').each((_, el) => {
    const css = $(el).html();
    if (css && css.includes('url(')) $(el).html(rewriteCss(css, base));
  });

  // Inject config + client hook (end of <head> so page body scripts see it).
  const cfg =
    '<script>window.__PV_HASH=' + JSON.stringify(hashHost(target.hostname)) +
    ';window.__PV_TARGET=' + JSON.stringify(target.href) + ';</script>' +
    '<script src="/__hook.js"></script>';
  if ($('head').length) $('head').append(cfg);
  else if ($('html').length) $('html').append(cfg);
  else $.root().append(cfg);

  return $.html();
}

/* ------------------------------ cookies ------------------------------ */

function rewriteCookieHeader(header, hostHash) {
  const pre = 'pv.' + hostHash + '.';
  const out = [];
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    if (name.startsWith(pre)) out.push(name.slice(pre.length) + '=' + part.slice(i + 1).trim());
  }
  return out.length ? out.join('; ') : undefined;
}

function rewriteSetCookie(c, hostHash, isTls) {
  const i = c.indexOf('=');
  if (i < 0) return c;
  const name = c.slice(0, i).trim();
  const rest = c.slice(i + 1).split(';');
  const value = rest.shift();
  const out = ['pv.' + hostHash + '.' + name + '=' + value, 'Path=/'];
  for (let a of rest) {
    a = a.trim();
    if (!a) continue;
    const key = a.split('=')[0].trim().toLowerCase();
    if (key === 'domain' || key === 'path' || key === 'samesite') continue;
    if (key === 'secure' && !isTls) continue;
    out.push(a);
  }
  return out.join('; ');
}

/* ------------------------------ auth (optional) ------------------------------ */

const AUTH_COOKIE = 'pv-auth';

function authToken() {
  return crypto.createHash('sha256').update('pv:' + PASSWORD).digest('hex').slice(0, 32);
}

function isAuthed(req) {
  if (!PASSWORD) return true;
  const c = req.headers.cookie || '';
  for (const part of c.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === AUTH_COOKIE) {
      return part.slice(i + 1).trim() === authToken();
    }
  }
  return false;
}

/* ------------------------------ page templates ------------------------------ */

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0c111b;color:#e8ecf3;font-family:system-ui,-apple-system,sans-serif}
  .card{max-width:460px;width:calc(100% - 32px);background:#121826;border:1px solid #232c3d;border-radius:16px;padding:32px;box-shadow:0 12px 40px rgba(0,0,0,.5);text-align:center}
  .logo{font-size:26px;font-weight:800;color:#7c9cff;margin-bottom:8px}
  p{color:#9aa7bd;line-height:1.6;font-size:14px}
  a{color:#7c9cff}
  </style></head><body><div class="card"><div class="logo">⚡ MiniProxy</div>${body}
  <p style="margin-top:20px"><a href="/">← Back to home</a></p></div></body></html>`;
}

function sendError(res, status, msg, target) {
  if (res.headersSent) {
    try { res.end(); } catch (e) { /* noop */ }
    return;
  }
  const t = target ? `<p><b>Target:</b> ${String(target.href).replace(/</g, '&lt;')}</p>` : '';
  res.status(status).type('html').send(
    page('Error — MiniProxy', `<p style="font-size:16px;color:#e8ecf3"><b>${status}</b> — ${String(msg).replace(/</g, '&lt;')}</p>${t}`)
  );
}

function sendNotFound(res) {
  res.status(404).type('html').send(
    page('Session lost — MiniProxy',
      `<p>This page is not inside the proxy (no proxied referrer found).</p>
       <p>Open a site from the <a href="/">home page</a> first, then browse normally.</p>`)
  );
}

function sendLoginPage(res, msg) {
  res.status(401).type('html').send(
    page('Login — MiniProxy',
      `<p>${msg || 'This proxy is protected. Enter the password to continue.'}</p>
       <form method="POST" action="/__auth" style="margin-top:14px">
         <input name="password" type="password" placeholder="Password" autofocus required
           style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #2a3242;background:#1a212e;color:#e8ecf3;font-size:14px">
         <button style="margin-top:10px;width:100%;padding:10px;border-radius:8px;border:0;background:#7c9cff;color:#0c111b;font-weight:700;font-size:14px;cursor:pointer">Enter</button>
       </form>`)
  );
}

/* ------------------------------ request proxying ------------------------------ */

function buildUpstreamHeaders(req, target, hostHash, isTls, isWs) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (REQ_DROP.has(lk)) continue;
    headers[lk] = v;
  }
  headers.host = target.host;
  if (!isWs) headers['accept-encoding'] = 'gzip, deflate, br';

  if (headers.cookie) {
    const rewritten = rewriteCookieHeader(headers.cookie, hostHash);
    if (rewritten) headers.cookie = rewritten;
    else delete headers.cookie;
  }
  if (headers.referer) {
    const ref = refererToTarget(headers.referer);
    if (ref) headers.referer = ref;
  }
  if (headers.origin) {
    try { headers.origin = new URL(target.href).origin; } catch (e) { /* keep */ }
  }
  headers['x-forwarded-for'] = req.socket.remoteAddress || '';
  headers['x-forwarded-proto'] = isTls ? 'https' : 'http';
  return headers;
}

// Resolve a proxied referer URL back into the real target URL.
function refererToTarget(ref) {
  try {
    const ru = new URL(ref, 'http://internal.invalid');
    if (!ru.pathname.startsWith(PREFIX)) return null;
    let d;
    try {
      d = decodeURIComponent(ru.pathname.slice(PREFIX.length));
    } catch (e) {
      d = ru.pathname.slice(PREFIX.length);
    }
    const t = new URL(d);
    t.search = ru.search; // the referer's query belongs to the target page
    t.hash = '';
    return t.href;
  } catch (e) {
    return null;
  }
}

function proxyRequest(req, res, target) {
  const isTls = target.protocol === 'https:';
  const mod = isTls ? https : http;
  const hostHash = hashHost(target.hostname);
  const headers = buildUpstreamHeaders(req, target, hostHash, isTls, false);

  const upReq = mod.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isTls ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method,
      headers,
      agent: isTls ? httpsAgent : httpAgent,
      rejectUnauthorized: false, // proxy: tolerate imperfect certs
      timeout: 60000,
    },
    (upRes) => handleUpstream(req, res, upRes, target, hostHash)
  );

  upReq.on('timeout', () => upReq.destroy(new Error('upstream timeout')));
  upReq.on('error', (err) => sendError(res, 502, 'Upstream error: ' + err.message, target));
  res.on('close', () => { if (!upReq.res || !upReq.res.complete) upReq.destroy(); });

  req.pipe(upReq);
}

function handleUpstream(req, res, upRes, target, hostHash) {
  const status = upRes.statusCode;
  const isTls = target.protocol === 'https:';
  const hdrs = {};
  for (const [k, v] of Object.entries(upRes.headers)) {
    if (RES_DROP.has(k.toLowerCase())) continue;
    hdrs[k.toLowerCase()] = v;
  }

  // Cookies: namespace per target site.
  const setCookies = (upRes.headers['set-cookie'] || [])
    .map((c) => rewriteSetCookie(c, hostHash, isTls))
    .filter(Boolean);
  if (setCookies.length) hdrs['set-cookie'] = setCookies;

  // Redirects.
  if (upRes.headers.location && status >= 300 && status < 400) {
    try {
      hdrs.location = encUrl(new URL(upRes.headers.location, target));
    } catch (e) { /* keep original */ }
  }

  // Non-standard Refresh header.
  if (upRes.headers.refresh) {
    const m = String(upRes.headers.refresh).match(/^\s*(\d+)\s*;\s*url\s*=\s*(.+?)\s*$/i);
    if (m && m[2]) {
      const p = proxyAttr(m[2].replace(/^['"]|['"]$/g, ''), target.href);
      if (p !== m[2]) hdrs.refresh = m[1] + '; url=' + p;
    }
  }

  // CORS responses must match OUR origin (the browser's request origin).
  if (upRes.headers['access-control-allow-origin']) {
    hdrs['access-control-allow-origin'] = req.headers.origin || '*';
    if (upRes.headers['access-control-allow-credentials'] !== undefined) {
      hdrs['access-control-allow-credentials'] = 'true';
    }
  }

  const ctype = String(upRes.headers['content-type'] || '').toLowerCase();
  const isDoc = /text\/html|application\/xhtml/.test(ctype);
  const isCss = /text\/css/.test(ctype);
  const noBody = req.method === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200);

  for (const [k, v] of Object.entries(hdrs)) {
    try { res.setHeader(k, v); } catch (e) { /* invalid header value */ }
  }
  if (noBody) return res.status(status).end();

  // Stream non-rewritten responses straight through.
  if (!isDoc && !isCss) {
    res.status(status);
    upRes.pipe(res);
    return;
  }

  // HTML/CSS: decompress, buffer, rewrite, send as utf-8.
  const cenc = String(upRes.headers['content-encoding'] || '').toLowerCase().trim();
  let stream = upRes;
  if (cenc && cenc !== 'identity') {
    if (cenc === 'gzip' || cenc === 'x-gzip') stream = upRes.pipe(zlib.createGunzip());
    else if (cenc === 'deflate') stream = zlib.createInflate();
    else if (cenc === 'br') stream = upRes.pipe(zlib.createBrotliDecompress());
    else {
      res.status(status);
      upRes.pipe(res);
      return;
    }
  }

  const chunks = [];
  let size = 0;
  let overflow = false;
  stream.on('data', (c) => {
    size += c.length;
    if (size <= MAX_REWRITE_BYTES) chunks.push(c);
    else overflow = true;
  });
  stream.on('end', () => {
    if (overflow) return sendError(res, 502, 'Page too large to rewrite', target);
    let charset = 'utf-8';
    const m = /charset=([\w-]+)/i.exec(upRes.headers['content-type'] || '');
    if (m) charset = m[1].toLowerCase();
    let decoder;
    try { decoder = new TextDecoder(charset); } catch (e) { decoder = new TextDecoder('utf-8'); }
    const body = decoder.decode(Buffer.concat(chunks));
    try {
      const out = isDoc ? rewriteHtml(body, target) : rewriteCss(body, target);
      const buf = Buffer.from(out, 'utf8');
      res.status(status);
      res.removeHeader('content-encoding');
      res.removeHeader('content-length');
      let ct = String(upRes.headers['content-type'] || (isDoc ? 'text/html' : 'text/css'));
      ct = /charset=/i.test(ct) ? ct.replace(/charset=[^;]+/i, 'charset=utf-8') : ct + '; charset=utf-8';
      res.setHeader('content-type', ct);
      res.setHeader('content-length', buf.length);
      res.end(buf);
    } catch (e) {
      sendError(res, 500, 'Rewrite failed: ' + e.message, target);
    }
  });
  stream.on('error', () => {
    if (!res.headersSent) {
      res.status(status);
      res.end(Buffer.concat(chunks));
    } else {
      try { res.end(); } catch (e) { /* noop */ }
    }
  });
}

/* ------------------------------ WebSocket proxy ------------------------------ */

function proxyUpgrade(req, clientSocket, head) {
  const target = parseTarget(req.url);
  if (!target) {
    try { clientSocket.write('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n'); } catch (e) { /* noop */ }
    return clientSocket.destroy();
  }
  if (PASSWORD && !isAuthed(req)) {
    try { clientSocket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n'); } catch (e) { /* noop */ }
    return clientSocket.destroy();
  }
  // Normalize ws/wss to http/https for the upstream request.
  if (target.protocol === 'ws:') target.protocol = 'http:';
  if (target.protocol === 'wss:') target.protocol = 'https:';

  const isTls = target.protocol === 'https:';
  const mod = isTls ? https : http;
  const hostHash = hashHost(target.hostname);
  const headers = buildUpstreamHeaders(req, target, hostHash, isTls, true);
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';

  const upReq = mod.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (isTls ? 443 : 80),
    path: target.pathname + target.search,
    method: 'GET',
    headers,
    agent: false,
    rejectUnauthorized: false,
    timeout: 30000,
  });

  upReq.on('upgrade', (upRes, upSocket, upHead) => {
    let out = 'HTTP/1.1 101 Switching Protocols\r\n';
    for (const [k, v] of Object.entries(upRes.headers)) {
      if (k.toLowerCase() === 'transfer-encoding') continue;
      out += k + ': ' + (Array.isArray(v) ? v.join(', ') : v) + '\r\n';
    }
    out += '\r\n';
    clientSocket.write(out);
    if (upHead && upHead.length) clientSocket.write(upHead);
    if (head && head.length) upSocket.write(head);
    upSocket.pipe(clientSocket);
    clientSocket.pipe(upSocket);
    const bye = () => { try { upSocket.destroy(); } catch (e) {} try { clientSocket.destroy(); } catch (e) {} };
    upSocket.on('error', bye);
    clientSocket.on('error', bye);
    upSocket.on('close', () => clientSocket.destroy());
    clientSocket.on('close', () => upSocket.destroy());
  });

  upReq.on('response', (upRes) => {
    try {
      clientSocket.write('HTTP/1.1 ' + upRes.statusCode + ' ' + (upRes.statusMessage || '') + '\r\nconnection: close\r\n\r\n');
    } catch (e) { /* noop */ }
    upRes.resume();
    clientSocket.destroy();
  });
  upReq.on('timeout', () => upReq.destroy(new Error('timeout')));
  upReq.on('error', () => {
    try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n'); } catch (e) { /* noop */ }
    clientSocket.destroy();
  });

  upReq.end();
}

/* ------------------------------ routing ------------------------------ */

function readBody(req, cb) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => cb(Buffer.concat(chunks)));
}

app.use((req, res) => {
  let u;
  try {
    u = new URL(req.url, 'http://internal.invalid');
  } catch (e) {
    return sendError(res, 400, 'Bad request');
  }
  const p = u.pathname;

  if (p === '/favicon.ico') return res.status(204).end();
  if (p === '/__hook.js') {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    return res.send(HOOK_JS);
  }
  if (p === '/__auth') {
    return readBody(req, (buf) => {
      const body = buf.toString('utf8');
      const m = body.match(/password=([^&]*)/);
      const pw = m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '';
      if (pw === PASSWORD) {
        res.setHeader('Set-Cookie', AUTH_COOKIE + '=' + authToken() + '; Path=/; HttpOnly; Max-Age=604800');
        return res.redirect('/');
      }
      return sendLoginPage(res, 'Wrong password. Try again.');
    });
  }

  // Password gate (when PASSWORD is set).
  if (PASSWORD && !isAuthed(req)) return sendLoginPage(res);

  if (p === '/') {
    res.set('Content-Type', 'text/html; charset=utf-8');
    return res.send(INDEX_HTML);
  }

  // Regular proxied request: /p/<encoded target>
  if (p.startsWith(PREFIX)) {
    const target = parseTarget(req.url);
    if (!target) return sendError(res, 400, 'Could not parse target URL');
    return proxyRequest(req, res, target);
  }

  // Fallback: a request that escaped the /p/ prefix (JS-set absolute paths,
  // address-bar navigations, etc.). Resolve it against the proxied referrer
  // and redirect to the canonical /p/ URL.
  const ref = req.headers.referer;
  if (ref) {
    const refTarget = refererToTarget(ref);
    if (refTarget) {
      try {
        const resolved = new URL(p + u.search, refTarget);
        res.set('Referrer-Policy', 'unsafe-url'); // keep the fallback working
        return res.redirect(307, encUrl(resolved));
      } catch (e) { /* fall through */ }
    }
  }
  return sendNotFound(res);
});

const server = http.createServer(app);
server.on('upgrade', proxyUpgrade);

server.listen(PORT, () => {
  console.log('MiniProxy running on port ' + PORT);
});
