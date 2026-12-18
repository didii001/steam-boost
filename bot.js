const path = require('path');
const crypto = require('crypto');
const express = require('express');
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');
const readline = require('readline');

const auth = require('./lib/auth');
const spotifyLib = require('./lib/spotify');
const { DISCORD_GAME_PRESETS, KNOWN_STEAM_GAMES } = require('./lib/presets');
const store = require('./lib/store');
const { hashValue, loadRuntimeConfig, saveRuntimeConfig } = store;

// --- 1. LOGGING BUFFER (never stores raw secrets) ---
const recentLogs = [];
const originalLog = console.log;
const originalWarn = console.warn;
const originalError = console.error;

function pushLog(level, args) {
    const time = new Date().toISOString().substring(11, 19);
    const msg = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
    recentLogs.push(`[${time}] [${level}] ${msg}`);
    if (recentLogs.length > 250) recentLogs.shift();
}

console.log = (...args) => { originalLog(...args); pushLog('INFO', args); };
console.warn = (...args) => { originalWarn(...args); pushLog('WARN', args); };
console.error = (...args) => { originalError(...args); pushLog('ERROR', args); };

// --- 2. ENVIRONMENT & RUNTIME STATE ---
const STEAM_ACCOUNT_NAME = process.env.STEAM_ACCOUNT_NAME;
const STEAM_PASSWORD = process.env.STEAM_PASSWORD;
const STEAM_SHARED_SECRET = process.env.STEAM_SHARED_SECRET;
const STEAM_REFRESH_TOKEN = process.env.STEAM_REFRESH_TOKEN;
const ENV_DISCORD_TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const ENV_DISCORD_OFFSET_HOURS = parseFloat(process.env.DISCORD_OFFSET_HOURS || '0') || 0;
const ENV_SPOTIFY_PLAYLIST_ID = (process.env.SPOTIFY_PLAYLIST_ID || '7wK2eFGEgXF3VWv4I0QXZX').trim();

function parseAppIdList(raw) {
    const list = String(raw || '')
        .split(',')
        .map((id) => parseInt(id.trim(), 10))
        .filter((id) => Number.isInteger(id) && id > 0);
    return [...new Set(list)].slice(0, 32);
}

const defaultAppIds = parseAppIdList(process.env.STEAM_APP_IDS || '3513350,4162040,4732690,4508340,4125930,730');
if (defaultAppIds.length === 0) {
    defaultAppIds.push(3513350, 4162040, 4732690, 4508340, 4125930, 730);
}

let fallbackTracks = [];
try {
    fallbackTracks = require('./tracks.json');
} catch {
    fallbackTracks = [];
}

const savedDiskConfig = loadRuntimeConfig();
const envPortableConfig = store.decodePortableConfig(process.env.CLOUDDECK_CONFIG_B64);
const savedConfig = savedDiskConfig || envPortableConfig;
let configSource = savedDiskConfig ? 'disk' : (envPortableConfig ? 'env-b64' : 'defaults');
let lastRemoteSyncAt = null;
let lastRemoteError = null;
let remoteSaveTimer = null;

const envTokenHash = hashValue(ENV_DISCORD_TOKEN);
const useSavedTokenOverride =
    savedDiskConfig?.discord?.tokenOverride &&
    savedDiskConfig?.discord?.envTokenHash === envTokenHash;

const runtime = {
    discord: {
        enabled: savedConfig?.discord?.enabled ?? true,
        gameEnabled: savedConfig?.discord?.gameEnabled ?? true,
        spotifyEnabled: savedConfig?.discord?.spotifyEnabled ?? true,
        status: ['online', 'idle', 'dnd', 'invisible'].includes(savedConfig?.discord?.status)
            ? savedConfig.discord.status
            : 'online',
        game: {
            name: savedConfig?.discord?.game?.name || 'Wuthering Waves',
            application_id: savedConfig?.discord?.game?.application_id ?? '1247227126416146462',
            details: savedConfig?.discord?.game?.details || '',
            state: savedConfig?.discord?.game?.state || ''
        },
        startTime: typeof savedConfig?.discord?.startTime === 'number' && savedConfig.discord.startTime >= 1000
            ? savedConfig.discord.startTime
            : Math.max(1000, Date.now() - Math.round(ENV_DISCORD_OFFSET_HOURS * 3600 * 1000)),
        tokenOverride: useSavedTokenOverride ? savedDiskConfig.discord.tokenOverride : '',
        envTokenHash
    },
    spotify: {
        playlistId: savedConfig?.spotify?.playlistId || ENV_SPOTIFY_PLAYLIST_ID,
        playlistName: savedConfig?.spotify?.playlistName || 'Мой плейлист',
        mode: ['sequence', 'shuffle', 'repeat_one'].includes(savedConfig?.spotify?.mode)
            ? savedConfig.spotify.mode
            : 'sequence',
        customQueue: Boolean(savedConfig?.spotify?.customQueue),
        tracks: Array.isArray(savedConfig?.spotify?.tracks) && savedConfig.spotify.tracks.length > 0
            ? savedConfig.spotify.tracks
            : fallbackTracks.map((t) => ({ ...t })),
        currentIndex: typeof savedConfig?.spotify?.currentIndex === 'number' ? savedConfig.spotify.currentIndex : 0
    },
    steam: {
        enabled: savedConfig?.steam?.enabled ?? true,
        persona: ['online', 'busy', 'away', 'invisible'].includes(savedConfig?.steam?.persona)
            ? savedConfig.steam.persona
            : 'online',
        appIds: Array.isArray(savedConfig?.steam?.appIds) && savedConfig.steam.appIds.length > 0
            ? savedConfig.steam.appIds.slice(0, 32)
            : defaultAppIds,
        appNames: { ...KNOWN_STEAM_GAMES, ...(savedConfig?.steam?.appNames || {}) }
    }
};

function buildExportableConfig() {
    return {
        exportedAt: new Date().toISOString(),
        discord: {
            enabled: runtime.discord.enabled,
            gameEnabled: runtime.discord.gameEnabled,
            spotifyEnabled: runtime.discord.spotifyEnabled,
            status: runtime.discord.status,
            game: runtime.discord.game,
            startTime: runtime.discord.startTime
        },
        spotify: {
            playlistId: runtime.spotify.playlistId,
            playlistName: runtime.spotify.playlistName,
            mode: runtime.spotify.mode,
            customQueue: runtime.spotify.customQueue,
            tracks: runtime.spotify.tracks,
            currentIndex: runtime.spotify.currentIndex
        },
        steam: {
            enabled: runtime.steam.enabled,
            persona: runtime.steam.persona,
            appIds: runtime.steam.appIds,
            appNames: runtime.steam.appNames
        }
    };
}

function applyNonSecretConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    if (cfg.discord) {
        if (typeof cfg.discord.enabled === 'boolean') runtime.discord.enabled = cfg.discord.enabled;
        if (typeof cfg.discord.gameEnabled === 'boolean') runtime.discord.gameEnabled = cfg.discord.gameEnabled;
        if (typeof cfg.discord.spotifyEnabled === 'boolean') runtime.discord.spotifyEnabled = cfg.discord.spotifyEnabled;
        if (['online', 'idle', 'dnd', 'invisible'].includes(cfg.discord.status)) runtime.discord.status = cfg.discord.status;
        if (cfg.discord.game && typeof cfg.discord.game === 'object') {
            runtime.discord.game = { ...runtime.discord.game, ...cfg.discord.game };
        }
        if (typeof cfg.discord.startTime === 'number' && cfg.discord.startTime >= 1000) {
            runtime.discord.startTime = cfg.discord.startTime;
        }
    }

    if (cfg.spotify && Array.isArray(cfg.spotify.tracks) && cfg.spotify.tracks.length > 0) {
        runtime.spotify.playlistId = cfg.spotify.playlistId || runtime.spotify.playlistId;
        runtime.spotify.playlistName = cfg.spotify.playlistName || runtime.spotify.playlistName;
        if (['sequence', 'shuffle', 'repeat_one'].includes(cfg.spotify.mode)) runtime.spotify.mode = cfg.spotify.mode;
        runtime.spotify.tracks = cfg.spotify.tracks;
        runtime.spotify.customQueue = Boolean(cfg.spotify.customQueue ?? true);
        const idx = Number.isInteger(cfg.spotify.currentIndex) ? cfg.spotify.currentIndex : 0;
        runtime.spotify.currentIndex = Math.max(0, Math.min(idx, runtime.spotify.tracks.length - 1));
    }

    if (cfg.steam && Array.isArray(cfg.steam.appIds) && cfg.steam.appIds.length > 0) {
        if (typeof cfg.steam.enabled === 'boolean') runtime.steam.enabled = cfg.steam.enabled;
        if (['online', 'busy', 'away', 'invisible'].includes(cfg.steam.persona)) runtime.steam.persona = cfg.steam.persona;
        runtime.steam.appIds = parseAppIdList(cfg.steam.appIds.join(','));
        if (cfg.steam.appNames && typeof cfg.steam.appNames === 'object') {
            runtime.steam.appNames = { ...runtime.steam.appNames, ...cfg.steam.appNames };
        }
    }
}

function scheduleRemoteSave() {
    const backend = store.getRemoteBackendName();
    if (!backend) return;
    if (remoteSaveTimer) clearTimeout(remoteSaveTimer);
    remoteSaveTimer = setTimeout(async () => {
        remoteSaveTimer = null;
        try {
            const ok = await store.saveRemoteConfig(buildExportableConfig());
            if (ok) {
                lastRemoteSyncAt = Date.now();
                lastRemoteError = null;
                configSource = backend;
            }
        } catch (err) {
            lastRemoteError = err.message;
            console.warn(`[Store:Remote] Sync failed (${backend}): ${err.message}`);
        }
    }, 1200);
}

function persistConfig({ fromTrackAdvance = false } = {}) {
    if (!fromTrackAdvance && (configSource === 'defaults' || configSource === 'env-b64')) {
        configSource = 'disk';
    }
    saveRuntimeConfig({
        discord: runtime.discord,
        spotify: {
            playlistId: runtime.spotify.playlistId,
            playlistName: runtime.spotify.playlistName,
            mode: runtime.spotify.mode,
            customQueue: runtime.spotify.customQueue,
            tracks: runtime.spotify.tracks,
            currentIndex: runtime.spotify.currentIndex
        },
        steam: runtime.steam
    });
    if (!fromTrackAdvance) scheduleRemoteSave();
}

