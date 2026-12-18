const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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

module.exports = {
    hashValue,
    loadRuntimeConfig,
    saveRuntimeConfig
};