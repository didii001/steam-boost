'use strict';

const SPOTIFY_FALLBACK_SVG =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='64' height='64' viewBox='0 0 24 24' fill='none' stroke='%238c9ab3' stroke-width='1.5'%3E%3Crect width='24' height='24' fill='%231a2233'/%3E%3Cpath d='M9 18V5l12-2v13'/%3E%3Ccircle cx='6' cy='18' r='3'/%3E%3Ccircle cx='18' cy='16' r='3'/%3E%3C/svg%3E";

const STEAM_FALLBACK_SVG =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='230' height='107' viewBox='0 0 230 107'%3E%3Crect width='230' height='107' fill='%230a0e17'/%3E%3C/svg%3E";

let appState = null;
let serverOffsetMs = 0;
let activeTab = 'overview';
let pollTimer = null;
let tickTimer = null;
let logsTimer = null;
let trackFilter = '';
let draftSteamIds = [];
let steamDirty = false;
let discordFormInitialized = false;
let restoreBannerDismissed = false;

const AUTOSAVE_VAULT_KEY = 'clouddeck_vault_v1';

function buildBrowserSnapshot(state) {
    return {
        exportedAt: new Date().toISOString(),
        discord: {
            enabled: state.discord.enabled,
            gameEnabled: state.discord.gameEnabled,
            spotifyEnabled: state.discord.spotifyEnabled,
            status: state.discord.status,
            game: state.discord.game,
            startTime: state.discord.startTime
        },
        spotify: {
            playlistId: state.spotify.playlistId,
            playlistName: state.spotify.playlistName,
            mode: state.spotify.mode,
            tracks: state.spotify.tracks
        },
        steam: {
            enabled: state.steam.enabled,
            persona: state.steam.persona,
            appIds: state.steam.appIds,
            appNames: state.steam.appNames
        }
    };
}

function saveBrowserVault(state) {
    try {
        if (!state || !state.persistence || state.persistence.source === 'defaults') return;
        const snap = buildBrowserSnapshot(state);
        localStorage.setItem(AUTOSAVE_VAULT_KEY, JSON.stringify(snap));
    } catch {}
}

function readBrowserVault() {
    try {
        const raw = localStorage.getItem(AUTOSAVE_VAULT_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

function snapshotsDiffer(vaultCfg, serverState) {
    if (!vaultCfg || !serverState) return false;
    const vApps = JSON.stringify(vaultCfg.steam?.appIds || []);
    const sApps = JSON.stringify(serverState.steam?.appIds || []);
    if (vApps !== sApps) return true;

    const vTracks = JSON.stringify((vaultCfg.spotify?.tracks || []).map((t) => `${t.trackId || ''}:${t.title || ''}`));
    const sTracks = JSON.stringify((serverState.spotify?.tracks || []).map((t) => `${t.trackId || ''}:${t.title || ''}`));
    if (vTracks !== sTracks) return true;

    if ((vaultCfg.discord?.game?.name || '') !== (serverState.discord?.game?.name || '')) return true;
    if (Boolean(vaultCfg.discord?.spotifyEnabled) !== Boolean(serverState.discord?.spotifyEnabled)) return true;
    if (Math.abs(Number(vaultCfg.discord?.startTime || 0) - Number(serverState.discord?.startTime || 0)) > 600000) return true;
    return false;
}

const $ = (id) => document.getElementById(id);

function showToast(message, type = 'ok') {
    const region = $('toast-region');
    const div = document.createElement('div');
    div.className = `toast ${type === 'err' ? 'err' : 'ok'}`;
    div.textContent = message;
    region.appendChild(div);
    setTimeout(() => {
        div.remove();
    }, 3600);
}

async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body && !(opts.body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
        opts.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }
    const res = await fetch(url, { ...opts, headers, credentials: 'same-origin' });
    let data = {};
    try {
        data = await res.json();
    } catch {
        data = { ok: res.ok };
    }
    if (res.status === 401 && url !== '/api/auth/login') {
        switchScreen(false);
        throw new Error(data.error || 'Сессия истекла, войдите заново.');
    }
    if (!res.ok || data.ok === false) {
        throw new Error(data.error || `Ошибка сервера (${res.status})`);
    }
    return data;
}

function fmtHMS(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    return [
        String(h).padStart(2, '0'),
        String(m).padStart(2, '0'),
        String(rem).padStart(2, '0')
    ].join(':');
}

function fmtMS(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function getSpotifyCoverUrl(imageId) {
    if (!imageId) return SPOTIFY_FALLBACK_SVG;
    if (imageId.startsWith('http')) return imageId;
    return `https://image-cdn-ak.spotifycdn.com/image/${imageId}`;
}

function switchScreen(authenticated) {
    $('auth-screen').hidden = authenticated;
    $('app-shell').hidden = !authenticated;

    if (authenticated) {
        startTimers();
        refreshAll(true);
    } else {
        stopTimers();
        discordFormInitialized = false;
        steamDirty = false;
    }
}

function selectTab(tabName) {
    activeTab = tabName;
    document.querySelectorAll('.nav-item').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
        const show = panel.id === `tab-${tabName}`;
        panel.hidden = !show;
        panel.classList.toggle('active', show);
    });
    if (tabName === 'system') {
        refreshLogs();
    }
}

function startTimers() {
    stopTimers();
    tickTimer = setInterval(updateLiveTickers, 1000);
    pollTimer = setInterval(() => {
        if (!document.hidden) refreshState();
    }, 5000);
    logsTimer = setInterval(() => {
        if (!document.hidden && activeTab === 'system') refreshLogs();
    }, 4000);
}

function stopTimers() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (logsTimer) { clearInterval(logsTimer); logsTimer = null; }
}