function maskSecret(val) {
    if (!val) return '';
    const s = String(val).trim();
    if (s.length <= 12) return '***';
    return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

// --- 3. DISCORD & SPOTIFY CLOUD ENGINE ---
const DISCORD_GATEWAY_VERSION = 9;
const DISCORD_CHROME_VERSION = '131.0.0.0';
const DISCORD_CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${DISCORD_CHROME_VERSION} Safari/537.36`;
const DISCORD_BUILD_FALLBACK = 697750;
const discordLaunchId = crypto.randomUUID();
let cachedDiscordBuildNumber = DISCORD_BUILD_FALLBACK;
let lastDiscordBuildFetchMs = 0;

let discordWs = null;
let discordUser = null;
let discordUserId = '939921598801125426';
let discordConnected = false;
let discordAuthFailed = false;
let lastDiscordError = null;
let heartbeatJitterTimer = null;
let heartbeatTimer = null;
let keepAliveTimer = null;
let discordReconnectTimer = null;
let spotifyTrackTimer = null;
let lastSeq = null;
let discordAttemptId = 0;
let lastReadyAt = 0;
let consecutive4003 = 0;

async function getDiscordClientBuildNumber() {
    const now = Date.now();
    if (now - lastDiscordBuildFetchMs < 6 * 60 * 60 * 1000 && cachedDiscordBuildNumber) {
        return cachedDiscordBuildNumber;
    }
    try {
        const res = await fetch('https://discord.com/app', {
            headers: { 'User-Agent': DISCORD_CHROME_UA },
            signal: AbortSignal.timeout(3500)
        });
        if (res.ok) {
            const html = await res.text();
            const match = html.match(/"BUILD_NUMBER":"(\d{5,7})"/);
            if (match) {
                cachedDiscordBuildNumber = parseInt(match[1], 10);
                lastDiscordBuildFetchMs = now;
            }
        }
    } catch (err) {
        console.warn(`[Discord] Could not refresh live build number, using ${cachedDiscordBuildNumber}: ${err.message}`);
    }
    return cachedDiscordBuildNumber;
}

// Track playback timestamps for smooth live progress bar and instant skip/jump
let trackStartMs = Date.now();
let trackEndMs = trackStartMs + ((runtime.spotify.tracks[0]?.duration) || 180000);

function getActiveDiscordToken() {
    return (runtime.discord.tokenOverride || ENV_DISCORD_TOKEN || '').trim();
}

function clampTrackIndex() {
    if (!runtime.spotify.tracks.length) {
        runtime.spotify.currentIndex = 0;
        return;
    }
    if (runtime.spotify.currentIndex < 0 || runtime.spotify.currentIndex >= runtime.spotify.tracks.length) {
        runtime.spotify.currentIndex = 0;
    }
}

function syncInitialTrackTiming() {
    clampTrackIndex();
    const t = runtime.spotify.tracks[runtime.spotify.currentIndex];
    const dur = (t && Number(t.duration) > 1000) ? Number(t.duration) : 180000;
    trackStartMs = Date.now();
    trackEndMs = trackStartMs + dur;
}

syncInitialTrackTiming();

function advanceTrack(step = 1, explicitIndex = null, skipPersist = false, fromTrackAdvance = false) {
    const len = runtime.spotify.tracks.length;
    if (len === 0) return null;

    if (explicitIndex !== null && explicitIndex >= 0 && explicitIndex < len) {
        runtime.spotify.currentIndex = explicitIndex;
    } else if (runtime.spotify.mode === 'shuffle' && step > 0 && len > 1) {
        let nextIdx = runtime.spotify.currentIndex;
        while (nextIdx === runtime.spotify.currentIndex) {
            nextIdx = Math.floor(Math.random() * len);
        }
        runtime.spotify.currentIndex = nextIdx;
    } else if (runtime.spotify.mode === 'repeat_one' && explicitIndex === null && step === 0) {
        // Keep currentIndex
    } else {
        runtime.spotify.currentIndex = ((runtime.spotify.currentIndex + step) % len + len) % len;
    }

    const track = runtime.spotify.tracks[runtime.spotify.currentIndex];
    const dur = (track && Number(track.duration) > 1000) ? Number(track.duration) : 180000;
    trackStartMs = Date.now();
    trackEndMs = trackStartMs + dur;
    if (!skipPersist) persistConfig({ fromTrackAdvance });
    return {
        index: runtime.spotify.currentIndex,
        total: len,
        title: track.title,
        artist: track.artist,
        trackId: track.trackId,
        imageId: track.imageId || '',
        duration: dur,
        start: trackStartMs,
        end: trackEndMs,
        remaining: dur
    };
}

function getCurrentSpotifyTrack(now = Date.now()) {
    if (!runtime.spotify.tracks.length) return null;
    clampTrackIndex();

    // Auto-advance if current track finished while timer was inactive
    if (now >= trackEndMs) {
        advanceTrack(runtime.spotify.mode === 'repeat_one' ? 0 : 1, null, true);
    }

    const track = runtime.spotify.tracks[runtime.spotify.currentIndex];
    if (!track) return null;

    return {
        index: runtime.spotify.currentIndex,
        total: runtime.spotify.tracks.length,
        title: track.title,
        artist: track.artist,
        trackId: track.trackId,
        imageId: track.imageId || '',
        duration: track.duration || 180000,
        start: trackStartMs,
        end: trackEndMs,
        remaining: Math.max(0, trackEndMs - now)
    };
}

function scheduleNextTrack() {
    if (spotifyTrackTimer) {
        clearTimeout(spotifyTrackTimer);
        spotifyTrackTimer = null;
    }
    if (!discordConnected || !discordWs || discordWs.readyState !== WebSocket.OPEN) return;
    const current = getCurrentSpotifyTrack();
    if (!current || !runtime.discord.enabled || !runtime.discord.spotifyEnabled) return;

    const delay = Math.max(1000, current.remaining + 400);
    spotifyTrackTimer = setTimeout(() => {
        if (runtime.spotify.mode === 'repeat_one') {
            advanceTrack(0, null, false, true);
        } else {
            advanceTrack(1, null, false, true);
        }
        sendCleanActivity();
        scheduleNextTrack();
    }, delay);
}

function sendCleanActivity() {
    if (!discordConnected || !discordWs || discordWs.readyState !== WebSocket.OPEN) return;

    const activities = [];

    if (runtime.discord.enabled) {
        if (runtime.discord.gameEnabled && runtime.discord.game.name) {
            const gameAct = {
                name: runtime.discord.game.name,
                type: 0,
                timestamps: {
                    start: runtime.discord.startTime
                }
            };
            if (runtime.discord.game.application_id) {
                gameAct.application_id = String(runtime.discord.game.application_id).trim();
            }
            if (runtime.discord.game.details && runtime.discord.game.details.trim()) {
                gameAct.details = runtime.discord.game.details.trim();
            }
            if (runtime.discord.game.state && runtime.discord.game.state.trim()) {
                gameAct.state = runtime.discord.game.state.trim();
            }
            activities.push(gameAct);
        }

        if (runtime.discord.spotifyEnabled) {
            const currentTrack = getCurrentSpotifyTrack();
            if (currentTrack) {
                const spotifyAct = {
                    name: 'Spotify',
                    type: 2,
                    id: 'spotify:1',
                    sync_id: currentTrack.trackId || 'spotify_track',
                    details: currentTrack.title,
                    state: currentTrack.artist,
                    timestamps: {
                        start: currentTrack.start,
                        end: currentTrack.end
                    },
                    party: {
                        id: `spotify:${discordUserId || '939921598801125426'}`
                    },
                    flags: 48
                };
                if (currentTrack.imageId) {
                    spotifyAct.assets = {
                        large_image: `spotify:${currentTrack.imageId}`,
                        large_text: currentTrack.title
                    };
                }
                activities.push(spotifyAct);
            }
        }
    }

    const payload = {
        op: 3,
        d: {
            since: 0,
            activities,
            status: runtime.discord.status || 'online',
            afk: runtime.discord.status === 'idle'
        }
    };

    discordWs.send(JSON.stringify(payload));
}

function stopDiscordConnection() {
    discordAttemptId += 1;
    if (heartbeatJitterTimer) { clearTimeout(heartbeatJitterTimer); heartbeatJitterTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
    if (discordReconnectTimer) { clearTimeout(discordReconnectTimer); discordReconnectTimer = null; }
    if (spotifyTrackTimer) { clearTimeout(spotifyTrackTimer); spotifyTrackTimer = null; }
    lastSeq = null;

    const prevWs = discordWs;
    discordWs = null;
    discordConnected = false;
    if (prevWs) {
        try { prevWs.close(1000, 'Restarting session'); } catch {}
    }
}

async function startDiscordPresence() {
    stopDiscordConnection();
    const attemptId = discordAttemptId;

    const token = getActiveDiscordToken();
    if (!token) {
        lastDiscordError = 'DISCORD_TOKEN не задан.';
        console.log('[Discord] No DISCORD_TOKEN set. Skipping Discord presence.');
        return;
    }

    discordAuthFailed = false;
    lastDiscordError = null;
    console.log('[Discord] Connecting to Discord Gateway...');

    const clientBuildNumber = await getDiscordClientBuildNumber();
    if (attemptId !== discordAttemptId) return;

    const gatewayUrl = (process.env.DISCORD_GATEWAY_URL || `wss://gateway.discord.gg/?encoding=json&v=${DISCORD_GATEWAY_VERSION}`).trim();
    const wsOptions = {
        headers: {
            Origin: 'https://discord.com',
            'User-Agent': DISCORD_CHROME_UA,
            'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7'
        }
    };

    let ws;
    try {
        try {
            ws = new WebSocket(gatewayUrl, wsOptions);
        } catch {
            ws = new WebSocket(gatewayUrl);
        }
        discordWs = ws;
    } catch (err) {
        lastDiscordError = err.message;
        console.error('[Discord] Failed to create WebSocket:', err.message);
        discordReconnectTimer = setTimeout(startDiscordPresence, 30000);
        return;
    }

    ws.onopen = () => {
        if (discordWs !== ws) return;
        console.log('[Discord] Gateway WebSocket connection established.');
    };

    ws.onmessage = (event) => {
        if (discordWs !== ws) return;
        try {
            const data = JSON.parse(event.data);
            if (data.s !== null && data.s !== undefined) lastSeq = data.s;

            if (data.op === 1) {
                if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ op: 1, d: lastSeq }));
                }
                return;
            }

            if (data.op === 11) {
                if (discordConnected && lastReadyAt > 0 && Date.now() - lastReadyAt > 15000) {
                    consecutive4003 = 0;
                }
                return;
            }

            if (data.op === 10) {
                const interval = data.d.heartbeat_interval;
                console.log(`[Discord] Received Hello. Heartbeat interval: ${interval}ms (build ${clientBuildNumber})`);

                const sendHeartbeat = () => {
                    if (discordWs === ws && ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ op: 1, d: lastSeq }));
                    }
                };

                if (heartbeatJitterTimer) clearTimeout(heartbeatJitterTimer);
                if (heartbeatTimer) clearInterval(heartbeatTimer);
                const firstDelay = Math.max(1000, Math.floor(interval * (0.25 + Math.random() * 0.5)));
                heartbeatJitterTimer = setTimeout(() => {
                    heartbeatJitterTimer = null;
                    sendHeartbeat();
                    if (discordWs === ws && ws.readyState === WebSocket.OPEN) {
                        heartbeatTimer = setInterval(sendHeartbeat, interval);
                    }
                }, firstDelay);

                ws.send(JSON.stringify({
                    op: 2,
                    d: {
                        token,
                        capabilities: 1767421,
                        properties: {
                            os: 'Windows',
                            browser: 'Chrome',
                            device: '',
                            system_locale: 'ru-RU',
                            has_client_mods: false,
                            browser_user_agent: DISCORD_CHROME_UA,
                            browser_version: DISCORD_CHROME_VERSION,
                            os_version: '10',
                            referrer: '',
                            referring_domain: '',
                            referrer_current: '',
                            referring_domain_current: '',
                            release_channel: 'stable',
                            client_build_number: clientBuildNumber,
                            client_event_source: null,
                            client_launch_id: discordLaunchId
                        },
                        presence: {
                            status: runtime.discord.status || 'online',
                            since: 0,
                            afk: runtime.discord.status === 'idle',
                            activities: []
                        },
                        compress: false,
                        client_state: {
                            guild_versions: {}
                        }
                    }
                }));
            }

            if (data.t === 'READY') {
                lastReadyAt = Date.now();
                discordConnected = true;
                discordAuthFailed = false;
                lastDiscordError = null;
                discordUserId = data.d.user.id;
                discordUser = `${data.d.user.username}#${data.d.user.discriminator || '0'}`;
                console.log(`[Discord] >>> AUTHENTICATED! User: ${discordUser} (ID: ${discordUserId})`);

                setTimeout(() => {
                    if (discordWs !== ws) return;
                    sendCleanActivity();
                    scheduleNextTrack();
                }, 800);

                if (keepAliveTimer) clearInterval(keepAliveTimer);
                keepAliveTimer = setInterval(() => {
                    if (discordWs === ws) {
                        if (Date.now() - lastReadyAt > 30000) consecutive4003 = 0;
                        sendCleanActivity();
                    }
                }, 5 * 60 * 1000);
            }

            if (data.op === 9 || data.op === 7) {
                console.warn(`[Discord] Gateway requested reconnect (Op ${data.op}).`);
                ws.close();
            }
        } catch (e) {
            console.error('[Discord] Error parsing gateway message:', e.message);
        }
    };

    ws.onerror = (err) => {
        if (discordWs !== ws) return;
        console.error('[Discord] Gateway error:', err.message || 'WebSocket error');
    };

    ws.onclose = (event) => {
        if (discordWs !== ws) return;
        discordConnected = false;
        if (heartbeatJitterTimer) { clearTimeout(heartbeatJitterTimer); heartbeatJitterTimer = null; }
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
        if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
        if (spotifyTrackTimer) { clearTimeout(spotifyTrackTimer); spotifyTrackTimer = null; }

        if (event.code === 4004) {
            consecutive4003 = 0;
            discordAuthFailed = true;
            lastDiscordError = 'Ошибка 4004: Токен Discord отклонён (Authentication failed). Обновите токен в панели.';
            console.error(`[Discord] ${lastDiscordError} Авто-переподключение остановлено до замены токена.`);
            return;
        }

        if (event.code === 4003) {
            consecutive4003 += 1;
            const quickRevoke = lastReadyAt > 0 && (Date.now() - lastReadyAt < 10000);
            if (consecutive4003 >= 3) {
                discordAuthFailed = true;
                lastDiscordError = 'Код 4003: Discord отклонил облачную сессию (IP/регион). Используйте токен из окна Инкогнито браузера (желательно через US VPN) и вставьте новый токен.';
                console.error(`[Discord] ${lastDiscordError} Авто-переподключение остановлено.`);
                return;
            }
            lastDiscordError = quickRevoke
                ? 'Код 4003 сразу после входа: Discord сбросил сессию. Проверка через 15с...'
                : `Отключено (код 4003: ${event.reason || 'Not authenticated.'})`;
            console.warn(`[Discord] Connection closed (code: 4003, quickRevoke: ${quickRevoke}, attempt: ${consecutive4003}). Reconnecting in 15s...`);
            discordReconnectTimer = setTimeout(startDiscordPresence, 15000);
            return;
        }

        consecutive4003 = 0;
        lastDiscordError = `Отключено (код ${event.code}: ${event.reason || 'сетевой разрыв'})`;
        console.warn(`[Discord] Connection closed (code: ${event.code}, reason: ${event.reason || 'None'}). Reconnecting in 15s...`);
        discordReconnectTimer = setTimeout(startDiscordPresence, 15000);
    };
}

