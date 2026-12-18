/**
 * Spotify metadata & cover-art resolver for playlists, albums, and single tracks.
 * Uses Spotify's public Embed JSON and oEmbed endpoints without needing OAuth keys.
 */

function parseSpotifyUrl(input) {
    const clean = String(input || '').trim();
    if (!clean) return null;

    const match = clean.match(/(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?|spotify:)(playlist|album|track)[/:]([a-zA-Z0-9]+)/i);
    if (match) {
        return { kind: match[1].toLowerCase(), id: match[2] };
    }
    if (/^[a-zA-Z0-9]{15,30}$/.test(clean)) {
        return { kind: 'playlist', id: clean };
    }
    return null;
}

function extractImageId(url) {
    if (!url || typeof url !== 'string') return '';
    const parts = url.split('/');
    return parts[parts.length - 1] || '';
}

function extractIdFromUri(uri, fallbackId) {
    if (uri && uri.includes(':')) {
        return uri.split(':').pop();
    }
    return fallbackId || '';
}

async function fetchTrackOembed(trackId) {
    try {
        const res = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/track/${trackId}`, {
            signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) return null;
        const data = await res.json();
        return {
            title: data.title || '',
            imageId: extractImageId(data.thumbnail_url)
        };
    } catch {
        return null;
    }
}

async function hydrateCoverArt(tracks) {
    const batchSize = 10;
    for (let i = 0; i < tracks.length; i += batchSize) {
        const batch = tracks.slice(i, i + batchSize);
        await Promise.all(batch.map(async (track) => {
            if (track.imageId || !track.trackId) return;
            const info = await fetchTrackOembed(track.trackId);
            if (info && info.imageId) {
                track.imageId = info.imageId;
            }
        }));
    }
}

async function fetchEmbedEntity(kind, id) {
    const res = await fetch(`https://open.spotify.com/embed/${kind}/${id}`, {
        signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) {
        throw new Error(`Spotify HTTP ${res.status}`);
    }
    const html = await res.text();
    const startTag = '<script id="__NEXT_DATA__" type="application/json">';
    const idx = html.indexOf(startTag);
    if (idx === -1) {
        throw new Error('Не удалось найти данные треков в ответе Spotify Embed');
    }
    const endIdx = html.indexOf('</script>', idx);
    const data = JSON.parse(html.substring(idx + startTag.length, endIdx));
    const pageProps = data?.props?.pageProps;
    const entity = pageProps?.state?.data?.entity;
    if (!entity) {
        const status = pageProps?.status || 'unknown';
        throw new Error(`Spotify не вернул треки (статус ${status})`);
    }
    return entity;
}

/**
 * Loads a Spotify playlist or album and resolves track list + cover art IDs.
 */
async function loadSpotifyCollection(kind, id) {
    const entity = await fetchEmbedEntity(kind, id);
    const trackList = entity.trackList;
    if (!Array.isArray(trackList) || trackList.length === 0) {
        throw new Error('Плейлист или альбом пуст');
    }

    const albumFallbackImageId = extractImageId(entity?.coverArt?.sources?.[0]?.url);
    const parsed = trackList.map((t) => ({
        title: String(t.title || 'Без названия'),
        artist: String(t.subtitle || t.artist || entity.subtitle || 'Unknown'),
        trackId: extractIdFromUri(t.uri, t.id),
        duration: Number(t.duration) > 1000 ? Number(t.duration) : 180000,
        imageId: kind === 'album' ? albumFallbackImageId : ''
    }));

    await hydrateCoverArt(parsed);
    return {
        name: entity.title || entity.name || id,
        tracks: parsed
    };
}

/**
 * Resolves a single Spotify track by ID, falling back to oEmbed if Embed JSON is geo-blocked.
 */
async function fetchSingleTrack(trackId) {
    let title = '';
    let artist = '';
    let duration = 180000;
    let imageId = '';

    try {
        const entity = await fetchEmbedEntity('track', trackId);
        title = entity.title || entity.name || '';
        artist = entity.subtitle || (Array.isArray(entity.artists) ? entity.artists.map((a) => a.name).join(', ') : '') || '';
        if (Number(entity.duration) > 1000) duration = Number(entity.duration);
        imageId = extractImageId(entity?.coverArt?.sources?.[0]?.url);
    } catch {
        // Geo-blocked or transient embed error: fall back to oEmbed below.
    }

    if (!title || !imageId) {
        const oembed = await fetchTrackOembed(trackId);
        if (oembed) {
            if (!title) title = oembed.title;
            if (!imageId) imageId = oembed.imageId;
        }
    }

    if (!title) {
        throw new Error('Не удалось получить информацию о треке Spotify');
    }

    return {
        title,
        artist: artist || 'Spotify Track',
        trackId,
        duration,
        imageId
    };
}

module.exports = {
    parseSpotifyUrl,
    loadSpotifyCollection,
    fetchSingleTrack
};