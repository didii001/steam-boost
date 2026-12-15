const express = require('express');
const SteamUser = require('steam-user');
const SteamTotp = require('steam-totp');
const readline = require('readline');

// --- 1. CONFIGURATION & APP IDS ---
const STEAM_ACCOUNT_NAME = process.env.STEAM_ACCOUNT_NAME;
const STEAM_PASSWORD = process.env.STEAM_PASSWORD;
const STEAM_SHARED_SECRET = process.env.STEAM_SHARED_SECRET;
const STEAM_REFRESH_TOKEN = process.env.STEAM_REFRESH_TOKEN;
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;

// Parse App IDs (Wuthering Waves, ZZZ, Endfield, NTE, Punishing: Gray Raven, CS2)
const rawAppIds = process.env.STEAM_APP_IDS || '3513350,4162040,4732690,4508340,4125930,730';
const appIds = rawAppIds
    .split(',')
    .map(id => parseInt(id.trim(), 10))
    .filter(id => !isNaN(id) && id > 0);

if (appIds.length === 0) {
    appIds.push(3513350, 4162040, 4732690, 4508340, 4125930, 730);
}

// --- 2. EXPRESS HTTP SERVER (Keep-Alive, Monitoring & Controls) ---
const app = express();
const PORT = process.env.PORT || 3000;

// In-memory rolling log buffer for easy diagnostics via /logs
const recentLogs = [];
const originalLog = console.log;
const originalWarn = console.warn;
const originalError = console.error;

function pushLog(level, args) {
    const time = new Date().toISOString().substring(11, 19);
    const msg = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
    recentLogs.push(`[${time}] [${level}] ${msg}`);
    if (recentLogs.length > 200) recentLogs.shift();
}

console.log = (...args) => { originalLog(...args); pushLog('INFO', args); };
console.warn = (...args) => { originalWarn(...args); pushLog('WARN', args); };
console.error = (...args) => { originalError(...args); pushLog('ERROR', args); };

let steamGuardCallback = null;
let currentRefreshToken = STEAM_REFRESH_TOKEN || null;
let lastSteamError = null;
let lastLoginUsedRefreshToken = false;

// Healthcheck endpoint for Render and pingers
app.get('/', (req, res) => {
    res.status(200).send('OK / Bot is alive (24/7 Steam Booster & Discord Presence)');
});

// Logs endpoint for easy debugging via browser
app.get('/logs', (req, res) => {
    res.type('text/plain').send(recentLogs.join('\n'));
});

// Relogin endpoint to force clean login with credentials
app.get('/relogin', (req, res) => {
    console.log('[HTTP:Relogin] Manual relogin requested. Clearing refresh token and retrying...');
    currentRefreshToken = null;
    lastSteamError = null;
    login();
    res.send('Cleared refresh token. Attempting login with username and password. Check /status and /logs.');
});

// Change Discord game timer endpoint (e.g. /set-time?hours=25 or /set-time?hours=12&minutes=30)
app.get('/set-time', (req, res) => {
    const hours = parseFloat(req.query.hours || '0') || 0;
    const minutes = parseFloat(req.query.minutes || '0') || 0;
    const totalMs = (hours * 3600 + minutes * 60) * 1000;
    discordStartTime = Date.now() - totalMs;
    sendCleanActivity();
    console.log(`[Discord:Time] Updated game timer offset to ${hours}h ${minutes}m.`);
    res.json({
        ok: true,
        message: `Discord game timer set to ${hours}h ${minutes}m elapsed`,
        discordStartTime
    });
});

// Change Spotify playlist endpoint (e.g. /set-playlist?id=7wK2eFGEgXF3VWv4I0QXZX or full URL)
app.get('/set-playlist', async (req, res) => {
    let input = (req.query.id || req.query.url || '').trim();
    if (!input) {
        return res.status(400).json({ ok: false, error: 'Provide ?id=PLAYLIST_ID or ?url=SPOTIFY_URL' });
    }
    const match = input.match(/playlist\/([a-zA-Z0-9]+)/);
    const playlistId = match ? match[1] : input;
    const count = await loadSpotifyPlaylist(playlistId);
    if (count > 0) {
        return res.json({ ok: true, playlistId, tracksLoaded: count });
    }
    return res.status(500).json({ ok: false, playlistId, error: 'Failed to load playlist tracks. Check /logs.' });
});

