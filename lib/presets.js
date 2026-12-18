const DISCORD_GAME_PRESETS = [
    { name: 'Wuthering Waves', application_id: '1247227126416146462' },
    { name: 'Zenless Zone Zero', application_id: '1257819671114289184' },
    { name: 'ARKNIGHTS: ENDFIELD', application_id: '1461154307171811401' },
    { name: 'NTE: Neverness to Everness', application_id: '1470616226995765409' },
    { name: 'Punishing: Gray Raven', application_id: '1442737615211069602' },
    { name: 'Genshin Impact', application_id: '762434991303950386' },
    { name: 'Honkai: Star Rail', application_id: '1121201675240210523' },
    { name: 'Counter-Strike 2', application_id: '1158877933042143272' },
    { name: 'Dota 2', application_id: '356875988589740042' },
    { name: 'VALORANT', application_id: '700136079562375258' },
    { name: 'Minecraft', application_id: '1402418491272986635' },
    { name: 'Rust', application_id: '1402418594532298837' },
    { name: 'Apex Legends', application_id: '542075586886107149' },
    { name: 'League of Legends', application_id: '1402418696126992445' },
    { name: 'Cyberpunk 2077', application_id: '787443973538971748' },
    { name: 'ELDEN RING', application_id: '1402418436809953330' },
    { name: 'Terraria', application_id: '1402418344912752671' },
    { name: 'osu!', application_id: '1402418239342120960' }
];

const KNOWN_STEAM_GAMES = {
    3513350: 'Wuthering Waves',
    4162040: 'Zenless Zone Zero',
    4732690: 'Arknights: Endfield',
    4508340: 'Neverness to Everness',
    4125930: 'Punishing: Gray Raven',
    730: 'Counter-Strike 2',
    570: 'Dota 2',
    1172470: 'Apex Legends',
    252490: 'Rust',
    578080: 'PUBG: BATTLEGROUNDS',
    271590: 'Grand Theft Auto V',
    1091500: 'Cyberpunk 2077',
    1245620: 'ELDEN RING',
    2357570: 'Overwatch 2',
    1938090: 'Call of Duty',
    440: 'Team Fortress 2',
    1086940: "Baldur's Gate 3",
    105600: 'Terraria'
};

module.exports = {
    DISCORD_GAME_PRESETS,
    KNOWN_STEAM_GAMES
};