// Deferred boot sequence: hydrates remote Gist/Upstash state before launching clients

// --- 4. STEAM CLIENT INITIALIZATION ---
const client = new SteamUser();
let steamGuardCallback = null;
let currentRefreshToken = STEAM_REFRESH_TOKEN || null;
let lastSteamError = null;
let lastLoginUsedRefreshToken = false;
let reconnectTimer = null;
let resumeBoosterTimer = null;

function getPersonaEnum(name) {
    switch (name) {
        case 'invisible': return SteamUser.EPersonaState.Invisible;
        case 'away': return SteamUser.EPersonaState.Away;
        case 'busy': return SteamUser.EPersonaState.Busy;
        case 'online':
        default:
            return SteamUser.EPersonaState.Online;
    }
}

let rl = null;
if (process.stdin.isTTY || !process.env.RENDER) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
}

function promptForCode(message, callback) {
    steamGuardCallback = callback;
    console.log(message);
    console.log('[SteamGuard] Enter code via Web Panel -> Steam tab.');

    if (rl) {
        rl.question('[SteamGuard] Code > ', (input) => {
            if (steamGuardCallback) {
                const cb = steamGuardCallback;
                steamGuardCallback = null;
                const cleanInput = input.trim().toUpperCase();
                cb(cleanInput);
            }
        });
    }
}

function startBooster() {
    if (!client.steamID) return;
    client.setPersona(getPersonaEnum(runtime.steam.persona));

    if (!runtime.steam.enabled) {
        console.log('[Steam] Booster is paused by user.');
        client.gamesPlayed([]);
        return;
    }
    if (client._playingBlocked) {
        console.warn('[Steam] Account is currently playing on PC. Booster waiting for PC session to end.');
        return;
    }
    if (!runtime.steam.appIds.length) {
        client.gamesPlayed([]);
        return;
    }
    console.log(`[Steam] Activating booster for games: [${runtime.steam.appIds.join(', ')}] (${runtime.steam.persona})...`);
    client.gamesPlayed(runtime.steam.appIds, false);
}

function scheduleReconnect(delayMs) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!client.steamID) login();
    }, delayMs);
}

function login() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (client.steamID) {
        console.log('[Steam] Already logged in.');
        return;
    }
    steamGuardCallback = null;

    if (currentRefreshToken) {
        console.log('[Steam] Logging in with persistent STEAM_REFRESH_TOKEN...');
        lastLoginUsedRefreshToken = true;
        client.logOn({ refreshToken: currentRefreshToken.trim() });
        return;
    }

    lastLoginUsedRefreshToken = false;
    if (!STEAM_ACCOUNT_NAME || !STEAM_PASSWORD) {
        lastSteamError = 'STEAM_ACCOUNT_NAME или STEAM_PASSWORD не заданы в Render Environment';
        console.error(`[Steam] ${lastSteamError}`);
        return;
    }

    console.log(`[Steam] Attempting login for account "${STEAM_ACCOUNT_NAME}"...`);
    const logOnDetails = {
        accountName: STEAM_ACCOUNT_NAME,
        password: STEAM_PASSWORD
    };

    if (STEAM_SHARED_SECRET) {
        try {
            logOnDetails.twoFactorCode = SteamTotp.getAuthCode(STEAM_SHARED_SECRET.trim());
            console.log('[Steam] Generated 2FA code from STEAM_SHARED_SECRET.');
        } catch (err) {
            console.error('[Steam] Failed to generate 2FA code:', err.message);
        }
    }

    client.logOn(logOnDetails);
}

// Keep token strictly out of public logs; accessible via authenticated endpoint
client.on('refreshToken', (token) => {
    currentRefreshToken = token;
    console.log('[Steam] Fresh permanent STEAM_REFRESH_TOKEN received and stored in memory (view via Web Panel).');
});

