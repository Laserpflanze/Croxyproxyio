/* MiniProxy client hook — injected into every proxied HTML page.
 * Patches browser APIs so JS-made requests are proxied too,
 * and adds the address bar. */
(function () {
  'use strict';
  if (window.__PV_HOOKED) return;
  window.__PV_HOOKED = true;

  var ORIGIN = location.origin;
  var TARGET = window.__PV_TARGET || null;
  var HASH = window.__PV_HASH || '';

  window.__pv = { enc: encUrl, target: TARGET, toProxy: rewriteUrlValue, toWs: rewriteWsUrl };

  /* ------------------------- URL helpers ------------------------- */

  function encUrl(u) {
    try {
      var a = new URL(u);
      var s = a.search, h = a.hash;
      a.hash = ''; a.search = '';
      return '/p/' + encodeURIComponent(a.href) + s + h;
    } catch (e) { return String(u); }
  }

  function absUrl(u) {
    try { return new URL(String(u), location.href).href; } catch (e) { return null; }
  }

  function isProxied(s) {
    return s.indexOf('/p/') === 0 || s.indexOf(ORIGIN + '/p/') === 0;
  }

  function rewriteUrlValue(v) {
    if (v == null) return v;
    var s = String(v);
    if (!s) return s;
    if (s.charAt(0) === '#' || /^(data|blob|javascript|mailto|tel|about|sms|ftp|file):/i.test(s)) return s;
    if (isProxied(s)) return s;
    var a = absUrl(s);
    if (!a) return s;
    if (a === ORIGIN || a.indexOf(ORIGIN + '/') === 0 || a.indexOf(ORIGIN + '?') === 0) return s;
    if (/^https?:/i.test(a)) return encUrl(a);
    return s;
  }

  function rewriteSrcsetValue(v) {
    return String(v).split(',').map(function (part) {
      var t = part.trim();
      if (!t) return '';
      var sp = t.indexOf(' ');
      var u = sp === -1 ? t : t.slice(0, sp);
      var d = sp === -1 ? '' : t.slice(sp);
      return String(rewriteUrlValue(u)) + d;
    }).filter(Boolean).join(', ');
  }

  function rewriteWsUrl(u) {
    if (u == null) return u;
    var s = String(u);
    if (!s || isProxied(s)) return s;
    var hostPart = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
    if (/^wss?:/i.test(s)) {
      try {
        var a = new URL(s);
        var scheme = a.protocol === 'wss:' ? 'https' : 'http';
        return hostPart + encUrl(scheme + '://' + a.host + a.pathname + a.search);
      } catch (e) { return s; }
    }
    if (TARGET && !/^(data|blob|about|javascript):/i.test(s)) {
      try {
        var b = new URL(s, TARGET); // resolve against the real target page
        return hostPart + encUrl(b.href);
      } catch (e) { /* fall through */ }
    }
    return s;
  }

  /* ------------------------- network APIs ------------------------- */

  var _fetch = window.fetch;
  if (_fetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) {
          input = rewriteUrlValue(input);
        } else if (input && input.url) {
          input = new Request(rewriteUrlValue(input.url), input);
        }
      } catch (e) { /* keep original */ }
      return _fetch.call(window, input, init);
    };
  }

  var _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { url = rewriteUrlValue(url); } catch (e) { /* keep */ }
    var rest = Array.prototype.slice.call(arguments, 2);
    return _open.apply(this, [method, url].concat(rest));
  };

  var _WS = window.WebSocket;
  if (_WS) {
    window.WebSocket = function (url, protocols) {
      try { url = rewriteWsUrl(url); } catch (e) { /* keep */ }
      return protocols === undefined ? new _WS(url) : new _WS(url, protocols);
    };
    window.WebSocket.prototype = _WS.prototype;
    window.WebSocket.CONNECTING = _WS.CONNECTING;
    window.WebSocket.OPEN = _WS.OPEN;
    window.WebSocket.CLOSING = _WS.CLOSING;
    window.WebSocket.CLOSED = _WS.CLOSED;
  }

  if (window.EventSource) {
    var _ES = window.EventSource;
    window.EventSource = function (url, cfg) {
      try { url = rewriteUrlValue(url); } catch (e) { /* keep */ }
      return cfg === undefined ? new _ES(url) : new _ES(url, cfg);
    };
    window.EventSource.prototype = _ES.prototype;
  }

  var _ow = window.open;
  window.open = function (url) {
    try { url = url == null ? url : rewriteUrlValue(url); } catch (e) { /* keep */ }
    var rest = Array.prototype.slice.call(arguments, 1);
    return _ow.apply(window, [url].concat(rest));
  };

  if (navigator.sendBeacon) {
    var _sb = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      try { url = rewriteUrlValue(url); } catch (e) { /* keep */ }
      return _sb(url, data);
    };
  }

  if (window.Worker) {
    var _Worker = window.Worker;
    window.Worker = function (url, opts) {
      try {
        var a = absUrl(url);
        if (a && /^https?:/i.test(a) && a.indexOf(ORIGIN) !== 0) url = encUrl(a);
      } catch (e) { /* keep */ }
      return opts === undefined ? new _Worker(url) : new _Worker(url, opts);
    };
    window.Worker.prototype = _Worker.prototype;
  }

  try {
    if (navigator.serviceWorker) {
      navigator.serviceWorker.register = function () {
        return Promise.reject(new Error('service workers are disabled inside the proxy'));
      };
    }
  } catch (e) { /* noop */ }

  /* ------------------------- history ------------------------- */

  if (TARGET) {
    ['pushState', 'replaceState'].forEach(function (m) {
      var orig = history[m].bind(history);
      history[m] = function (state, title, url) {
        try {
          if (url != null) {
            url = encUrl(new URL(String(url), TARGET).href);
          }
        } catch (e) { /* keep */ }
        return orig(state, title, url);
      };
    });
  }

  /* ------------------------- DOM attribute/property writes ------------------------- */

  var URL_ATTRS = {
    src: 1, href: 1, action: 1, formaction: 1, poster: 1, data: 1,
    srcset: 1, cite: 1, background: 1, longdesc: 1, 'xlink:href': 1,
  };

  var _setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    try {
      var n = String(name).toLowerCase();
      if (URL_ATTRS[n] && typeof value === 'string') {
        value = n === 'srcset' ? rewriteSrcsetValue(value) : String(rewriteUrlValue(value));
      }
    } catch (e) { /* keep */ }
    return _setAttribute.call(this, name, value);
  };

  function patchProps(ctorName, props) {
    var ctor = window[ctorName];
    if (!ctor || !ctor.prototype) return;
    props.forEach(function (prop) {
      var desc = null, proto = ctor.prototype;
      while (proto) {
        desc = Object.getOwnPropertyDescriptor(proto, prop);
        if (desc) break;
        proto = Object.getPrototypeOf(proto);
      }
      if (!desc || !desc.set || !desc.get) return;
      try {
        Object.defineProperty(ctor.prototype, prop, {
          configurable: true,
          enumerable: desc.enumerable,
          get: function () { return desc.get.call(this); },
          set: function (v) {
            try {
              if (v != null) v = prop === 'srcset' ? rewriteSrcsetValue(v) : rewriteUrlValue(v);
            } catch (e) { /* keep */ }
            desc.set.call(this, v);
          },
        });
      } catch (e) { /* noop */ }
    });
  }

  [
    ['HTMLImageElement', ['src', 'srcset', 'longdesc', 'lowsrc']],
    ['HTMLScriptElement', ['src']],
    ['HTMLIFrameElement', ['src']],
    ['HTMLFrameElement', ['src']],
    ['HTMLLinkElement', ['href']],
    ['HTMLAnchorElement', ['href']],
    ['HTMLAreaElement', ['href']],
    ['HTMLBaseElement', ['href']],
    ['HTMLMediaElement', ['src', 'poster']],
    ['HTMLSourceElement', ['src', 'srcset']],
    ['HTMLTrackElement', ['src']],
    ['HTMLFormElement', ['action']],
    ['HTMLInputElement', ['src', 'formAction']],
    ['HTMLButtonElement', ['formAction']],
    ['HTMLObjectElement', ['data']],
    ['HTMLEmbedElement', ['src']],
  ].forEach(function (row) { patchProps(row[0], row[1]); });

  /* ------------------------- cookies ------------------------- */

  if (HASH) {
    try {
      var realDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
      if (realDesc && realDesc.get && realDesc.set) {
        var pre = 'pv.' + HASH + '.';
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          get: function () {
            var all = realDesc.get.call(document).split('; ');
            var out = [];
            for (var i = 0; i < all.length; i++) {
              if (all[i].indexOf(pre) === 0) out.push(all[i].slice(pre.length));
            }
            return out.join('; ');
          },
          set: function (v) {
            try {
              if (typeof v !== 'string') return;
              var parts = v.split(';');
              var nv = parts.shift();
              var i = nv.indexOf('=');
              if (i < 0) return;
              var name = nv.slice(0, i).trim();
              var value = nv.slice(i + 1).trim();
              var out = [pre + name + '=' + value, 'path=/'];
              for (var j = 0; j < parts.length; j++) {
                var a = parts[j].trim();
                if (!a) continue;
                var key = a.split('=')[0].trim().toLowerCase();
                if (key === 'domain' || key === 'path') continue;
                out.push(a);
              }
              realDesc.set.call(document, out.join('; '));
            } catch (e) { /* noop */ }
          },
        });
      }
    } catch (e) { /* noop */ }
  }

  /* ------------------------- address bar ------------------------- */

  function buildBar() {
    if (window.top !== window.self || !TARGET) return;

    var barCss =
      'position:fixed!important;top:0!important;left:0!important;right:0!important;height:46px!important;' +
      'z-index:2147483647!important;background:#11151c!important;border-bottom:1px solid #2a3242!important;' +
      'display:flex!important;align-items:center!important;gap:8px!important;padding:0 10px!important;' +
      'margin:0!important;box-sizing:border-box!important;font-family:system-ui,sans-serif!important;';

    function el(tag, css, text) {
      var e = document.createElement(tag);
      e.style.cssText = css;
      if (text != null) e.textContent = text;
      return e;
    }

    var bar = el('div', barCss);
    var logo = el('a', 'color:#7c9cff!important;font-weight:700!important;font-size:14px!important;text-decoration:none!important;white-space:nowrap!important;', '⚡ MiniProxy');
    logo.href = '/';
    var input = el('input',
      'flex:1!important;height:30px!important;border-radius:6px!important;border:1px solid #2a3242!important;' +
      'background:#1a212e!important;color:#e8ecf3!important;padding:0 10px!important;font-size:13px!important;' +
      'min-width:60px!important;outline:none!important;margin:0!important;box-sizing:border-box!important;');
    input.value = TARGET;
    input.spellcheck = false;

    function go(v) {
      try {
        var s = String(v || '').trim();
        if (!s) return;
        if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
        location.assign(encUrl(s));
      } catch (e) { /* noop */ }
    }
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(input.value); });

    function btn(text, title) {
      var b = el('button',
        'height:30px!important;min-width:30px!important;border-radius:6px!important;border:1px solid #2a3242!important;' +
        'background:#1a212e!important;color:#c6cfdb!important;font-size:13px!important;cursor:pointer!important;' +
        'padding:0 8px!important;margin:0!important;line-height:1!important;',
        text);
      b.title = title;
      return b;
    }
    var goBtn = btn('Go', 'Navigate');
    goBtn.addEventListener('click', function () { go(input.value); });
    var reloadBtn = btn('⟳', 'Reload page');
    reloadBtn.addEventListener('click', function () { location.reload(); });
    var hideBtn = btn('×', 'Hide bar');
    hideBtn.addEventListener('click', function () {
      try { localStorage.setItem('__pv_hidebar', '1'); } catch (e) { /* noop */ }
      bar.remove();
      toggle.style.display = 'block';
      document.body.style.paddingTop = '0px';
    });

    bar.appendChild(logo);
    bar.appendChild(input);
    bar.appendChild(goBtn);
    bar.appendChild(reloadBtn);
    bar.appendChild(hideBtn);

    var toggle = el('button',
      'position:fixed!important;top:4px!important;left:4px!important;z-index:2147483647!important;' +
      'width:26px!important;height:26px!important;border-radius:6px!important;border:1px solid #2a3242!important;' +
      'background:#11151c!important;color:#7c9cff!important;font-size:12px!important;cursor:pointer!important;' +
      'display:none!important;padding:0!important;margin:0!important;', '⚡');
    toggle.title = 'Show address bar';
    toggle.addEventListener('click', function () {
      try { localStorage.setItem('__pv_hidebar', '0'); } catch (e) { /* noop */ }
      toggle.style.display = 'none';
      document.body.appendChild(bar);
      document.body.style.paddingTop = '46px';
    });

    document.addEventListener('DOMContentLoaded', function () {
      var hide = false;
      try { hide = localStorage.getItem('__pv_hidebar') === '1'; } catch (e) { /* noop */ }
      document.body.appendChild(toggle);
      if (hide) {
        toggle.style.display = 'block';
      } else {
        document.body.appendChild(bar);
        document.body.style.paddingTop = '46px';
      }
      try { document.documentElement.style.scrollPaddingTop = '50px'; } catch (e) { /* noop */ }
    });
  }

  buildBar();
})();
