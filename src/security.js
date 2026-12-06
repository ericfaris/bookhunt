'use strict';

// Defense-in-depth middleware for an app exposed through a Cloudflare Tunnel.
//
// The primary gate is Cloudflare Access (a login policy on bookhunt.mooseflip.com).
// Everything here assumes that gate could fail or be bypassed — if someone
// discovers the origin/tunnel hostname, or the Access policy is ever loosened,
// these layers keep the app from being wide open:
//
//   - cloudflareAccess(): verifies the signed Cf-Access-Jwt-Assertion JWT that
//     Cloudflare injects on every authenticated request, against your team's
//     public keys (JWKS). A request that didn't pass through Access has no valid
//     token and is rejected with 401. This makes the origin FAIL CLOSED.
//   - securityHeaders(): CSP + clickjacking/sniffing/referrer hardening.
//   - rateLimiter(): caps requests per client IP to blunt brute-force / abuse.
//
// No third-party deps: JWT verification uses Node's built-in crypto (JWK ->
// public key) and global fetch for the JWKS endpoint.

const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Forum-URL guard (SSRF). The browser-navigating endpoints (/api/download,
// /api/reupload) drive an AUTHENTICATED session, so the URLs they open must be
// constrained to the Mobilism forum host — never an attacker-chosen origin that
// would ride our cookies. http(s) only; host must be mobilism.org or a subdomain.
// ---------------------------------------------------------------------------
function isForumUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    return /(^|\.)mobilism\.org$/i.test(url.hostname);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Security headers
// ---------------------------------------------------------------------------
function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Permissions-Policy',
    'geolocation=(), microphone=(), camera=(), payment=(), usb=()'
  );

  // The /warm route proxies noVNC, which ships its own inline scripts, styles,
  // and web workers — a strict CSP would break the live-browser view. Scope CSP
  // to the app's own pages and let noVNC manage its own surface.
  if (!req.path.startsWith('/warm')) {
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "img-src 'self' data: https:", // book covers are hot-linked from Amazon
        "style-src 'self' 'unsafe-inline'",
        "script-src 'self'",
        "connect-src 'self'",
        "font-src 'self' data:",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "object-src 'none'",
      ].join('; ')
    );
  }
  next();
}

// ---------------------------------------------------------------------------
// Cloudflare Access JWT verification
// ---------------------------------------------------------------------------
const TEAM_DOMAIN = (process.env.CF_ACCESS_TEAM_DOMAIN || '')
  .replace(/^https?:\/\//, '')
  .replace(/\/+$/, '')
  .trim();
const AUD = (process.env.CF_ACCESS_AUD || '').trim();
// Optional extra allowlist: even with a valid Access token, only these emails
// get through. Belt-and-suspenders on top of the Access policy itself.
const ALLOWED_EMAILS = (process.env.CF_ACCESS_ALLOWED_EMAILS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const ACCESS_ENABLED = !!(TEAM_DOMAIN && AUD);

// JWKS cache (Cloudflare rotates signing keys; cache for an hour, refetch on a
// kid miss in case a rotation just happened).
let keysCache = { keys: [], at: 0 };
const KEYS_TTL_MS = 60 * 60 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5000;
const STALE_RETRY_MS = 60 * 1000;

// "Couldn't verify" (Cloudflare's JWKS endpoint unreachable — DNS/network
// outage) is not "token invalid". Callers answer it with 503, not 401, so an
// infrastructure blip doesn't read as an auth/security event. Still fails
// closed: nothing gets through unverified.
class JwksUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JwksUnavailableError';
    this.code = 'JWKS_UNAVAILABLE';
  }
}