client.on('loggedOn', async () => {
    lastSteamError = null;
    const steamId = client.steamID ? client.steamID.getSteamID64() : 'Unknown';
    console.log(`[Steam] Logged in successfully! SteamID: ${steamId}`);

    if (runtime.steam.appIds.length > 0) {
        try {
            const licenseRes = await client.requestFreeLicense(runtime.steam.appIds);
            if (licenseRes?.grantedAppIds?.length) {
                console.log(`[Steam] Free license granted for App IDs: [${licenseRes.grantedAppIds.join(', ')}]`);
            }
        } catch (err) {
            console.log(`[Steam] License notice: ${err.message || 'Checked'}`);
        }
    }

    startBooster();
});

client.on('steamGuard', (domain, callback, lastCodeWrong) => {
    if (lastCodeWrong) {
        lastSteamError = 'Предыдущий код Steam Guard неверный или истёк';
        console.error('[SteamGuard] Previous Steam Guard code was incorrect or expired.');
    }

    if (STEAM_SHARED_SECRET) {
        try {
            const totpCode = SteamTotp.getAuthCode(STEAM_SHARED_SECRET.trim());
            return callback(totpCode);
        } catch (err) {
            console.error('[SteamGuard] Failed auto-2FA:', err.message);
        }
    }

    const typeDesc = domain ? `Email (${domain})` : 'Steam Mobile Authenticator / 2FA';
    promptForCode(`[SteamGuard] Steam Guard code required for ${typeDesc}.`, callback);
});

client.on('appLaunched', (appid) => {
    console.log(`[Steam] >>> Running game: ${runtime.steam.appNames[appid] || appid} (${appid})`);
});

client.on('appQuit', (appid) => {
    console.log(`[Steam] <<< Stopped game: ${runtime.steam.appNames[appid] || appid} (${appid})`);
});

client.on('playingState', (blocked, playingApp) => {
    console.log(`[Steam] Playing state: blocked=${blocked}, playingApp=${playingApp}`);
    if (resumeBoosterTimer) { clearTimeout(resumeBoosterTimer); resumeBoosterTimer = null; }

    if (blocked) {
        console.warn(`[Steam] Account is playing (${playingApp}) on PC. Immediately pausing cloud booster.`);
        client.gamesPlayed([]);
    } else if (runtime.steam.enabled) {
        console.log('[Steam] PC game session ended. Resuming booster in 30 seconds...');
        resumeBoosterTimer = setTimeout(() => {
            if (!client._playingBlocked && client.steamID && runtime.steam.enabled) {
                startBooster();
            }
        }, 30000);
    }
});

setInterval(() => {
    if (client.steamID && !client._playingBlocked && runtime.steam.enabled && runtime.steam.appIds.length > 0) {
        console.log(`[Steam:KeepAlive] Reaffirming [${runtime.steam.appIds.join(', ')}]...`);
        client.gamesPlayed(runtime.steam.appIds, false);
    }
}, 20 * 60 * 1000);

client.on('error', (err) => {
    lastSteamError = err.message || String(err);
    console.error('[Steam] Error:', lastSteamError, err.eresult ? `(eResult: ${err.eresult})` : '');

    if (err.eresult === SteamUser.EResult.LoggedInElsewhere || err.eresult === SteamUser.EResult.LogonSessionReplaced) {
        console.warn('[Steam] Logged in elsewhere. Keeping refresh token and retrying in 2m...');
        scheduleReconnect(2 * 60 * 1000);
        return;
    }

    if (err.eresult === SteamUser.EResult.RateLimitExceeded) {
        console.warn('[Steam] Rate limit exceeded. Waiting 30m...');
        scheduleReconnect(30 * 60 * 1000);
        return;
    }

    const tokenInvalidErrors = new Set([
        SteamUser.EResult.InvalidPassword,
        SteamUser.EResult.AccessDenied,
        SteamUser.EResult.Expired,
        SteamUser.EResult.AccountLogonDenied,
        SteamUser.EResult.InvalidLoginAuthCode,
        SteamUser.EResult.TwoFactorCodeMismatch
    ]);

    if (lastLoginUsedRefreshToken && tokenInvalidErrors.has(err.eresult)) {
        console.warn('[Steam] Refresh token rejected. Falling back to password login...');
        currentRefreshToken = null;
        lastLoginUsedRefreshToken = false;
        scheduleReconnect(3000);
        return;
    }

    if (err.eresult === SteamUser.EResult.InvalidPassword) {
        scheduleReconnect(5 * 60 * 1000);
    } else if (!client.steamID) {
        scheduleReconnect(30000);
    }
});

client.on('disconnected', (eresult, msg) => {
    console.warn(`[Steam] Disconnected (eResult: ${eresult}, ${msg || 'None'}). Reconnecting in 30s...`);
    scheduleReconnect(30000);
});

async function bootstrapServices() {
    const remoteBackend = store.getRemoteBackendName();
    if (!savedDiskConfig && remoteBackend) {
        try {
            const remoteCfg = await store.loadRemoteConfig();
            if (remoteCfg) {
                applyNonSecretConfig(remoteCfg);
                syncInitialTrackTiming();
                configSource = remoteBackend;
                lastRemoteSyncAt = Date.now();
                lastRemoteError = null;
                persistConfig({ fromTrackAdvance: true });
                console.log(`[Store:Remote] Restored saved Steam/Spotify/Discord settings from ${remoteBackend}.`);
            }
        } catch (err) {
            lastRemoteError = err.message;
            console.warn(`[Store:Remote] Could not load from ${remoteBackend}: ${err.message}`);
        }
    }

    startDiscordPresence();
    login();

    if (!runtime.spotify.customQueue && runtime.spotify.playlistId) {
        try {
            const col = await spotifyLib.loadSpotifyCollection('playlist', runtime.spotify.playlistId);
            if (!runtime.spotify.customQueue && col.tracks.length > 0) {
                runtime.spotify.tracks = col.tracks;
                runtime.spotify.playlistName = col.name || runtime.spotify.playlistName;
                syncInitialTrackTiming();
                console.log(`[Spotify:Cloud] Loaded ${col.tracks.length} tracks from playlist ${runtime.spotify.playlistId} ("${col.name}").`);
                sendCleanActivity();
                scheduleNextTrack();
            }
        } catch (err) {
            console.warn(`[Spotify:Cloud] Using fallback tracks.json (${err.message}).`);
        }
    }
}

bootstrapServices();

// --- 5. EXPRESS SERVER & REST CONTROL API ---
const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

function buildPublicStatus() {
    const isLoggedOn = Boolean(client && client.steamID);
    return {
        ok: true,
        steam: {
            loggedIn: isLoggedOn,
            enabled: runtime.steam.enabled,
            steamID: isLoggedOn ? client.steamID.getSteamID64() : null,
            personaState: isLoggedOn ? client.personaState : null,
            boostingApps: client._playingAppIds || [],
            playingBlocked: Boolean(client._playingBlocked),
            hasRefreshToken: Boolean(currentRefreshToken),
            lastError: lastSteamError
        },
        discord: {
            connected: discordConnected,
            authFailed: discordAuthFailed,
            user: discordUser,
            currentGame: runtime.discord.gameEnabled ? runtime.discord.game.name : null,
            spotify: runtime.discord.spotifyEnabled ? getCurrentSpotifyTrack() : null,
            lastError: lastDiscordError
        },
        uptimeSeconds: Math.floor(process.uptime()),
        awaitingSteamGuard: Boolean(steamGuardCallback)
    };
}