function updateLiveTickers() {
    if (!appState) return;
    const estNow = Date.now() + serverOffsetMs;

    // Discord timer live count-up
    const elapsedSec = Math.max(0, Math.floor((estNow - appState.discord.startTime) / 1000));
    const hms = fmtHMS(elapsedSec);
    $('ov-live-timer').textContent = hms;
    $('dc-live-timer').textContent = hms;

    // Uptime
    const deltaSincePoll = Math.max(0, Math.floor((estNow - appState.now) / 1000));
    $('top-uptime').textContent = `Аптайм: ${fmtHMS(appState.uptimeSeconds + deltaSincePoll)}`;

    // Spotify progress bar live interpolation
    const t = appState.spotify.currentTrack;
    if (t && t.end > t.start) {
        const totalMs = t.end - t.start;
        const posMs = Math.min(totalMs, Math.max(0, estNow - t.start));
        const pct = Math.min(100, Math.max(0, (posMs / totalMs) * 100));
        $('ov-sp-bar').style.width = `${pct.toFixed(1)}%`;
        $('sp-bar').style.width = `${pct.toFixed(1)}%`;
        $('ov-sp-elapsed').textContent = fmtMS(posMs / 1000);
        $('sp-elapsed').textContent = fmtMS(posMs / 1000);
        $('ov-sp-duration').textContent = fmtMS(totalMs / 1000);
        $('sp-duration').textContent = fmtMS(totalMs / 1000);

        if (estNow >= t.end + 800 && !document.hidden) {
            refreshState();
        }
    }
}

