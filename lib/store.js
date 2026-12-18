const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const CONFIG_PATH = path.join(__dirname, '..', 'runtime-config.json');
let cachedRepoSha = null;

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

function getGithubToken() {
    return String(process.env.GITHUB_TOKEN || process.env.GIST_TOKEN || '').trim();
}

function getGithubApiBase() {
    return String(process.env.GITHUB_API_BASE || 'https://api.github.com').trim().replace(/\/+$/, '');
}

function getRepoSettings() {
    const repoRaw = String(process.env.CONFIG_GITHUB_REPO || '').trim();
    const token = getGithubToken();
    const m = repoRaw.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
    if (!m || !token) return null;
    const branch = String(process.env.CONFIG_GITHUB_BRANCH || 'main').trim() || 'main';
    const filePath = String(process.env.CONFIG_GITHUB_FILE || 'clouddeck-state.json').trim().replace(/^\/+/, '') || 'clouddeck-state.json';
    return {
        owner: m[1],
        repo: m[2],
        branch,
        filePath,
        token,
        apiBase: getGithubApiBase()
    };
}

function getGistSettings() {
    const gistId = String(process.env.CONFIG_GIST_ID || process.env.GITHUB_GIST_ID || '').trim();
    const token = getGithubToken();
    return gistId && token ? { gistId, token, apiBase: getGithubApiBase() } : null;
}

function getUpstashSettings() {
    const url = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
    const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
    return url && token ? { url, token } : null;
}

function getRemoteBackendName() {
    if (getRepoSettings()) return 'github-repo';
    if (getGistSettings()) return 'gist';
    if (getUpstashSettings()) return 'upstash';
    return null;
}

async function fetchRepoFileMeta(repoCfg) {
    const encodedPath = repoCfg.filePath.split('/').map(encodeURIComponent).join('/');
    const url = `${repoCfg.apiBase}/repos/${repoCfg.owner}/${repoCfg.repo}/contents/${encodedPath}?ref=${encodeURIComponent(repoCfg.branch)}`;
    const res = await fetch(url, {
        headers: {
            Authorization: `Bearer ${repoCfg.token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'CloudDeck-Persistence/1.0'
        },
        signal: AbortSignal.timeout(4000)
    });
    if (res.status === 404) return { contentObj: null, sha: null };
    if (!res.ok) throw new Error(`GitHub Repo GET HTTP ${res.status}`);
    const json = await res.json();
    cachedRepoSha = json?.sha || null;
    if (!json?.content) return { contentObj: null, sha: cachedRepoSha };
    const decoded = Buffer.from(String(json.content).replace(/\n/g, ''), 'base64').toString('utf8');
    return { contentObj: JSON.parse(decoded), sha: cachedRepoSha };
}

async function putRepoFile(repoCfg, payloadStr, sha) {
    const encodedPath = repoCfg.filePath.split('/').map(encodeURIComponent).join('/');
    const url = `${repoCfg.apiBase}/repos/${repoCfg.owner}/${repoCfg.repo}/contents/${encodedPath}`;
    const body = {
        message: 'Sync CloudDeck state',
        content: Buffer.from(payloadStr, 'utf8').toString('base64'),
        branch: repoCfg.branch
    };
    if (sha) body.sha = sha;

    const res = await fetch(url, {
        method: 'PUT',
        headers: {
            Authorization: `Bearer ${repoCfg.token}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'CloudDeck-Persistence/1.0'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000)
    });
    return res;
}

async function loadRemoteConfig() {
    const repoCfg = getRepoSettings();
    if (repoCfg) {
        const meta = await fetchRepoFileMeta(repoCfg);
        return meta.contentObj;
    }

    const gist = getGistSettings();
    if (gist) {
        const res = await fetch(`${gist.apiBase}/gists/${gist.gistId}`, {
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

    const repoCfg = getRepoSettings();
    if (repoCfg) {
        if (!cachedRepoSha) {
            await fetchRepoFileMeta(repoCfg).catch(() => {});
        }
        let res = await putRepoFile(repoCfg, payloadStr, cachedRepoSha);
        if (res.status === 409 || res.status === 422) {
            const latest = await fetchRepoFileMeta(repoCfg).catch(() => ({ sha: null }));
            res = await putRepoFile(repoCfg, payloadStr, latest.sha);
        }
        if (!res.ok) throw new Error(`GitHub Repo PUT HTTP ${res.status}`);
        const putJson = await res.json().catch(() => null);
        if (putJson?.content?.sha) cachedRepoSha = putJson.content.sha;
        return true;
    }

    const gist = getGistSettings();
    if (gist) {
        const res = await fetch(`${gist.apiBase}/gists/${gist.gistId}`, {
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