function buildAdminState() {
    const isLoggedOn = Boolean(client && client.steamID);
    const activeToken = getActiveDiscordToken();
    return {
        ok: true,
        now: Date.now(),
        uptimeSeconds: Math.floor(process.uptime()),
        awaitingSteamGuard: Boolean(steamGuardCallback),
        persistence: {
            source: configSource,
            remoteBackend: store.getRemoteBackendName(),
            hasEnvBackup: Boolean(process.env.CLOUDDECK_CONFIG_B64),
            lastRemoteSyncAt,
            lastRemoteError
        },
        discord: {
            connected: discordConnected,
            authFailed: discordAuthFailed,
            lastError: lastDiscordError,
            user: discordUser,
            userId: discordUserId,
            enabled: runtime.discord.enabled,
            gameEnabled: runtime.discord.gameEnabled,
            spotifyEnabled: runtime.discord.spotifyEnabled,
            status: runtime.discord.status,
            game: runtime.discord.game,
            startTime: runtime.discord.startTime,
            tokenMasked: maskSecret(activeToken),
            hasToken: Boolean(activeToken),
            presets: DISCORD_GAME_PRESETS
        },
        spotify: {
            playlistId: runtime.spotify.playlistId,
            playlistName: runtime.spotify.playlistName,
            mode: runtime.spotify.mode,
            currentTrack: getCurrentSpotifyTrack(),
            tracks: runtime.spotify.tracks
        },
        steam: {
            accountName: STEAM_ACCOUNT_NAME || '',
            loggedIn: isLoggedOn,
            enabled: runtime.steam.enabled,
            persona: runtime.steam.persona,
            steamID: isLoggedOn ? client.steamID.getSteamID64() : null,
            boostingApps: client._playingAppIds || [],
            playingBlocked: Boolean(client._playingBlocked),
            hasRefreshToken: Boolean(currentRefreshToken),
            lastError: lastSteamError,
            appIds: runtime.steam.appIds,
            appNames: runtime.steam.appNames,
            presets: Object.entries(KNOWN_STEAM_GAMES).map(([id, name]) => ({ id: Number(id), name }))
        }
    };
}