function renderState(state) {
    appState = state;
    serverOffsetMs = state.now - Date.now();

    // Topbar status pills
    const pillDc = $('pill-discord');
    if (state.discord.authFailed) {
        pillDc.textContent = 'Discord: Токен отклонён (4004)';
        pillDc.className = 'status-pill is-err';
    } else if (state.discord.connected) {
        pillDc.textContent = `Discord: ${state.discord.user || 'ON'}`;
        pillDc.className = 'status-pill is-ok';
    } else {
        pillDc.textContent = 'Discord: Подключение...';
        pillDc.className = 'status-pill is-warn';
    }

    const pillSp = $('pill-spotify');
    const spActive = state.discord.connected && state.discord.enabled && state.discord.spotifyEnabled && state.spotify.currentTrack;
    pillSp.textContent = spActive ? `Spotify: ${state.spotify.tracks.length} треков` : 'Spotify: Выкл';
    pillSp.className = `status-pill ${spActive ? 'is-ok' : ''}`;

    const pillSt = $('pill-steam');
    if (state.awaitingSteamGuard) {
        pillSt.textContent = 'Steam: Ждёт Guard';
        pillSt.className = 'status-pill is-warn';
    } else if (state.steam.loggedIn && state.steam.playingBlocked) {
        pillSt.textContent = 'Steam: Игра на ПК (пауза)';
        pillSt.className = 'status-pill is-warn';
    } else if (state.steam.loggedIn && state.steam.boostingApps.length > 0) {
        pillSt.textContent = `Steam: Буст (${state.steam.boostingApps.length})`;
        pillSt.className = 'status-pill is-ok';
    } else if (state.steam.loggedIn) {
        pillSt.textContent = 'Steam: На паузе';
        pillSt.className = 'status-pill';
    } else {
        pillSt.textContent = 'Steam: Не в сети';
        pillSt.className = 'status-pill is-err';
    }

    // Alerts
    $('alert-guard').hidden = !state.awaitingSteamGuard;
    $('alert-discord-auth').hidden = !state.discord.authFailed;
    if (state.discord.lastError) {
        $('alert-discord-text').textContent = state.discord.lastError;
    }

    // Browser Auto-Vault & Restart Recovery Banner
    saveBrowserVault(state);
    const vaultCfg = readBrowserVault();
    const shouldOfferRestore =
        !restoreBannerDismissed &&
        state.persistence?.source === 'defaults' &&
        snapshotsDiffer(vaultCfg, state);
    const restoreBanner = $('alert-restore-backup');
    if (restoreBanner) {
        restoreBanner.hidden = !shouldOfferRestore;
        if (shouldOfferRestore && vaultCfg) {
            const stCount = (vaultCfg.steam?.appIds || []).length;
            const spCount = (vaultCfg.spotify?.tracks || []).length;
            $('alert-restore-text').textContent =
                `В браузере сохранён авто-бэкап (Steam: ${stCount} игр, Spotify: ${spCount} треков, игра: ${vaultCfg.discord?.game?.name || 'Discord'}).`;
        }
    }

    const persistEl = $('sys-persistence-status');
    if (persistEl && state.persistence) {
        const srcMap = {
            'github-repo': 'Авто-синхронизация GitHub Repo (приватный репозиторий) активна',
            gist: 'Авто-синхронизация GitHub Gist активна',
            upstash: 'Авто-синхронизация Upstash Redis активна',
            'env-b64': 'Загружено из CLOUDDECK_CONFIG_B64 (Render Env)',
            disk: 'Сохранено во временный диск контейнера (Render Free)',
            defaults: 'Настройки по умолчанию (нет сохранённого бэкапа после рестарта)'
        };
        const label = srcMap[state.persistence.source] || state.persistence.source;
        const remoteConfigured = state.persistence.remoteBackend && state.persistence.source !== state.persistence.remoteBackend
            ? ` (облако ${state.persistence.remoteBackend} подключено)`
            : '';
        const syncNote = state.persistence.lastRemoteError
            ? ` | Ошибка облачной синхронизации: ${state.persistence.lastRemoteError}`
            : '';
        persistEl.textContent = `Текущее хранилище: ${label}${remoteConfigured}${syncNote}`;
    }

    // Overview Discord
    $('ov-discord-user').textContent = state.discord.user || (state.discord.lastError || 'Оффлайн');
    $('ov-discord-badge').textContent = state.discord.connected ? (state.discord.enabled ? 'LIVE' : 'СКРЫТ') : 'OFF';
    $('ov-game-name').textContent = state.discord.gameEnabled
        ? (state.discord.game.name || 'Без игры')
        : 'Статус игры выключен';
    $('ov-toggle-game').checked = Boolean(state.discord.gameEnabled);
    $('ov-toggle-spotify').checked = Boolean(state.discord.spotifyEnabled);

    // Overview & Tab Spotify
    const tr = state.spotify.currentTrack;
    $('ov-sp-playlist').textContent = state.spotify.playlistName || 'Плейлист';
    $('sp-playlist-name').textContent = `${state.spotify.playlistName || 'Плейлист'} (${state.spotify.tracks.length} треков)`;
    $('ov-sp-count').textContent = `${state.spotify.tracks.length} треков`;

    if (tr) {
        const cov = getSpotifyCoverUrl(tr.imageId);
        $('ov-sp-cover').src = cov;
        $('sp-cover').src = cov;
        $('ov-sp-title').textContent = tr.title;
        $('sp-title').textContent = tr.title;
        $('ov-sp-artist').textContent = tr.artist;
        $('sp-artist').textContent = tr.artist;
        $('sp-index-label').textContent = `Трек ${tr.index + 1} из ${tr.total}`;
    } else {
        $('ov-sp-cover').src = SPOTIFY_FALLBACK_SVG;
        $('sp-cover').src = SPOTIFY_FALLBACK_SVG;
        $('ov-sp-title').textContent = 'Очередь пуста';
        $('sp-title').textContent = 'Очередь пуста';
        $('ov-sp-artist').textContent = 'Добавьте плейлист или трек';
        $('sp-artist').textContent = '—';
        $('sp-index-label').textContent = '0 треков';
    }

    const modeLabels = { sequence: 'По порядку', shuffle: 'Вперемешку', repeat_one: 'Повтор 1 трека' };
    $('sp-mode-label').textContent = modeLabels[state.spotify.mode] || state.spotify.mode;
    document.querySelectorAll('.sp-mode-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.mode === state.spotify.mode);
    });

    // Discord Form Sync (only overwrite inputs on initial load or after explicit submit)
    if (!discordFormInitialized) {
        discordFormInitialized = true;
        syncDiscordForms(state);
    }

    $('dc-user-label').textContent = state.discord.user || 'Не авторизован';
    $('dc-token-mask').textContent = state.discord.tokenMasked || 'Не задан';
    $('dc-conn-pill').textContent = state.discord.connected ? 'Подключён' : 'Отключён';
    const dcErr = $('dc-error-msg');
    if (state.discord.lastError) {
        dcErr.hidden = false;
        dcErr.textContent = state.discord.lastError;
    } else {
        dcErr.hidden = true;
    }

    // Steam Overview & Controls
    $('ov-steam-acc').textContent = `Аккаунт: ${state.steam.accountName || '—'}`;
    $('ov-steam-badge').textContent = state.steam.loggedIn ? 'ОНЛАЙН' : 'ОФФЛАЙН';
    $('st-badge').textContent = state.steam.loggedIn ? 'ОНЛАЙН' : 'ОФФЛАЙН';
    $('st-account-info').textContent = `${state.steam.accountName || '—'} (${state.steam.steamID || 'не в сети'})`;

    let steamStateText = 'Отключён';
    if (state.awaitingSteamGuard) steamStateText = 'Ждёт код Steam Guard';
    else if (state.steam.playingBlocked) steamStateText = 'Пауза (вы играете на ПК)';
    else if (!state.steam.enabled) steamStateText = 'На паузе (вручную)';
    else if (state.steam.loggedIn && state.steam.boostingApps.length > 0) steamStateText = 'Накрутка активна';
    else if (state.steam.loggedIn) steamStateText = 'В сети (игры не выбраны)';
    else if (state.steam.lastError) steamStateText = `Ошибка: ${state.steam.lastError}`;

    $('ov-steam-state').textContent = steamStateText;
    $('st-mode-info').textContent = steamStateText;
    $('ov-steam-count').textContent = `${state.steam.boostingApps.length} / 32`;
    $('ov-steam-toggle').textContent = state.steam.enabled ? 'Пауза буста' : 'Запустить буст';
    $('st-guard-hint').textContent = state.awaitingSteamGuard
        ? 'Ожидается ввод 5-значного кода Steam Guard!'
        : (state.steam.loggedIn ? 'Вход выполнен. Код сейчас не требуется.' : 'Статус: не запрашивается');
    $('st-persona').value = state.steam.persona || 'online';

    const ovList = $('ov-steam-list');
    ovList.replaceChildren();
    state.steam.appIds.forEach((id) => {
        const chip = document.createElement('span');
        chip.className = 'game-chip';
        chip.textContent = `${state.steam.appNames[id] || 'App'} (${id})`;
        ovList.appendChild(chip);
    });

    if (!steamDirty) {
        draftSteamIds = [...state.steam.appIds];
        renderSteamGamesGrid();
    }

    renderSpotifyQueue();
    updateLiveTickers();
}