async function fetchKeys() {
  let res;
  try {
    res = await fetch(`https://${TEAM_DOMAIN}/cdn-cgi/access/certs`, {
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    // undici's "fetch failed" hides the real reason (EAI_AGAIN etc.) in .cause
    const cause = err.cause && err.cause.message ? `: ${err.cause.message}` : '';
    throw new JwksUnavailableError(`JWKS fetch failed (${err.message}${cause})`);
  }
  if (!res.ok) throw new JwksUnavailableError(`JWKS fetch failed (HTTP ${res.status})`);
  let body;
  try {
    body = await res.json();
  } catch (err) {
    throw new JwksUnavailableError(`JWKS fetch failed (bad JSON: ${err.message})`);
  }
  const keys = Array.isArray(body.keys) ? body.keys : [];
  if (!keys.length) throw new JwksUnavailableError('JWKS fetch failed (no keys in response)');
  return keys;
}

async function getKeys(force) {
  if (!force && keysCache.keys.length && Date.now() - keysCache.at < KEYS_TTL_MS) {
    return keysCache.keys;
  }
  try {
    keysCache = { keys: await fetchKeys(), at: Date.now() };
  } catch (err) {
    // Serve stale keys rather than lock everyone out: Cloudflare rotates
    // rarely, so the last good set is almost always still the right one.
    // Not on a forced (kid-miss) refresh: the cached set already lacks that
    // kid, so we genuinely can't verify — let it surface as unavailable.
    // Retry in a minute rather than putting a timed-out fetch on every request.
    if (keysCache.keys.length && !force) {
      console.warn(`[security] ${err.message}; using cached keys`);
      keysCache.at = Date.now() - KEYS_TTL_MS + STALE_RETRY_MS;
      return keysCache.keys;
    }
    throw err;
  }
  return keysCache.keys;
}

// Fetch the JWKS at startup so the first request after a restart doesn't
// depend on the network; retries in the background (backoff, capped) until
// it succeeds, like the R2/Atlas startup retries.
function warmAccessKeys({ retryMs = 5000, maxRetryMs = 60_000 } = {}) {
  let delay = retryMs;
  const attempt = () =>
    getKeys(false).catch((err) => {
      console.warn(`[security] ${err.message} at startup; retrying in background`);
      const t = setTimeout(attempt, delay);
      if (t.unref) t.unref();
      delay = Math.min(delay * 2, maxRetryMs);
    });
  return attempt();
}

function resetKeysCacheForTest() {
  keysCache = { keys: [], at: 0 };
}

function decodeSegment(seg) {
  return JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
}

async function verifyAccessToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed token');

  const header = decodeSegment(parts[0]);
  if (header.alg !== 'RS256') throw new Error(`unexpected alg ${header.alg}`);

  let keys = await getKeys(false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await getKeys(true); // maybe keys just rotated — force a refresh once
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) throw new Error('unknown signing key');

  const pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const signedOk = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    pub,
    Buffer.from(parts[2], 'base64url')
  );
  if (!signedOk) throw new Error('bad signature');

  const payload = decodeSegment(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && now > payload.exp + 10) throw new Error('token expired');
  if (payload.nbf && now < payload.nbf - 10) throw new Error('token not yet valid');
  if (payload.iss && payload.iss !== `https://${TEAM_DOMAIN}`) {
    throw new Error('bad issuer');
  }
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(AUD)) throw new Error('bad audience');
  if (
    ALLOWED_EMAILS.length &&
    !ALLOWED_EMAILS.includes(String(payload.email || '').toLowerCase())
  ) {
    throw new Error('email not allowed');
  }
  return payload;
}

