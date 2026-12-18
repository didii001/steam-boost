const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const CONFIG_PATH = path.join(__dirname, '..', 'runtime-config.json');

function hashValue(val) {
    return crypto.createHash('sha256').update(String(val || '')).digest('hex').slice(0, 16);
}

function loadRuntimeConfig() {
    try {
        if (!fs.existsSync(CONFIG_PATH)) return null;
        return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (err) {
        console.warn(`[Config] Failed to read runtime-config.json: ${err.message}`);
        return null;
    }
}

function saveRuntimeConfig(config) {
    try {
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
    } catch (err) {
        console.warn(`[Config] Failed to save runtime-config.json: ${err.message}`);
    }
}

function encodePortableConfig(config) {
    const json = JSON.stringify(config || {});
    const gz = zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
    return `gz:${gz}`;
}

function decodePortableConfig(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    try {
        if (text.startsWith('{')) {
            return JSON.parse(text);
        }
        if (text.startsWith('gz:')) {
            const buf = Buffer.from(text.slice(3).trim(), 'base64');
            return JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
        }
        const buf = Buffer.from(text, 'base64');
        return JSON.parse(buf.toString('utf8'));
    } catch (err) {
        console.warn(`[Config] Failed to decode CLOUDDECK_CONFIG_B64: ${err.message}`);
        return null;
    }
}

function getGistSettings() {
    const gistId = String(process.env.CONFIG_GIST_ID || process.env.GITHUB_GIST_ID || '').trim();
    const token = String(process.env.GITHUB_TOKEN || process.env.GIST_TOKEN || '').trim();
    return gistId && token ? { gistId, token } : null;
}

function getUpstashSettings() {
    const url = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
    const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
    return url && token ? { url, token } : null;
}

function getRemoteBackendName() {
    if (getGistSettings()) return 'gist';
    if (getUpstashSettings()) return 'upstash';
    return null;
}

async function loadRemoteConfig() {
    const gist = getGistSettings();
    if (gist) {
        const res = await fetch(`https://api.github.com/gists/${gist.gistId}`, {
            headers: {
                Authorization: `Bearer ${gist.token}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'CloudDeck-Persistence/1.0'
            },
            signal: AbortSignal.timeout(4000)
        });
        if (!res.ok) throw new Error(`GitHub Gist HTTP ${res.status}`);
        const json = await res.json();
        const file = json?.files?.['clouddeck-state.json'] || Object.values(json?.files || {})[0];
        if (!file?.content) return null;
        return JSON.parse(file.content);
    }

    const upstash = getUpstashSettings();
    if (upstash) {
        const res = await fetch(`${upstash.url}/get/clouddeck_state`, {
            headers: { Authorization: `Bearer ${upstash.token}` },
            signal: AbortSignal.timeout(4000)
        });
        if (!res.ok) throw new Error(`Upstash HTTP ${res.status}`);
        const json = await res.json();
        if (!json?.result) return null;
        return JSON.parse(json.result);
    }

    return null;
}

async function saveRemoteConfig(config) {
    const payloadStr = JSON.stringify(config, null, 2);
    const gist = getGistSettings();
    if (gist) {
        const res = await fetch(`https://api.github.com/gists/${gist.gistId}`, {
            method: 'PATCH',
            headers: {
                Authorization: `Bearer ${gist.token}`,
                Accept: 'application/vnd.github+json',
                'Content-Type': 'application/json',
                'User-Agent': 'CloudDeck-Persistence/1.0'
            },
            body: JSON.stringify({
                files: {
                    'clouddeck-state.json': { content: payloadStr }
                }
            }),
            signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) throw new Error(`GitHub Gist PATCH HTTP ${res.status}`);
        return true;
    }

    const upstash = getUpstashSettings();
    if (upstash) {
        const res = await fetch(`${upstash.url}/set/clouddeck_state`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${upstash.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payloadStr),
            signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) throw new Error(`Upstash SET HTTP ${res.status}`);
        return true;
    }

    return false;
}

module.exports = {
    hashValue,
    loadRuntimeConfig,
    saveRuntimeConfig,
    encodePortableConfig,
    decodePortableConfig,
    getRemoteBackendName,
    loadRemoteConfig,
    saveRemoteConfig
};