// JSON Status endpoint for easy monitoring in browser
app.get('/status', (req, res) => {
    const isLoggedOn = Boolean(client && client.steamID);
    res.json({
        ok: true,
        steam: {
            loggedIn: isLoggedOn,
            steamID: isLoggedOn ? client.steamID.getSteamID64() : null,
            personaState: isLoggedOn ? client.personaState : null,
            boostingApps: client._playingAppIds || [],
            playingBlocked: Boolean(client._playingBlocked),
            hasRefreshToken: Boolean(currentRefreshToken),
            lastError: lastSteamError
        },
        discord: {
            connected: discordConnected,
            user: discordUser,
            currentGame: "Wuthering Waves",
            spotify: getCurrentSpotifyTrack()
        },
        uptimeSeconds: Math.floor(process.uptime()),
        awaitingSteamGuard: Boolean(steamGuardCallback)
    });
});

// Restart boost games endpoint
app.get('/play', (req, res) => {
    if (!client.steamID) {
        return res.status(400).send('Client is not logged in to Steam yet. Check /status or logs.');
    }
    if (client._playingBlocked) {
        return res.status(400).send('Cannot boost right now: account is currently playing a game on PC.');
    }
    client.setPersona(SteamUser.EPersonaState.Online);
    client.gamesPlayed(appIds, false);
    console.log(`[Steam:Manual] Triggered gamesPlayed via /play for [${appIds.join(', ')}]`);
    return res.send(`Boost triggered for App IDs: [${appIds.join(', ')}]`);
});

// Helper endpoint to submit Steam Guard code via browser
app.get('/guard', (req, res) => {
    const code = req.query.code;
    if (!code) {
        return res.status(400).send('Please provide Steam Guard code in the URL, e.g. /guard?code=12345');
    }

    const cleanCode = code.trim().toUpperCase();
    console.log(`[SteamGuard:HTTP] Received code submission from browser: "${cleanCode}"`);

    if (!steamGuardCallback) {
        console.warn('[SteamGuard:HTTP] Received code, but no Steam Guard prompt is currently awaiting input.');
        return res.status(400).send(
            `No Steam Guard prompt is currently awaiting a code. The bot may already be logged in (check /status) or reconnecting.`
        );
    }

    const cb = steamGuardCallback;
    steamGuardCallback = null;
    cb(cleanCode);
    return res.status(200).send(
        `Steam Guard code "${cleanCode}" received and submitted to Steam! Check /status in a few seconds.`
    );
});

app.listen(PORT, () => {
    console.log(`[HTTP] Express server listening on port ${PORT}`);
});

// --- 3. 24/7 KEEP-ALIVE ENGINE (Self-Pinger to prevent Render Free sleeping) ---
const RENDER_EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL || 'https://steam-hourboost.onrender.com';
const KEEP_ALIVE_INTERVAL = 8 * 60 * 1000; // Every 8 minutes

setInterval(async () => {
    try {
        const response = await fetch(RENDER_EXTERNAL_URL);
        console.log(`[KeepAlive:24/7] Pinging ${RENDER_EXTERNAL_URL} -> HTTP ${response.status}`);
    } catch (err) {
        console.warn(`[KeepAlive:24/7] Warning: ${err.message}`);
    }
}, KEEP_ALIVE_INTERVAL);

setTimeout(async () => {
    try {
        await fetch(RENDER_EXTERNAL_URL);
        console.log(`[KeepAlive:24/7] Initial keep-alive ping confirmed.`);
    } catch (e) {}
}, 30000);

// --- 4. DISCORD CLOUD RICH PRESENCE ENGINE (24/7 Game Status & Spotify Autoplayer) ---
let discordWs = null;
let discordUser = null;
let discordUserId = '1214969057153912942';
let discordConnected = false;
let heartbeatTimer = null;
let keepAliveTimer = null;
let spotifyTrackTimer = null;
let lastSeq = null;
const defaultOffsetHours = parseFloat(process.env.DISCORD_OFFSET_HOURS || '0') || 0;
let discordStartTime = Date.now() - (defaultOffsetHours * 3600 * 1000);
const SPOTIFY_PLAYLIST_ID = process.env.SPOTIFY_PLAYLIST_ID || '7wK2eFGEgXF3VWv4I0QXZX';

// Load initial Spotify playlist tracks from tracks.json fallback, then fetch latest playlist
let playlistTracks = [];
let totalPlaylistDuration = 0;

function recalcPlaylistDuration() {
    totalPlaylistDuration = playlistTracks.reduce((acc, t) => acc + (t.duration || 180000), 0);
}