// Serve Web Dashboard at / (always returns HTTP 200 OK for Keep-Alive monitors)
app.get('/', (req, res) => {
    res.status(200).sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// Safe public status telemetry (no tokens/secrets)
app.get('/status', (req, res) => {
    res.json(buildPublicStatus());
});

// --- AUTH ROUTES ---
app.get('/api/auth/me', (req, res) => {
    res.json({
        ok: true,
        authenticated: auth.isAuthenticated(req),
        passwordConfigured: Boolean(auth.getExpectedPassword())
    });
});

app.post('/api/auth/login', (req, res) => {
    if (!auth.getExpectedPassword()) {
        return res.status(500).json({
            ok: false,
            error: 'На сервере не задан пароль (PANEL_PASSWORD или STEAM_PASSWORD).'
        });
    }
    const { password } = req.body || {};
    if (!auth.verifyPassword(password)) {
        return res.status(401).json({ ok: false, error: 'Неверный пароль панели.' });
    }
    const token = auth.signSessionToken();
    auth.setSessionCookie(req, res, token);
    res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => {
    auth.clearSessionCookie(res);
    res.json({ ok: true });
});

// --- PROTECTED PANEL API ---
app.get('/api/state', auth.requireAuth, (req, res) => {
    res.json(buildAdminState());
});

app.get('/api/logs', auth.requireAuth, (req, res) => {
    res.json({ ok: true, logs: recentLogs });
});

app.post('/api/logs/clear', auth.requireAuth, (req, res) => {
    recentLogs.length = 0;
    console.log('[System] Log buffer cleared via Web Panel.');
    res.json({ ok: true, logs: recentLogs });
});

// --- DISCORD API ---
function computeDiscordStartTime(rawHours, rawMinutes, rawSeconds) {
    const hours = Math.max(0, Number(rawHours) || 0);
    const minutes = Math.max(0, Number(rawMinutes) || 0);
    const seconds = Math.max(0, Number(rawSeconds) || 0);
    const totalMs = Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
    // Discord ignores falsy 0 or negative timestamps; clamp to 1s after Unix epoch (~499k hours max).
    const startTime = Math.max(1000, Date.now() - totalMs);
    return { hours, minutes, seconds, startTime };
}

app.post('/api/discord/timer', auth.requireAuth, (req, res) => {
    const { hours, minutes, seconds, startTime } = computeDiscordStartTime(
        req.body?.hours,
        req.body?.minutes,
        req.body?.seconds
    );

    runtime.discord.startTime = startTime;
    persistConfig();
    sendCleanActivity();
    console.log(`[Discord:Panel] Game timer set to ${hours}h ${minutes}m ${seconds}s.`);
    res.json({ ok: true, startTime: runtime.discord.startTime, state: buildAdminState() });
});

app.post('/api/discord/settings', auth.requireAuth, (req, res) => {
    const body = req.body || {};
    if (typeof body.enabled === 'boolean') runtime.discord.enabled = body.enabled;
    if (typeof body.gameEnabled === 'boolean') runtime.discord.gameEnabled = body.gameEnabled;
    if (typeof body.spotifyEnabled === 'boolean') runtime.discord.spotifyEnabled = body.spotifyEnabled;
    if (['online', 'idle', 'dnd', 'invisible'].includes(body.status)) {
        runtime.discord.status = body.status;
    }
    if (body.game && typeof body.game === 'object') {
        if (typeof body.game.name === 'string' && body.game.name.trim()) {
            runtime.discord.game.name = body.game.name.trim().slice(0, 128);
        }
        if (body.game.application_id !== undefined) {
            runtime.discord.game.application_id = String(body.game.application_id || '').trim();
        }
        if (body.game.details !== undefined) {
            runtime.discord.game.details = String(body.game.details || '').trim().slice(0, 128);
        }
        if (body.game.state !== undefined) {
            runtime.discord.game.state = String(body.game.state || '').trim().slice(0, 128);
        }
    }

    persistConfig();
    sendCleanActivity();
    scheduleNextTrack();
    console.log(`[Discord:Panel] Settings updated (game="${runtime.discord.game.name}", spotify=${runtime.discord.spotifyEnabled}, status=${runtime.discord.status}).`);
    res.json({ ok: true, state: buildAdminState() });
});

app.post('/api/discord/token', auth.requireAuth, (req, res) => {
    const token = String(req.body?.token || '').trim().replace(/^"|"$/g, '');
    if (!token || token.length < 20) {
        return res.status(400).json({ ok: false, error: 'Некорректный формат токена Discord.' });
    }
    runtime.discord.tokenOverride = token;
    runtime.discord.envTokenHash = hashValue(ENV_DISCORD_TOKEN);
    consecutive4003 = 0;
    persistConfig();
    console.log(`[Discord:Panel] Hot-swapped Discord token (${maskSecret(token)}). Reconnecting...`);
    startDiscordPresence();
    res.json({ ok: true, state: buildAdminState() });
});

app.post('/api/discord/reconnect', auth.requireAuth, (req, res) => {
    consecutive4003 = 0;
    console.log('[Discord:Panel] Manual reconnect requested.');
    startDiscordPresence();
    res.json({ ok: true, state: buildAdminState() });
});

let cachedDiscordApps = null;
let cachedDiscordAppsAt = 0;

app.get('/api/discord/search-games', auth.requireAuth, async (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    if (!q || q.length < 2) {
        return res.json({ ok: true, items: DISCORD_GAME_PRESETS });
    }
    try {
        if (!cachedDiscordApps || Date.now() - cachedDiscordAppsAt > 3600 * 1000) {
            const r = await fetch('https://discord.com/api/v10/applications/detectable', {
                signal: AbortSignal.timeout(10000)
            });
            if (r.ok) {
                cachedDiscordApps = await r.json();
                cachedDiscordAppsAt = Date.now();
            }
        }
        const list = Array.isArray(cachedDiscordApps) ? cachedDiscordApps : DISCORD_GAME_PRESETS;
        const exact = [];
        const partial = [];
        for (const item of list) {
            const name = String(item.name || '').toLowerCase();
            if (!name.includes(q)) continue;
            const entry = {
                name: item.name,
                application_id: item.id || item.application_id,
                icon: item.icon || null
            };
            if (name === q || name.startsWith(q)) exact.push(entry);
            else partial.push(entry);
        }
        res.json({ ok: true, items: [...exact, ...partial].slice(0, 20) });
    } catch {
        res.json({
            ok: true,
            items: DISCORD_GAME_PRESETS.filter((g) => g.name.toLowerCase().includes(q))
        });
    }
});

// --- SPOTIFY API ---
app.post('/api/spotify/load', auth.requireAuth, async (req, res) => {
    const input = String(req.body?.url || req.body?.id || '').trim();
    const parsed = spotifyLib.parseSpotifyUrl(input);
    if (!parsed) {
        return res.status(400).json({
            ok: false,
            error: 'Вставьте корректную ссылку Spotify (плейлист, альбом или трек).'
        });
    }

    try {
        if (parsed.kind === 'track') {
            const track = await spotifyLib.fetchSingleTrack(parsed.id);
            runtime.spotify.tracks = [track];
            runtime.spotify.playlistId = parsed.id;
            runtime.spotify.playlistName = track.title;
            runtime.spotify.customQueue = true;
            advanceTrack(0, 0);
        } else {
            const collection = await spotifyLib.loadSpotifyCollection(parsed.kind, parsed.id);
            runtime.spotify.tracks = collection.tracks;
            runtime.spotify.playlistId = parsed.id;
            runtime.spotify.playlistName = collection.name;
            runtime.spotify.customQueue = true;
            advanceTrack(0, 0);
        }

        sendCleanActivity();
        scheduleNextTrack();
        console.log(`[Spotify:Panel] Loaded ${runtime.spotify.tracks.length} tracks from ${parsed.kind} ${parsed.id}.`);
        res.json({ ok: true, state: buildAdminState() });
    } catch (err) {
        console.warn(`[Spotify:Panel] Import failed: ${err.message}`);
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.post('/api/spotify/control', auth.requireAuth, (req, res) => {
    const { action, index, mode } = req.body || {};
    if (action === 'next') {
        advanceTrack(1);
    } else if (action === 'prev') {
        advanceTrack(-1);
    } else if (action === 'play' && Number.isInteger(Number(index))) {
        advanceTrack(0, Number(index));
    } else if (action === 'mode' && ['sequence', 'shuffle', 'repeat_one'].includes(mode)) {
        runtime.spotify.mode = mode;
        persistConfig();
    } else {
        return res.status(400).json({ ok: false, error: 'Неизвестная команда управления Spotify.' });
    }

    sendCleanActivity();
    scheduleNextTrack();
    res.json({ ok: true, state: buildAdminState() });
});

app.post('/api/spotify/tracks/add', auth.requireAuth, async (req, res) => {
    const body = req.body || {};
    let newTrack = null;

    try {
        if (body.url && String(body.url).trim()) {
            const parsed = spotifyLib.parseSpotifyUrl(body.url);
            if (!parsed || parsed.kind !== 'track') {
                return res.status(400).json({
                    ok: false,
                    error: 'Для добавления одной песни нужна ссылка формата open.spotify.com/track/...'
                });
            }
            newTrack = await spotifyLib.fetchSingleTrack(parsed.id);
        } else {
            const title = String(body.title || '').trim();
            const artist = String(body.artist || '').trim();
            const durationSec = Math.max(10, Math.min(3600, Number(body.durationSec) || 180));
            if (!title) {
                return res.status(400).json({ ok: false, error: 'Укажите название трека.' });
            }
            newTrack = {
                title: title.slice(0, 128),
                artist: (artist || 'Artist').slice(0, 128),
                trackId: String(body.trackId || '').trim(),
                duration: durationSec * 1000,
                imageId: String(body.imageId || '').trim()
            };
        }

        runtime.spotify.tracks.push(newTrack);
        runtime.spotify.customQueue = true;
        if (runtime.spotify.tracks.length === 1 || body.playNow) {
            advanceTrack(0, runtime.spotify.tracks.length - 1);
            sendCleanActivity();
            scheduleNextTrack();
        } else {
            persistConfig();
        }

        console.log(`[Spotify:Panel] Added track "${newTrack.title}" - "${newTrack.artist}".`);
        res.json({ ok: true, track: newTrack, state: buildAdminState() });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.post('/api/spotify/tracks/remove', auth.requireAuth, (req, res) => {
    const index = Number(req.body?.index);
    if (!Number.isInteger(index) || index < 0 || index >= runtime.spotify.tracks.length) {
        return res.status(400).json({ ok: false, error: 'Некорректный индекс трека.' });
    }

    const wasCurrent = index === runtime.spotify.currentIndex;
    const [removed] = runtime.spotify.tracks.splice(index, 1);
    runtime.spotify.customQueue = true;

    if (runtime.spotify.tracks.length === 0) {
        runtime.spotify.currentIndex = 0;
        sendCleanActivity();
        scheduleNextTrack();
    } else if (wasCurrent) {
        clampTrackIndex();
        advanceTrack(0, runtime.spotify.currentIndex);
        sendCleanActivity();
        scheduleNextTrack();
    } else if (index < runtime.spotify.currentIndex) {
        runtime.spotify.currentIndex -= 1;
        persistConfig();
    } else {
        persistConfig();
    }

    console.log(`[Spotify:Panel] Removed track "${removed?.title || index}".`);
    res.json({ ok: true, state: buildAdminState() });
});

app.post('/api/spotify/tracks/move', auth.requireAuth, (req, res) => {
    const from = Number(req.body?.from);
    const to = Number(req.body?.to);
    const len = runtime.spotify.tracks.length;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= len || to < 0 || to >= len) {
        return res.status(400).json({ ok: false, error: 'Некорректные позиции перемещения.' });
    }

    const currentTrackObj = runtime.spotify.tracks[runtime.spotify.currentIndex];
    const [moved] = runtime.spotify.tracks.splice(from, 1);
    runtime.spotify.tracks.splice(to, 0, moved);
    runtime.spotify.currentIndex = Math.max(0, runtime.spotify.tracks.indexOf(currentTrackObj));
    runtime.spotify.customQueue = true;
    persistConfig();
    res.json({ ok: true, state: buildAdminState() });
});

// --- STEAM API ---
async function resolveMissingSteamNames(ids) {
    const missing = ids.filter((id) => !runtime.steam.appNames[id]);
    for (const id of missing.slice(0, 8)) {
        try {
            const r = await fetch(`https://store.steampowered.com/api/appdetails?appids=${id}&filters=basic`, {
                signal: AbortSignal.timeout(6000)
            });
            if (r.ok) {
                const json = await r.json();
                const name = json?.[String(id)]?.data?.name;
                if (name) runtime.steam.appNames[id] = name;
            }
        } catch {}
    }
}

app.get('/api/steam/search', auth.requireAuth, async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
        const list = Object.entries(KNOWN_STEAM_GAMES).map(([id, name]) => ({ id: Number(id), name }));
        return res.json({ ok: true, items: list });
    }
    try {
        const r = await fetch(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&l=english&cc=US`, {
            signal: AbortSignal.timeout(8000)
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = await r.json();
        const items = (data.items || []).slice(0, 12).map((item) => ({
            id: item.id,
            name: item.name,
            tiny_image: item.tiny_image
        }));
        res.json({ ok: true, items });
    } catch {
        const ql = q.toLowerCase();
        const local = Object.entries(runtime.steam.appNames)
            .filter(([id, name]) => name.toLowerCase().includes(ql) || id.includes(ql))
            .map(([id, name]) => ({ id: Number(id), name }));
        res.json({ ok: true, items: local });
    }
});

app.post('/api/steam/apps', auth.requireAuth, async (req, res) => {
    const rawIds = Array.isArray(req.body?.appIds)
        ? req.body.appIds
        : String(req.body?.appIds || '').split(',');

    const cleaned = [...new Set(
        rawIds.map((x) => parseInt(String(x).trim(), 10)).filter((n) => Number.isInteger(n) && n > 0)
    )].slice(0, 32);

    if (req.body?.appNames && typeof req.body.appNames === 'object') {
        for (const [k, v] of Object.entries(req.body.appNames)) {
            if (typeof v === 'string' && v.trim()) {
                runtime.steam.appNames[String(k)] = v.trim();
            }
        }
    }

    await resolveMissingSteamNames(cleaned);
    runtime.steam.appIds = cleaned;
    persistConfig();

    if (client.steamID) {
        if (cleaned.length > 0) {
            try { await client.requestFreeLicense(cleaned); } catch {}
        }
        startBooster();
    }

    console.log(`[Steam:Panel] Updated boost games (${cleaned.length}/32): [${cleaned.join(', ')}]`);
    res.json({ ok: true, state: buildAdminState() });
});

app.post('/api/steam/control', auth.requireAuth, (req, res) => {
    const { action, persona } = req.body || {};

    if (action === 'pause') {
        runtime.steam.enabled = false;
        persistConfig();
        startBooster();
    } else if (action === 'resume') {
        runtime.steam.enabled = true;
        persistConfig();
        startBooster();
    } else if (action === 'persona' && ['online', 'busy', 'away', 'invisible'].includes(persona)) {
        runtime.steam.persona = persona;
        persistConfig();
        if (client.steamID) client.setPersona(getPersonaEnum(persona));
    } else if (action === 'relogin') {
        console.log('[Steam:Panel] Relogin requested.');
        currentRefreshToken = null;
        lastSteamError = null;
        try { if (client.steamID) client.logOff(); } catch {}
        setTimeout(() => login(), 800);
    } else {
        return res.status(400).json({ ok: false, error: 'Неизвестная команда Steam.' });
    }

    res.json({ ok: true, state: buildAdminState() });
});

app.post('/api/steam/guard', auth.requireAuth, (req, res) => {
    const cleanCode = String(req.body?.code || '').trim().toUpperCase();
    if (!cleanCode) {
        return res.status(400).json({ ok: false, error: 'Введите код Steam Guard.' });
    }
    if (!steamGuardCallback) {
        return res.status(400).json({
            ok: false,
            error: 'Бот сейчас не запрашивает код Steam Guard (возможно, уже выполнен вход).'
        });
    }

    const cb = steamGuardCallback;
    steamGuardCallback = null;
    lastSteamError = null;
    cb(cleanCode);
    console.log('[SteamGuard:Panel] Code submitted to Steam.');
    res.json({ ok: true, message: 'Код отправлен в Steam! Проверьте статус через пару секунд.' });
});

app.get('/api/steam/refresh-token', auth.requireAuth, (req, res) => {
    res.json({ ok: true, refreshToken: currentRefreshToken || '' });
});

// --- BACKUP EXPORT / IMPORT ---
app.get('/api/export', auth.requireAuth, (req, res) => {
    const safeExport = buildExportableConfig();
    res.json({
        ok: true,
        config: safeExport,
        envB64: store.encodePortableConfig(safeExport)
    });
});

app.post('/api/import', auth.requireAuth, async (req, res) => {
    const cfg = req.body?.config || req.body;
    if (!cfg || typeof cfg !== 'object') {
        return res.status(400).json({ ok: false, error: 'Некорректный JSON конфигурации.' });
    }

    applyNonSecretConfig(cfg);
    syncInitialTrackTiming();

    if (client.steamID && runtime.steam.appIds.length > 0) {
        try { await client.requestFreeLicense(runtime.steam.appIds); } catch {}
        startBooster();
    }

    persistConfig();
    sendCleanActivity();
    scheduleNextTrack();
    console.log('[System] Imported configuration JSON via Web Panel.');
    res.json({ ok: true, state: buildAdminState() });
});

// --- PROTECTED LEGACY CONVENIENCE ENDPOINTS ---
app.get('/logs', auth.requireAuth, (req, res) => {
    res.type('text/plain').send(recentLogs.join('\n'));
});

app.get('/relogin', auth.requireAuth, (req, res) => {
    currentRefreshToken = null;
    lastSteamError = null;
    login();
    res.send('Cleared refresh token. Attempting login. Check /status and /logs.');
});

app.get('/set-time', auth.requireAuth, (req, res) => {
    const { hours, minutes, seconds, startTime } = computeDiscordStartTime(
        req.query.hours,
        req.query.minutes,
        req.query.seconds
    );
    runtime.discord.startTime = startTime;
    persistConfig();
    sendCleanActivity();
    res.json({ ok: true, message: `Timer set to ${hours}h ${minutes}m ${seconds}s`, startTime: runtime.discord.startTime });
});

app.get('/set-playlist', auth.requireAuth, async (req, res) => {
    const parsed = spotifyLib.parseSpotifyUrl(req.query.id || req.query.url || '');
    if (!parsed) return res.status(400).json({ ok: false, error: 'Invalid playlist URL' });
    try {
        const col = await spotifyLib.loadSpotifyCollection(parsed.kind === 'album' ? 'album' : 'playlist', parsed.id);
        runtime.spotify.tracks = col.tracks;
        runtime.spotify.playlistId = parsed.id;
        runtime.spotify.playlistName = col.name;
        runtime.spotify.customQueue = true;
        advanceTrack(0, 0);
        sendCleanActivity();
        scheduleNextTrack();
        res.json({ ok: true, playlistId: parsed.id, tracksLoaded: col.tracks.length });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.get('/play', auth.requireAuth, (req, res) => {
    if (!client.steamID) return res.status(400).send('Not logged in to Steam yet.');
    if (client._playingBlocked) return res.status(400).send('Playing on PC.');
    runtime.steam.enabled = true;
    persistConfig();
    startBooster();
    return res.send(`Boost triggered for App IDs: [${runtime.steam.appIds.join(', ')}]`);
});

app.get('/guard', auth.requireAuth, (req, res) => {
    const code = req.query.code;
    if (!code) return res.status(400).send('Provide ?code=12345');
    if (!steamGuardCallback) return res.status(400).send('No Steam Guard prompt is currently awaiting a code.');
    const cb = steamGuardCallback;
    steamGuardCallback = null;
    cb(code.trim().toUpperCase());
    return res.status(200).send(`Code received and submitted! Check /status in a few seconds.`);
});

app.listen(PORT, () => {
    console.log(`[HTTP] Express server listening on port ${PORT}`);
});

// --- 6. SELF KEEP-ALIVE ---
const RENDER_EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL || 'https://steam-hourboost.onrender.com';
setInterval(async () => {
    try {
        await fetch(`${RENDER_EXTERNAL_URL}/health`);
    } catch {}
}, 8 * 60 * 1000);
setTimeout(async () => {
    try { await fetch(`${RENDER_EXTERNAL_URL}/health`); } catch {}
}, 30000);