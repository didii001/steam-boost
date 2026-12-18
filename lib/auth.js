const crypto = require('crypto');

const COOKIE_NAME = 'cd_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Returns the configured dashboard password, falling back to STEAM_PASSWORD
 * so existing Render deployments stay protected without extra env setup.
 */
function getExpectedPassword() {
    return (
        process.env.PANEL_PASSWORD ||
        process.env.ADMIN_PASSWORD ||
        process.env.STEAM_PASSWORD ||
        ''
    ).trim();
}

function getSigningKey() {
    const base = `${getExpectedPassword()}:${process.env.STEAM_ACCOUNT_NAME || 'clouddeck'}:session_v1`;
    return crypto.createHash('sha256').update(base).digest();
}

function safeEqualText(a, b) {
    const bufA = Buffer.from(String(a), 'utf8');
    const bufB = Buffer.from(String(b), 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPassword(input) {
    const expected = getExpectedPassword();
    if (!expected) return false;
    return safeEqualText(String(input || '').trim(), expected);
}

function signSessionToken() {
    const payload = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_TTL_MS }), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', getSigningKey()).update(payload).digest('base64url');
    return `${payload}.${sig}`;
}

function verifySessionToken(token) {
    if (!token || typeof token !== 'string') return false;
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expectedSig = crypto.createHmac('sha256', getSigningKey()).update(payload).digest('base64url');
    if (!safeEqualText(sig, expectedSig)) return false;

    try {
        const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        return typeof parsed.exp === 'number' && parsed.exp > Date.now();
    } catch {
        return false;
    }
}

function parseCookies(cookieHeader) {
    const out = {};
    if (!cookieHeader) return out;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) out[k] = decodeURIComponent(v);
    }
    return out;
}

function isAuthenticated(req) {
    const cookies = parseCookies(req.headers.cookie);
    if (verifySessionToken(cookies[COOKIE_NAME])) return true;

    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) {
        const token = auth.slice(7).trim();
        if (verifySessionToken(token) || verifyPassword(token)) return true;
    }
    return false;
}

function setSessionCookie(req, res, token) {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const flags = [
        `${COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
    ];
    if (isHttps) flags.push('Secure');
    res.setHeader('Set-Cookie', flags.join('; '));
}

function clearSessionCookie(res) {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function requireAuth(req, res, next) {
    if (isAuthenticated(req)) return next();
    if (req.path.startsWith('/api/') || req.accepts('json') === 'json') {
        return res.status(401).json({ ok: false, error: 'Требуется авторизация в панели управления.' });
    }
    return res.redirect('/?auth=required');
}

module.exports = {
    getExpectedPassword,
    verifyPassword,
    signSessionToken,
    isAuthenticated,
    setSessionCookie,
    clearSessionCookie,
    requireAuth
};