try {
    playlistTracks = require('./tracks.json');
    recalcPlaylistDuration();
    console.log(`[Spotify:Cloud] Loaded ${playlistTracks.length} fallback tracks from tracks.json.`);
} catch (e) {
    console.warn(`[Spotify:Cloud] Could not load tracks.json: ${e.message}`);
}

async function loadSpotifyPlaylist(playlistId) {
    try {
        console.log(`[Spotify:Cloud] Fetching playlist ${playlistId}...`);
        const res = await fetch(`https://open.spotify.com/embed/playlist/${playlistId}`, {
            signal: AbortSignal.timeout(15000)
        });
        if (!res.ok) {
            console.warn(`[Spotify:Cloud] Failed to fetch embed: HTTP ${res.status}`);
            return 0;
        }
        const html = await res.text();
        const startTag = '<script id="__NEXT_DATA__" type="application/json">';
        const idx = html.indexOf(startTag);
        if (idx === -1) {
            console.warn('[Spotify:Cloud] Could not find __NEXT_DATA__ in playlist embed.');
            return 0;
        }
        const endIdx = html.indexOf('</script>', idx);
        const data = JSON.parse(html.substring(idx + startTag.length, endIdx));
        const trackList = data?.props?.pageProps?.state?.data?.entity?.trackList;
        if (!trackList || !trackList.length) {
            console.warn('[Spotify:Cloud] Playlist embed returned no tracks (status:', data?.props?.pageProps?.status, ').');
            return 0;
        }

        const parsed = trackList.map(t => ({
            title: t.title,
            artist: t.subtitle || t.artist || '',
            trackId: (t.uri && t.uri.includes(':')) ? t.uri.split(':').pop() : (t.id || ''),
            duration: t.duration || 180000
        }));

        // Fetch cover art imageIds via Spotify oEmbed in batches
        const batchSize = 10;
        for (let i = 0; i < parsed.length; i += batchSize) {
            const batch = parsed.slice(i, i + batchSize);
            await Promise.all(batch.map(async (t) => {
                if (!t.trackId) return;
                try {
                    const oRes = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/track/${t.trackId}`, {
                        signal: AbortSignal.timeout(8000)
                    });
                    if (oRes.ok) {
                        const oData = await oRes.json();
                        if (oData.thumbnail_url) {
                            const parts = oData.thumbnail_url.split('/');
                            t.imageId = parts[parts.length - 1];
                        }
                    }
                } catch (e) {}
            }));
        }

        playlistTracks = parsed;
        recalcPlaylistDuration();
        console.log(`[Spotify:Cloud] Loaded ${playlistTracks.length} tracks from playlist ${playlistId}!`);
        sendCleanActivity();
        scheduleNextTrack();
        return playlistTracks.length;
    } catch (err) {
        console.warn(`[Spotify:Cloud] Error loading playlist ${playlistId}: ${err.message}`);
        return 0;
    }
}

loadSpotifyPlaylist(SPOTIFY_PLAYLIST_ID);

function getCurrentSpotifyTrack(now = Date.now()) {
    if (!playlistTracks || playlistTracks.length === 0) return null;
    let offset = now % totalPlaylistDuration;
    for (let i = 0; i < playlistTracks.length; i++) {
        const t = playlistTracks[i];
        const dur = t.duration || 180000;
        if (offset < dur) {
            return {
                index: i,
                title: t.title,
                artist: t.artist,
                trackId: t.trackId,
                imageId: t.imageId,
                start: now - offset,
                end: now - offset + dur,
                remaining: dur - offset
            };
        }
        offset -= dur;
    }
    return null;
}

function scheduleNextTrack() {
    if (spotifyTrackTimer) clearTimeout(spotifyTrackTimer);
    const current = getCurrentSpotifyTrack();
    if (!current) return;

    // Schedule next broadcast right when the current track finishes (+ 500ms buffer)
    const delay = Math.max(1000, current.remaining + 500);
    spotifyTrackTimer = setTimeout(() => {
        sendCleanActivity();
        scheduleNextTrack();
    }, delay);
}

function sendCleanActivity() {
    if (!discordWs || discordWs.readyState !== WebSocket.OPEN) return;

    const activities = [
        {
            name: 'Wuthering Waves',
            type: 0,
            application_id: '1247227126416146462',
            timestamps: {
                start: discordStartTime
            }
        }
    ];

    const currentTrack = getCurrentSpotifyTrack();
    if (currentTrack) {
        const spotifyActivity = {
            name: 'Spotify',
            type: 2,
            id: 'spotify:1',
            sync_id: currentTrack.trackId,
            details: currentTrack.title,
            state: currentTrack.artist,
            timestamps: {
                start: currentTrack.start,
                end: currentTrack.end
            },
            party: {
                id: `spotify:${discordUserId || '1214969057153912942'}`
            },
            flags: 48
        };

        if (currentTrack.imageId) {
            spotifyActivity.assets = {
                large_image: `spotify:${currentTrack.imageId}`,
                large_text: currentTrack.title
            };
        }

        activities.push(spotifyActivity);
        console.log(`[Spotify:Cloud] Playing track [${currentTrack.index + 1}/${playlistTracks.length}]: "${currentTrack.title}" by "${currentTrack.artist}" (${Math.floor(currentTrack.remaining / 1000)}s left)`);
    }

    const payload = {
        op: 3,
        d: {
            since: 0,
            activities: activities,
            status: 'online',
            afk: false
        }
    };
    discordWs.send(JSON.stringify(payload));
    console.log('[Discord:Cloud] OP 3 sent: Verified Wuthering Waves + Spotify.');
}

function startDiscordPresence() {
    if (!DISCORD_TOKEN) {
        console.log('[Discord] No DISCORD_TOKEN set. Skipping Discord presence.');
        return;
    }

    console.log('[Discord] Connecting to Discord Gateway...');

    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (keepAliveTimer) clearInterval(keepAliveTimer);

    try {
        discordWs = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
    } catch (err) {
        console.error('[Discord] Failed to create WebSocket:', err.message);
        setTimeout(startDiscordPresence, 30000);
        return;
    }

    discordWs.onopen = () => {
        console.log('[Discord] Gateway WebSocket connection established.');
    };

    discordWs.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            if (data.s) lastSeq = data.s;

            // Op 10: Hello -> start heartbeat and Identify
            if (data.op === 10) {
                const interval = data.d.heartbeat_interval;
                console.log(`[Discord] Received Hello. Heartbeat interval: ${interval}ms`);

                if (heartbeatTimer) clearInterval(heartbeatTimer);
                heartbeatTimer = setInterval(() => {
                    if (discordWs && discordWs.readyState === WebSocket.OPEN) {
                        discordWs.send(JSON.stringify({ op: 1, d: lastSeq }));
                    }
                }, interval);

                // Identify
                const identify = {
                    op: 2,
                    d: {
                        token: DISCORD_TOKEN.trim(),
                        capabilities: 16381,
                        properties: {
                            os: 'Windows',
                            browser: 'Discord Client',
                            device: 'desktop'
                        },
                        presence: {
                            status: 'online',
                            since: 0,
                            afk: false,
                            activities: []
                        }
                    }
                };
                discordWs.send(JSON.stringify(identify));
            }

            // Dispatch events
            if (data.t === 'READY') {
                discordConnected = true;
                discordUserId = data.d.user.id;
                discordUser = `${data.d.user.username}#${data.d.user.discriminator || '0'}`;
                console.log(`[Discord] >>> AUTHENTICATED! User: ${discordUser} (ID: ${discordUserId})`);

                // Clear previous session presence, then send Wuthering Waves + Spotify
                discordWs.send(JSON.stringify({
                    op: 3,
                    d: {
                        since: 0,
                        activities: [],
                        status: 'online',
                        afk: false
                    }
                }));

                setTimeout(() => {
                    sendCleanActivity();
                    scheduleNextTrack();
                }, 1000);

                if (keepAliveTimer) clearInterval(keepAliveTimer);
                keepAliveTimer = setInterval(() => {
                    sendCleanActivity();
                }, 5 * 60 * 1000);
            }

            // Op 9: Invalid session -> reconnect
            if (data.op === 9) {
                console.warn('[Discord] Session invalidated (Op 9). Reconnecting in 10s...');
                if (discordWs) discordWs.close();
            }

            // Op 7: Reconnect request
            if (data.op === 7) {
                console.log('[Discord] Gateway requested reconnect (Op 7).');
                if (discordWs) discordWs.close();
            }
        } catch (e) {
            console.error('[Discord] Error parsing gateway message:', e.message);
        }
    };

    discordWs.onerror = (err) => {
        console.error('[Discord] Gateway error:', err.message || err);
    };

    discordWs.onclose = (event) => {
        discordConnected = false;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (keepAliveTimer) clearInterval(keepAliveTimer);
        if (spotifyTrackTimer) clearTimeout(spotifyTrackTimer);
        console.warn(`[Discord] Connection closed (code: ${event.code}, reason: ${event.reason || 'None'}). Reconnecting in 15s...`);
        setTimeout(startDiscordPresence, 15000);
    };
}

startDiscordPresence();

// --- 5. STEAM CLIENT INITIALIZATION ---
const client = new SteamUser();

// Readline interface for local terminal or Render Shell input
let rl = null;
if (process.stdin.isTTY || !process.env.RENDER) {
    rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
}

function promptForCode(message, callback) {
    steamGuardCallback = callback;

    console.log(message);
    console.log(`[SteamGuard] To enter the code:`);
    console.log(`[SteamGuard] Option 1 (Web): Open https://steam-hourboost.onrender.com/guard?code=YOUR_CODE`);
    console.log(`[SteamGuard] Option 2 (Terminal): Type code here and press Enter.`);

    if (rl) {
        rl.question('[SteamGuard] Code > ', (input) => {
            if (steamGuardCallback) {
                const cb = steamGuardCallback;
                steamGuardCallback = null;
                const cleanInput = input.trim().toUpperCase();
                console.log(`[SteamGuard:Terminal] Code entered via terminal: "${cleanInput}"`);
                cb(cleanInput);
            }
        });
    }
}

function startBooster() {
    if (client._playingBlocked) {
        console.warn('[Steam] Cannot start booster: account is currently playing a game on PC. Booster waiting for PC session to end.');
        return;
    }
    console.log(`[Steam] Activating booster for games: [${appIds.join(', ')}]...`);
    client.setPersona(SteamUser.EPersonaState.Online);
    client.gamesPlayed(appIds, false);
}

let reconnectTimer = null;

function scheduleReconnect(delayMs) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!client.steamID) {
            login();
        }
    }, delayMs);
}