function syncDiscordForms(state) {
    const presetSelect = $('dc-game-preset');
    if (presetSelect.options.length === 0) {
        const customOpt = document.createElement('option');
        customOpt.value = '';
        customOpt.textContent = '— Выбрать игру из каталога Discord —';
        presetSelect.appendChild(customOpt);
        state.discord.presets.forEach((p) => {
            const opt = document.createElement('option');
            opt.value = p.application_id;
            opt.textContent = p.name;
            opt.dataset.name = p.name;
            presetSelect.appendChild(opt);
        });
    }

    $('dc-enabled').checked = Boolean(state.discord.enabled);
    $('dc-game-enabled').checked = Boolean(state.discord.gameEnabled);
    $('dc-spotify-enabled').checked = Boolean(state.discord.spotifyEnabled);
    $('dc-status').value = state.discord.status || 'online';
    $('dc-game-name').value = state.discord.game.name || '';
    $('dc-game-appid').value = state.discord.game.application_id || '';
    $('dc-game-details').value = state.discord.game.details || '';
    $('dc-game-state').value = state.discord.game.state || '';
    presetSelect.value = state.discord.game.application_id || '';

    const elapsedSec = Math.max(0, Math.floor((state.now - state.discord.startTime) / 1000));
    const h = Math.floor(elapsedSec / 3600);
    const m = Math.floor((elapsedSec % 3600) / 60);
    const s = elapsedSec % 60;
    $('ov-h').value = h; $('ov-m').value = m; $('ov-s').value = s;
    $('dc-h').value = h; $('dc-m').value = m; $('dc-s').value = s;
}

function renderSpotifyQueue() {
    if (!appState) return;
    const container = $('sp-queue-list');
    container.replaceChildren();
    const q = trackFilter.trim().toLowerCase();
    const tracks = appState.spotify.tracks || [];
    const activeIdx = appState.spotify.currentTrack ? appState.spotify.currentTrack.index : -1;

    let renderedCount = 0;
    tracks.forEach((t, idx) => {
        if (q && !t.title.toLowerCase().includes(q) && !t.artist.toLowerCase().includes(q)) return;
        renderedCount++;

        const row = document.createElement('div');
        row.className = `track-row${idx === activeIdx ? ' is-active' : ''}`;

        const img = document.createElement('img');
        img.className = 'track-thumb';
        img.loading = 'lazy';
        img.alt = '';
        img.src = getSpotifyCoverUrl(t.imageId);
        row.appendChild(img);

        const info = document.createElement('div');
        info.className = 'track-info';
        const nameEl = document.createElement('div');
        nameEl.className = 'track-name';
        nameEl.textContent = `${idx + 1}. ${t.title}`;
        const subEl = document.createElement('div');
        subEl.className = 'track-sub';
        subEl.textContent = `${t.artist} · ${fmtMS((t.duration || 180000) / 1000)}`;
        info.append(nameEl, subEl);
        row.appendChild(info);

        const actions = document.createElement('div');
        actions.className = 'track-actions';

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'mini-btn';
        playBtn.title = 'Включить сейчас';
        playBtn.setAttribute('aria-label', `Включить ${t.title}`);
        playBtn.textContent = idx === activeIdx ? 'LIVE' : 'Пуск';
        playBtn.addEventListener('click', () => runSpotifyControl({ action: 'play', index: idx }));
        actions.appendChild(playBtn);

        if (idx > 0) {
            const upBtn = document.createElement('button');
            upBtn.type = 'button';
            upBtn.className = 'mini-btn';
            upBtn.title = 'Поднять выше';
            upBtn.setAttribute('aria-label', `Поднять ${t.title} выше`);
            upBtn.textContent = '↑';
            upBtn.addEventListener('click', () => moveTrack(idx, idx - 1));
            actions.appendChild(upBtn);
        }

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'mini-btn danger';
        delBtn.title = 'Удалить трек';
        delBtn.setAttribute('aria-label', `Удалить ${t.title}`);
        delBtn.textContent = '×';
        delBtn.addEventListener('click', () => removeTrack(idx));
        actions.appendChild(delBtn);

        row.appendChild(actions);
        container.appendChild(row);
    });

    if (renderedCount === 0) {
        const empty = document.createElement('p');
        empty.className = 'text-muted';
        empty.textContent = tracks.length === 0 ? 'Список треков пуст.' : 'Ничего не найдено по фильтру.';
        container.appendChild(empty);
    }
}

