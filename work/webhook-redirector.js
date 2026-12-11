const axios = require('axios');
const fs = require('fs');
const path = require('path');

const MAP_FILE = path.join(__dirname, '../webhook-map.json');

function saveMap(map) {
    try {
        fs.writeFileSync(MAP_FILE, JSON.stringify(map, null, 4), 'utf-8');
        return true;
    } catch (err) {
        console.error('Error saving webhook-map.json:', err);
        return false;
    }
}

function validatePayload(payload) {
    if (typeof payload !== 'object' || payload === null) {
        return { valid: false, error: 'Payload must be an object' };
    }

    for (const [phone, config] of Object.entries(payload)) {
        if (!phone || typeof phone !== 'string') {
            return { valid: false, error: 'Phone number must be a non-empty string' };
        }

        if (!config || typeof config !== 'object') {
            return { valid: false, error: `Config for ${phone} must be an object` };
        }

        if (!config.url || typeof config.url !== 'string') {
            return { valid: false, error: `URL is required for ${phone}` };
        }

        if (config.method && !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(config.method.toUpperCase())) {
            return { valid: false, error: `Invalid HTTP method for ${phone}` };
        }

        if (config.headers && typeof config.headers !== 'object') {
            return { valid: false, error: `Headers for ${phone} must be an object` };
        }
    }

    return { valid: true };
}

function updateMap(newEntries) {
    const currentMap = loadMap();
    
    for (const [phone, config] of Object.entries(newEntries)) {
        currentMap[phone] = {
            url: config.url,
            method: config.method || 'POST',
            ...(config.headers && { headers: config.headers })
        };
    }

    return saveMap(currentMap) ? currentMap : null;
}

function loadMap() {
    try {
        if (!fs.existsSync(MAP_FILE)) {
            return {};
        }
        const content = fs.readFileSync(MAP_FILE, 'utf-8');
        return JSON.parse(content);
    } catch (err) {
        console.error('Error loading webhook-map.json:', err);
        return {};
    }
}

async function redirectIfNeeded(phone, body) {
    const map = loadMap();
    const config = map[phone];

    if (!config || !config.url) {
        return false;
    }

    try {
        const options = {
            method: config.method || 'POST',
            url: config.url,
            data: body
        };

        if (config.headers) {
            options.headers = config.headers;
        }

        await axios(options);
        console.log(`✅ Redirected webhook for ${phone} to ${config.url}`);
        return true;
    } catch (err) {
        console.error(`❌ Error redirecting webhook for ${phone}:`, err.message);
        return false;
    }
}

module.exports = {
    redirectIfNeeded,
    validatePayload,
    updateMap
};