function login() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (client.steamID) {
        console.log('[Steam] Already logged in, skipping duplicate login.');
        return;
    }
    steamGuardCallback = null;

    // Priority 1: Persistent Steam Refresh Token (No password or 2FA prompt needed!)
    if (currentRefreshToken) {
        console.log('[Steam] Logging in with persistent STEAM_REFRESH_TOKEN...');
        lastLoginUsedRefreshToken = true;
        client.logOn({
            refreshToken: currentRefreshToken.trim()
        });
        return;
    }

    lastLoginUsedRefreshToken = false;

    // Priority 2: Account name and password
    if (!STEAM_ACCOUNT_NAME || !STEAM_PASSWORD) {
        console.error('[Steam] ERROR: STEAM_ACCOUNT_NAME or STEAM_PASSWORD environment variables are missing!');
        console.error('[Steam] Please set them in your Render dashboard under the Environment tab.');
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
            console.error('[Steam] Failed to generate 2FA code with STEAM_SHARED_SECRET:', err.message);
        }
    }

    client.logOn(logOnDetails);
}

// --- 6. STEAM EVENTS ---

// Save refresh token when emitted for persistent logins across container restarts
client.on('refreshToken', (token) => {
    currentRefreshToken = token;
    console.log('================================================================');
    console.log('[Steam] PERMANENT REFRESH TOKEN GENERATED!');
    console.log(`[Steam] STEAM_REFRESH_TOKEN=${token}`);
    console.log('================================================================');
});

