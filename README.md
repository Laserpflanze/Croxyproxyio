# ⚡ MiniProxy — a CroxyProxy-style web proxy

A self-hosted web proxy you can deploy on **Railway**. Open a site from the home page and keep
browsing normally: every link, script, image, form, cookie and **WebSocket** is routed through
your server.

## Features

- **Full-page proxying** — all HTTP requests go through `/p/<encoded-target>`; relative URLs keep
  working because pages are served under a path prefix.
- **HTML rewriting** — links, `src`, `srcset`, `iframe`, `form action`, `meta refresh`, inline
  styles, `<base>` — all rewritten server-side (via cheerio, not fragile regex on the whole page).
- **CSS rewriting** — `url(...)` and `@import` in stylesheets, `<style>` blocks and `style=""` attrs.
- **JavaScript-made requests** — an injected client hook patches `fetch`, `XMLHttpRequest`,
  `WebSocket`, `EventSource`, `window.open`, `history.pushState/replaceState`, `navigator.sendBeacon`,
  `Worker`, element `src`/`href`/`action` setters, `setAttribute`, and `document.cookie`.
- **WebSocket tunneling** — the server handles the HTTP upgrade and pipes raw frames both ways
  (`ws://` and `wss://` targets both tested against public echo servers).
- **Cookies that work** — cookies are namespaced per target site (`pv.<hash>.<name>`) and renamed
  back when forwarded, so logins/sessions survive.
- **Redirects** — `Location` / `Refresh` headers and `meta refresh` rewritten; `POST` kept on 307s.
- **Compression & charset** — gzip/deflate/brotli responses are decompressed before rewriting and
  re-served as UTF-8.
- **Security-header stripping** — CSP, X-Frame-Options, COOP/COEP/CORP, HSTS removed so pages
  render inside the proxy.
- **Escaped-request fallback** — requests that slip outside the `/p/` prefix (e.g. JS setting a
  root-relative path) are resolved against the referrer and 307-redirected back into the proxy.
- **Optional password gate** — set the `PASSWORD` env var to lock the proxy down.

## Deploy on Railway

### Option A — from GitHub (recommended)

1. Push this folder to a GitHub repository.
2. Go to [railway.com](https://railway.com) → **New Project** → **Deploy from GitHub repo** → pick the repo.
3. That's it. Railway detects Node, runs `npm install` and `npm start`, and injects `PORT`
   automatically. Click **Settings → Networking → Generate Domain** to get a public URL
   (`https://your-app.up.railway.app`).

### Option B — Railway CLI

```bash
npm i -g @railway/cli
railway login
railway init          # inside this folder
railway up
railway domain        # generate a public URL
```

### Environment variables

| Variable   | Default | Purpose                                    |
|------------|---------|--------------------------------------------|
| `PORT`     | `3000`  | HTTP port (Railway injects this automatically) |
| `PASSWORD` | *(unset)* | If set, a password page protects the proxy. **Recommended** for a public deployment — open proxies get abused quickly and Railway will bill you for the traffic. |

### Troubleshooting

**`ReferenceError: File is not defined` (undici crash)** — the app is running on Node < 20.
`cheerio@1.2` depends on `undici@7`, which requires Node 20+. This repo pins Node 22 via
`package.json > engines` and the `.node-version` file; make sure your deployment picked one of
those up (redeploy after pushing). You can also force it in Railway by setting the env var
`NIXPACKS_NODE_VERSION=22`.

## Local development

```bash
npm install
npm start            # http://localhost:3000
npm test             # 42 end-to-end tests (rewriting, cookies, redirects, gzip, POST, WebSockets)
```

## Limitations (honest list)

- `location.href = '/some/path'`-style *same-origin* navigations set directly by site JS are
  recovered via the referrer fallback (works for the vast majority of sites), but a site that
  deliberately strips referrers can slip out of the proxy. More robust proxies (Ultraviolet) solve
  this with a service worker — this one stays dependency-light.
- Dynamic `import()` of absolute third-party URLs is not rewritten.
- Sites that aggressively fingerprint or block datacenter IPs (Google logins, Cloudflare-protected
  pages, Wikipedia rate limits) can misbehave regardless of proxy — that's upstream blocking, not a bug.
- Service workers inside proxied pages are disabled (they would hijack your proxy's origin).

## Security note

This is a general-purpose open proxy. Anyone who finds the URL can use it (and its bandwidth).
Set `PASSWORD` if you don't want that, and check Railway's fair-use policy before sharing it publicly.