function renderSteamGamesGrid() {
    if (!appState) return;
    const grid = $('st-games-grid');
    grid.replaceChildren();
    $('st-apps-subtitle').textContent = `Выбрано ${draftSteamIds.length} из 32${steamDirty ? ' (есть несохранённые изменения)' : ''}`;

    const names = appState.steam.appNames || {};
    draftSteamIds.forEach((id) => {
        const card = document.createElement('div');
        card.className = 'steam-game-card';

        const img = document.createElement('img');
        img.className = 'steam-game-banner';
        img.loading = 'lazy';
        img.alt = names[id] || `App ${id}`;
        img.src = `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${id}/header.jpg`;
        img.onerror = () => { img.src = STEAM_FALLBACK_SVG; };
        card.appendChild(img);

        const body = document.createElement('div');
        body.className = 'steam-game-body';

        const meta = document.createElement('div');
        meta.className = 'steam-game-meta';
        const titleEl = document.createElement('div');
        titleEl.className = 'steam-game-title';
        titleEl.textContent = names[id] || `Steam App ${id}`;
        const idEl = document.createElement('div');
        idEl.className = 'steam-game-id';
        idEl.textContent = `AppID: ${id}`;
        meta.append(titleEl, idEl);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'mini-btn danger';
        delBtn.setAttribute('aria-label', `Убрать ${names[id] || id}`);
        delBtn.textContent = '×';
        delBtn.addEventListener('click', () => {
            draftSteamIds = draftSteamIds.filter((x) => x !== id);
            steamDirty = true;
            renderSteamGamesGrid();
        });

        body.append(meta, delBtn);
        card.appendChild(body);
        grid.appendChild(card);
    });

    if (draftSteamIds.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'text-muted';
        empty.textContent = 'Нет выбранных игр. Найдите игры слева или добавьте по AppID.';
        grid.appendChild(empty);
    }
}

function renderSearchItems(containerId, items, onPick, emptyLabel) {
    const el = $(containerId);
    el.replaceChildren();
    if (!items || items.length === 0) {
        const p = document.createElement('p');
        p.className = 'text-muted';
        p.textContent = emptyLabel;
        el.appendChild(p);
        return;
    }

    items.forEach((item) => {
        const row = document.createElement('div');
        row.className = 'search-row';
        const meta = document.createElement('div');
        meta.className = 'search-row-meta';
        const t = document.createElement('div');
        t.className = 'search-row-title';
        t.textContent = item.name;
        const sub = document.createElement('div');
        sub.className = 'text-muted small-meta';
        sub.textContent = `ID: ${item.id || item.application_id}`;
        meta.append(t, sub);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-secondary btn-sm';
        btn.textContent = 'Выбрать';
        btn.addEventListener('click', () => onPick(item));

        row.append(meta, btn);
        el.appendChild(row);
    });
}

async function refreshState() {
    try {
        const data = await api('/api/state');
        renderState(data);
    } catch {}
}

async function refreshLogs() {
    try {
        const data = await api('/api/logs');
        $('logs-output').textContent = (data.logs || []).join('\n') || 'Логи пусты.';
    } catch (err) {
        $('logs-output').textContent = `Ошибка загрузки логов: ${err.message}`;
    }
}

async function refreshAll(initial = false) {
    await refreshState();
    if (initial && appState) {
        // Populate default popular Steam games in search panel for quick 1-click adding
        renderSearchItems(
            'st-search-results',
            appState.steam.presets,
            (item) => addSteamAppToDraft(item.id, item.name),
            'Введите название для поиска.'
        );
    }
}

async function setTimer(hours, minutes, seconds) {
    try {
        const data = await api('/api/discord/timer', {
            method: 'POST',
            body: { hours: Number(hours) || 0, minutes: Number(minutes) || 0, seconds: Number(seconds) || 0 }
        });
        discordFormInitialized = false;
        renderState(data.state);
        showToast('Таймер Discord обновлён');
    } catch (err) {
        showToast(err.message, 'err');
    }
}