// Logged on successfully
client.on('loggedOn', async () => {
    lastSteamError = null;
    const steamId = client.steamID ? client.steamID.getSteamID64() : 'Unknown';
    console.log(`[Steam] Logged in successfully! SteamID: ${steamId}`);

    // Request free licenses for free-to-play games
    try {
        console.log(`[Steam] Requesting/verifying free licenses for [${appIds.join(', ')}]...`);
        const licenseRes = await client.requestFreeLicense(appIds);
        if (licenseRes && licenseRes.grantedAppIds && licenseRes.grantedAppIds.length > 0) {
            console.log(`[Steam] Free license granted for App IDs: [${licenseRes.grantedAppIds.join(', ')}]`);
        } else {
            console.log('[Steam] Free licenses confirmed / already owned.');
        }
    } catch (err) {
        console.log(`[Steam] License check notice: ${err.message || 'Already in library'}`);
    }

    // Set persona to Online and start boosting games
    startBooster();
});

// Steam Guard code required
client.on('steamGuard', (domain, callback, lastCodeWrong) => {
    if (lastCodeWrong) {
        console.error('[SteamGuard] Previous Steam Guard code was incorrect or expired. Please enter the latest code.');
    }

    if (STEAM_SHARED_SECRET) {
        try {
            const totpCode = SteamTotp.getAuthCode(STEAM_SHARED_SECRET.trim());
            console.log(`[SteamGuard] Auto-generating 2FA code from STEAM_SHARED_SECRET: ${totpCode}`);
            return callback(totpCode);
        } catch (err) {
            console.error('[SteamGuard] Failed to auto-generate code from STEAM_SHARED_SECRET:', err.message);
        }
    }

    const typeDesc = domain ? `Email (${domain})` : 'Steam Mobile Authenticator / 2FA';
    promptForCode(`[SteamGuard] Steam Guard code required for ${typeDesc}.`, callback);
});