// Cloudflare presents the token as a request header on proxied HTTP requests and
// as a cookie (CF_Authorization) on WebSocket upgrades / direct browser loads.
function tokenFromHeaders(headers) {
  const h = headers['cf-access-jwt-assertion'];
  if (h) return Array.isArray(h) ? h[0] : h;
  const cookie = headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

// Express middleware. No-op (but warns) when not configured, so local dev still
// works; enforced and fail-closed once CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD set.
// Reject ambiguous paths before anything else sees them. Cloudflare Access
// matches its bypass apps (e.g. /reader) by raw path PREFIX, so
// "/reader/..%2fapi/library" counts as /reader/* at the edge. Express doesn't
// decode %2f, so it only 404s today, but any proxy/framework difference would
// turn that into an Access bypass. Only the PATH is checked (query strings may
// legitimately hold encoded slashes). No real route here needs an encoded
// slash/backslash/dot-dot, nor a NUL byte.
const AMBIGUOUS_PATH_RE = /%2f|%5c|%00|%2e%2e|%2e\.|\.%2e|(^|\/)\.\.(\/|$)|\\/i;
function rejectAmbiguousPaths(req, res, next) {
  const raw = String(req.originalUrl || req.url || '');
  const q = raw.indexOf('?');
  const pathOnly = q === -1 ? raw : raw.slice(0, q);
  if (AMBIGUOUS_PATH_RE.test(pathOnly)) return res.status(400).type('text/plain').send('Bad request');
  return next();
}

function cloudflareAccess() {
  if (!ACCESS_ENABLED) {
    console.warn(
      '[security] Cloudflare Access verification is OFF (set CF_ACCESS_TEAM_DOMAIN ' +
        '+ CF_ACCESS_AUD to enforce). The app is only as protected as your ' +
        'Cloudflare Access policy / network exposure.'
    );
    return (_req, _res, next) => next();
  }
  console.log(`[security] Cloudflare Access verification ON (team ${TEAM_DOMAIN})`);
  warmAccessKeys();
  return async (req, res, next) => {
    // The reader portal (issue #34) is the one deliberate hole in the CF wall:
    // readers aren't in the Access policy, so /reader/* is bypassed at the edge
    // (path-scoped CF bypass app) and guarded by per-recipient magic-link
    // tokens in src/reader.js instead — scoped to "view covers + send to own
    // Kindle", constant-time lookup, rate-limited, 404 on bad tokens.
    if (req.path === '/reader' || req.path.startsWith('/reader/')) return next();
    const token = tokenFromHeaders(req.headers);
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    try {
      req.cfAccess = await verifyAccessToken(token);
      next();
    } catch (err) {
      if (err.code === 'JWKS_UNAVAILABLE') {
        console.warn(`[security] Access JWKS unreachable: ${err.message}`);
        res.setHeader('Retry-After', '10');
        return res.status(503).json({ error: 'Authentication temporarily unavailable' });
      }
      console.warn(`[security] Access token rejected: ${err.message}`);
      res.status(401).json({ error: 'Unauthorized' });
    }
  };
}

// For WebSocket upgrades, which bypass Express middleware. Resolves true/false.
async function isUpgradeAuthorized(req) {
  if (!ACCESS_ENABLED) return true;
  const token = tokenFromHeaders(req.headers);
  if (!token) return false;
  try {
    await verifyAccessToken(token);
    return true;
  } catch (err) {
    if (err.code === 'JWKS_UNAVAILABLE') {
      console.warn(`[security] Access JWKS unreachable (upgrade): ${err.message}`);
    } else {
      console.warn(`[security] Access upgrade rejected: ${err.message}`);
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// In-memory per-IP rate limiter (fixed window). No external store needed for a
// single-process app; behind Cloudflare we key on CF-Connecting-IP.
// ---------------------------------------------------------------------------

// Is this the TCP peer address of a request that could only have arrived
// through our own trusted path (cloudflared on the host → the docker-mapped
// 127.0.0.1:3000 port → NAT'd into the container)? Verified empirically: a
// connection made from inside the container's own network namespace lands as
// 127.0.0.1; one forwarded in from the host (which is the ONLY way external
// traffic reaches this process — the compose port binding is
// "127.0.0.1:3000:3000") lands as the docker bridge gateway, a private
// address. A real internet client can never make the peer anything else, so
// gating on "private/loopback peer" is equivalent to "actually came through
// the tunnel/host", without hardcoding a specific gateway IP that changes
// across redeploys.
//
// This matters ONLY for /reader/* — every other route sits behind
// cloudflareAccess()'s JWT check first, which a spoofed header can't get
// past. /reader/* is the one deliberate hole in that wall (see security.js's
// header comment), so it's the one place a header alone could otherwise buy
// a fresh rate-limit bucket.
function isTrustedProxyPeer(ip) {
  const a = String(ip || '');
  if (a === '::1' || a === '127.0.0.1') return true;
  // IPv4-mapped IPv6 form, e.g. ::ffff:127.0.0.1
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  const v4 = mapped ? mapped[1] : a;
  return (
    /^127\./.test(v4) ||
    /^10\./.test(v4) ||
    /^192\.168\./.test(v4) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(v4)
  );
}

function clientIp(req) {
  const peer = (req.socket && req.socket.remoteAddress) || '';
  // Only trust the client-supplied header from a peer that could actually be
  // our own tunnel forward — anything else falls back to the raw socket
  // address, so a header can't be used to evade the limit.
  if (req.headers['cf-connecting-ip'] && isTrustedProxyPeer(peer)) {
    return req.headers['cf-connecting-ip'];
  }
  return peer || 'unknown';
}

function rateLimiter({ windowMs = 60_000, max = 120 } = {}) {
  const hits = new Map();
  const timer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [k, v] of hits) if (v.start < cutoff) hits.delete(k);
  }, windowMs);
  if (timer.unref) timer.unref(); // don't keep the process alive for cleanup

  return (req, res, next) => {
    const ip = clientIp(req);
    const now = Date.now();
    let rec = hits.get(ip);
    if (!rec || now - rec.start > windowMs) {
      rec = { start: now, count: 0 };
      hits.set(ip, rec);
    }
    rec.count++;
    if (rec.count > max) {
      // Log once per trip (not every subsequent request while still over) so a
      // false-positive (shared IP, misidentified client) is diagnosable from
      // the container logs instead of a silent 429 in the browser.
      if (rec.count === max + 1) {
        console.warn('[security] rate limit hit: ip=%s route=%s max=%d/%dms', ip, req.originalUrl, max, windowMs);
      }
      res.setHeader('Retry-After', Math.ceil((rec.start + windowMs - now) / 1000));
      return res.status(429).json({ error: 'Too many requests' });
    }
    next();
  };
}

module.exports = {
  securityHeaders,
  rejectAmbiguousPaths,
  cloudflareAccess,
  isUpgradeAuthorized,
  rateLimiter,
  isForumUrl,
  // exported for tests
  verifyAccessToken,
  warmAccessKeys,
  resetKeysCacheForTest,
  JwksUnavailableError,
  tokenFromHeaders,
  isTrustedProxyPeer,
  clientIp,
  ACCESS_ENABLED,
};