async function saveDiscordSettings(patch) {
    try {
        const data = await api('/api/discord/settings', { method: 'POST', body: patch });
        discordFormInitialized = false;
        renderState(data.state);
        showToast('Настройки Discord сохранены');
    } catch (err) {
        showToast(err.message, 'err');
    }
}

async function runSpotifyControl(payload) {
    try {
        const data = await api('/api/spotify/control', { method: 'POST', body: payload });
        renderState(data.state);
        showToast('Плеер Spotify обновлён');
    } catch (err) {
        showToast(err.message, 'err');
    }
}

async function moveTrack(from, to) {
    try {
        const data = await api('/api/spotify/tracks/move', { method: 'POST', body: { from, to } });
        renderState(data.state);
    } catch (err) {
        showToast(err.message, 'err');
    }
}

async function removeTrack(index) {
    try {
        const data = await api('/api/spotify/tracks/remove', { method: 'POST', body: { index } });
        renderState(data.state);
        showToast('Трек удалён');
    } catch (err) {
        showToast(err.message, 'err');
    }
}

function addSteamAppToDraft(id, name) {
    const numId = parseInt(id, 10);
    if (!Number.isInteger(numId) || numId <= 0) return;
    if (draftSteamIds.includes(numId)) {
        showToast(`Игра ${name || numId} уже в списке`, 'err');
        return;
    }
    if (draftSteamIds.length >= 32) {
        showToast('Достигнут лимит Steam: максимум 32 игры одновременно', 'err');
        return;
    }
    draftSteamIds.push(numId);
    if (name && appState) appState.steam.appNames[numId] = name;
    steamDirty = true;
    renderSteamGamesGrid();
    showToast(`Добавлено: ${name || numId}. Нажмите «Применить и запустить».`);
}

async function saveSteamApps() {
    try {
        const data = await api('/api/steam/apps', {
            method: 'POST',
            body: {
                appIds: draftSteamIds,
                appNames: appState?.steam?.appNames || {}
            }
        });
        steamDirty = false;
        renderState(data.state);
        showToast(`Запущено ${draftSteamIds.length} игр в Steam`);
    } catch (err) {
        showToast(err.message, 'err');
    }
}

async function submitGuardCode(code) {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return;
    try {
        const data = await api('/api/steam/guard', { method: 'POST', body: { code: clean } });
        $('banner-guard-input').value = '';
        $('st-guard-code').value = '';
        showToast(data.message || 'Код отправлен в Steam');
        setTimeout(refreshState, 2500);
    } catch (err) {
        showToast(err.message, 'err');
    }
}