// App launched confirmation from Steam
client.on('appLaunched', (appid) => {
    console.log(`[Steam] >>> Confirmed running game in Steam: AppID ${appid}`);
});

// App quit notification
client.on('appQuit', (appid) => {
    console.log(`[Steam] <<< Stopped running game: AppID ${appid}`);
});

// Playing session state: handles when user plays a game on their own PC
let resumeBoosterTimer = null;

client.on('playingState', (blocked, playingApp) => {
    console.log(`[Steam] Playing state updated: blocked=${blocked}, currentPlayingApp=${playingApp}`);
    if (resumeBoosterTimer) {
        clearTimeout(resumeBoosterTimer);
        resumeBoosterTimer = null;
    }

    if (blocked) {
        console.warn(`[Steam] Account is playing a game (${playingApp}) on PC. Immediately releasing games so you can play without interruptions!`);
        client.gamesPlayed([]);
    } else {
        console.log('[Steam] PC game session finished. Waiting 30 seconds before resuming booster...');
        resumeBoosterTimer = setTimeout(() => {
            if (!client._playingBlocked && client.steamID) {
                console.log('[Steam] Resuming booster now.');
                startBooster();
            }
        }, 30000);
    }
});

// Periodic reaffirmation: re-assert gamesPlayed every 20 minutes to keep hours counting reliably
setInterval(() => {
    if (client.steamID && !client._playingBlocked) {
        console.log(`[Steam:KeepAlive] Reaffirming in-game status for [${appIds.join(', ')}]...`);
        client.gamesPlayed(appIds, false);
    }
}, 20 * 60 * 1000);

// Error handling - log error and avoid crashing process
client.on('error', (err) => {
    lastSteamError = err.message || String(err);
    console.error('[Steam] Error:', lastSteamError, err.eresult ? `(eResult: ${err.eresult})` : '');

    if (err.eresult === SteamUser.EResult.LoggedInElsewhere || err.eresult === SteamUser.EResult.LogonSessionReplaced) {
        console.warn('[Steam] Session replaced or logged in elsewhere. Keeping refresh token and retrying in 2 minutes...');
        scheduleReconnect(2 * 60 * 1000);
        return;
    }

    if (err.eresult === SteamUser.EResult.RateLimitExceeded) {
        console.warn('[Steam] Rate limit exceeded. Waiting 30 minutes before next attempt...');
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

    // Only clear refresh token if Steam explicitly rejected the token itself
    if (lastLoginUsedRefreshToken && tokenInvalidErrors.has(err.eresult)) {
        console.warn('[Steam] Refresh token was rejected or expired. Clearing token and falling back to username & password login...');
        currentRefreshToken = null;
        lastLoginUsedRefreshToken = false;
        scheduleReconnect(3000);
        return;
    }

    if (err.eresult === SteamUser.EResult.InvalidPassword) {
        console.error('[Steam] FATAL: Invalid password! Check your STEAM_PASSWORD variable.');
        scheduleReconnect(5 * 60 * 1000);
    } else if (!client.steamID) {
        console.log('[Steam] Login failed or disconnected. Reconnecting in 30 seconds...');
        scheduleReconnect(30000);
    }
});

// Disconnection handling - automatic reconnect
client.on('disconnected', (eresult, msg) => {
    console.warn(`[Steam] Disconnected (eResult: ${eresult}, message: ${msg || 'None'}). Reconnecting in 30 seconds...`);
    scheduleReconnect(30000);
});

// Start Steam login
login();