function bindEvents() {
    // Password show/hide toggles
    document.querySelectorAll('.toggle-secret').forEach((btn) => {
        btn.addEventListener('click', () => {
            const input = $(btn.dataset.target);
            if (!input) return;
            input.type = input.type === 'password' ? 'text' : 'password';
        });
    });

    // Auth Login / Logout
    $('login-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = $('login-error');
        const submitBtn = $('login-submit');
        errEl.hidden = true;
        submitBtn.disabled = true;

        try {
            await api('/api/auth/login', {
                method: 'POST',
                body: { password: $('login-password').value }
            });
            $('login-password').value = '';
            switchScreen(true);
        } catch (err) {
            errEl.textContent = err.message;
            errEl.hidden = false;
        } finally {
            submitBtn.disabled = false;
        }
    });

    $('logout-btn').addEventListener('click', async () => {
        await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
        switchScreen(false);
    });

    // Navigation & Jump buttons
    document.querySelectorAll('.nav-item').forEach((btn) => {
        btn.addEventListener('click', () => selectTab(btn.dataset.tab));
    });
    document.querySelectorAll('[data-jump-tab]').forEach((btn) => {
        btn.addEventListener('click', () => selectTab(btn.dataset.jumpTab));
    });

    // Banner Steam Guard
    $('banner-guard-form').addEventListener('submit', (e) => {
        e.preventDefault();
        submitGuardCode($('banner-guard-input').value);
    });

    // Overview Quick Discord Timer & Toggles
    $('quick-timer-form').addEventListener('submit', (e) => {
        e.preventDefault();
        setTimer($('ov-h').value, $('ov-m').value, $('ov-s').value);
    });

    document.querySelectorAll('.quick-time-btn').forEach((btn) => {
        btn.addEventListener('click', () => setTimer(btn.dataset.h, btn.dataset.m, btn.dataset.s));
    });

    $('ov-toggle-game').addEventListener('change', (e) => {
        saveDiscordSettings({ gameEnabled: e.target.checked });
    });

    $('ov-toggle-spotify').addEventListener('change', (e) => {
        saveDiscordSettings({ spotifyEnabled: e.target.checked });
    });

    $('ov-sp-load-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const url = $('ov-sp-url').value.trim();
        if (!url) return;
        try {
            const data = await api('/api/spotify/load', { method: 'POST', body: { url } });
            $('ov-sp-url').value = '';
            renderState(data.state);
            showToast(`Загружено ${data.state.spotify.tracks.length} треков`);
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('ov-steam-toggle').addEventListener('click', async () => {
        const action = appState?.steam?.enabled ? 'pause' : 'resume';
        try {
            const data = await api('/api/steam/control', { method: 'POST', body: { action } });
            renderState(data.state);
            showToast(action === 'pause' ? 'Бустер Steam поставлен на паузу' : 'Бустер Steam запущен');
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    // Discord Tab Events
    $('dc-timer-form').addEventListener('submit', (e) => {
        e.preventDefault();
        setTimer($('dc-h').value, $('dc-m').value, $('dc-s').value);
    });

    document.querySelectorAll('.dc-preset-btn').forEach((btn) => {
        btn.addEventListener('click', () => setTimer(btn.dataset.h, btn.dataset.m, btn.dataset.s));
    });

    $('dc-game-preset').addEventListener('change', (e) => {
        const opt = e.target.selectedOptions[0];
        if (!opt || !opt.value) return;
        $('dc-game-name').value = opt.dataset.name || opt.textContent;
        $('dc-game-appid').value = opt.value;
    });

    $('dc-settings-form').addEventListener('submit', (e) => {
        e.preventDefault();
        saveDiscordSettings({
            enabled: $('dc-enabled').checked,
            gameEnabled: $('dc-game-enabled').checked,
            spotifyEnabled: $('dc-spotify-enabled').checked,
            status: $('dc-status').value,
            game: {
                name: $('dc-game-name').value,
                application_id: $('dc-game-appid').value,
                details: $('dc-game-details').value,
                state: $('dc-game-state').value
            }
        });
    });

    $('dc-search-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const q = $('dc-search-q').value.trim();
        try {
            const data = await api(`/api/discord/search-games?q=${encodeURIComponent(q)}`);
            renderSearchItems(
                'dc-search-results',
                data.items,
                (item) => {
                    $('dc-game-name').value = item.name;
                    $('dc-game-appid').value = item.application_id;
                    showToast(`Выбрано: ${item.name}. Нажмите «Сохранить настройки Discord».`);
                },
                'Игры в каталоге Discord не найдены.'
            );
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('dc-token-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const token = $('dc-new-token').value.trim();
        if (!token) return;
        try {
            const data = await api('/api/discord/token', { method: 'POST', body: { token } });
            $('dc-new-token').value = '';
            renderState(data.state);
            showToast('Токен Discord заменён, подключаемся...');
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('dc-reconnect-btn').addEventListener('click', async () => {
        try {
            const data = await api('/api/discord/reconnect', { method: 'POST' });
            renderState(data.state);
            showToast('Переподключение к Discord...');
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    // Spotify Tab Events
    document.querySelectorAll('.sp-cmd').forEach((btn) => {
        btn.addEventListener('click', () => runSpotifyControl({ action: btn.dataset.action }));
    });
    document.querySelectorAll('.sp-mode-btn').forEach((btn) => {
        btn.addEventListener('click', () => runSpotifyControl({ action: 'mode', mode: btn.dataset.mode }));
    });

    $('sp-load-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            const data = await api('/api/spotify/load', { method: 'POST', body: { url: $('sp-load-url').value } });
            $('sp-load-url').value = '';
            renderState(data.state);
            showToast(`Плейлист/альбом загружен (${data.state.spotify.tracks.length} треков)`);
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('sp-add-url-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const url = $('sp-track-url').value.trim();
        if (!url) return;
        try {
            const data = await api('/api/spotify/tracks/add', { method: 'POST', body: { url } });
            $('sp-track-url').value = '';
            renderState(data.state);
            showToast(`Добавлен трек: ${data.track.title}`);
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('sp-add-manual-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            const data = await api('/api/spotify/tracks/add', {
                method: 'POST',
                body: {
                    title: $('sp-man-title').value,
                    artist: $('sp-man-artist').value,
                    durationSec: $('sp-man-sec').value,
                    imageId: $('sp-man-img').value
                }
            });
            $('sp-man-title').value = '';
            $('sp-man-artist').value = '';
            renderState(data.state);
            showToast(`Добавлен трек: ${data.track.title}`);
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('sp-filter').addEventListener('input', (e) => {
        trackFilter = e.target.value;
        renderSpotifyQueue();
    });

    // Steam Tab Events
    $('st-persona').addEventListener('change', async (e) => {
        try {
            const data = await api('/api/steam/control', { method: 'POST', body: { action: 'persona', persona: e.target.value } });
            renderState(data.state);
            showToast('Статус профиля Steam обновлён');
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('st-pause-btn').addEventListener('click', async () => {
        try {
            const data = await api('/api/steam/control', { method: 'POST', body: { action: 'pause' } });
            renderState(data.state);
            showToast('Бустер Steam поставлен на паузу');
        } catch (err) { showToast(err.message, 'err'); }
    });

    $('st-resume-btn').addEventListener('click', async () => {
        try {
            const data = await api('/api/steam/control', { method: 'POST', body: { action: 'resume' } });
            renderState(data.state);
            showToast('Бустер Steam возобновлён');
        } catch (err) { showToast(err.message, 'err'); }
    });

    $('st-relogin-btn').addEventListener('click', async () => {
        try {
            const data = await api('/api/steam/control', { method: 'POST', body: { action: 'relogin' } });
            renderState(data.state);
            showToast('Запущен перезаход в Steam...');
        } catch (err) { showToast(err.message, 'err'); }
    });

    $('st-guard-form').addEventListener('submit', (e) => {
        e.preventDefault();
        submitGuardCode($('st-guard-code').value);
    });

    $('st-fetch-token-btn').addEventListener('click', async () => {
        try {
            const data = await api('/api/steam/refresh-token');
            const box = $('st-token-box');
            box.hidden = false;
            box.value = data.refreshToken || 'Токен ещё не получен (войдите через Steam Guard)';
            if (data.refreshToken && navigator.clipboard) {
                await navigator.clipboard.writeText(data.refreshToken).catch(() => {});
                showToast('STEAM_REFRESH_TOKEN скопирован в буфер');
            }
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('st-search-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const q = $('st-search-q').value.trim();
        try {
            const data = await api(`/api/steam/search?q=${encodeURIComponent(q)}`);
            renderSearchItems(
                'st-search-results',
                data.items,
                (item) => addSteamAppToDraft(item.id, item.name),
                'Игры в Steam Store не найдены.'
            );
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('st-add-id-form').addEventListener('submit', (e) => {
        e.preventDefault();
        addSteamAppToDraft($('st-add-appid').value, $('st-add-appname').value);
        $('st-add-appid').value = '';
        $('st-add-appname').value = '';
    });

    $('st-save-apps-btn').addEventListener('click', saveSteamApps);

    // System Tab Events
    $('logs-refresh-btn').addEventListener('click', refreshLogs);
    $('logs-clear-btn').addEventListener('click', async () => {
        await api('/api/logs/clear', { method: 'POST' });
        refreshLogs();
        showToast('Логи очищены');
    });

    $('sys-export-btn').addEventListener('click', async () => {
        try {
            const data = await api('/api/export');
            const blob = new Blob([JSON.stringify(data.config, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `clouddeck-backup-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(a.href);
            showToast('Файл бэкапа скачан');
        } catch (err) {
            showToast(err.message, 'err');
        }
    });

    $('sys-import-input').addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const txt = await file.text();
            const parsed = JSON.parse(txt);
            const data = await api('/api/import', { method: 'POST', body: { config: parsed } });
            steamDirty = false;
            discordFormInitialized = false;
            renderState(data.state);
            showToast('Настройки успешно восстановлены из бэкапа');
        } catch (err) {
            showToast(`Ошибка импорта: ${err.message}`, 'err');
        } finally {
            e.target.value = '';
        }
    });

    // Browser Auto-Vault Restore Banner
    const restoreBtn = $('restore-vault-btn');
    if (restoreBtn) {
        restoreBtn.addEventListener('click', async () => {
            const vault = readBrowserVault();
            if (!vault) return;
            try {
                const data = await api('/api/import', { method: 'POST', body: { config: vault } });
                steamDirty = false;
                discordFormInitialized = false;
                restoreBannerDismissed = false;
                renderState(data.state);
                showToast('Игры Steam, песни Spotify и настройки восстановлены');
            } catch (err) {
                showToast(`Ошибка восстановления: ${err.message}`, 'err');
            }
        });
    }
    const dismissBtn = $('dismiss-vault-btn');
    if (dismissBtn) {
        dismissBtn.addEventListener('click', () => {
            restoreBannerDismissed = true;
            const banner = $('alert-restore-backup');
            if (banner) banner.hidden = true;
        });
    }

    $('sys-copy-env-btn').addEventListener('click', async () => {
        if (!appState) return;
        try {
            const exported = await api('/api/export');
            const offsetHours = Math.max(0, ((appState.now - appState.discord.startTime) / 3600000)).toFixed(2);
            const lines = [
                `STEAM_APP_IDS=${appState.steam.appIds.join(',')}`,
                `SPOTIFY_PLAYLIST_ID=${appState.spotify.playlistId}`,
                `DISCORD_OFFSET_HOURS=${offsetHours}`,
                `CLOUDDECK_CONFIG_B64=${exported.envB64}`
            ].join('\n');
            const box = $('sys-env-preview');
            box.hidden = false;
            box.value = lines;
            if (navigator.clipboard) {
                navigator.clipboard.writeText(lines).catch(() => {});
            }
            showToast('Переменные с полным бэкапом (CLOUDDECK_CONFIG_B64) скопированы');
        } catch (err) {
            showToast(err.message, 'err');
        }
    });
}

async function boot() {
    bindEvents();
    try {
        const me = await api('/api/auth/me');
        switchScreen(Boolean(me.authenticated));
    } catch {
        switchScreen(false);
    }
}

boot();