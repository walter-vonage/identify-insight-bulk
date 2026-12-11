const axios = require('axios');
const Config = require('../config')
const { tokenGenerate } = require('@vonage/jwt')
const privateKey = process.env.VCR_PRIVATE_KEY;
const applicationId = process.env.VCR_API_APPLICATION_ID;

//  THIS IS FOR FUNCTION "checkNumber"
// Simple in-memory cache (msisdn -> { data, expiresAt })
const CACHE_TTL_MS = 60_000; // 1 minute
const cache = new Map();
function getFromCache(key) {
    const hit = cache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.data;
    cache.delete(key);
    return null;
}
function putInCache(key, data) {
    cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}
function backoff(iter) {
    const ms = Math.min(2000, 250 * Math.pow(2, iter - 1)); // 250, 500, 1000, cap 2s
    return new Promise(r => setTimeout(r, ms));
}
function shapeAxiosError(resp) {
    let detail = undefined;
    try {
        detail = typeof resp.data === 'object' ? resp.data : String(resp.data);
    } catch (_) {
        detail = undefined;
    }
    return {
        message: 'Request failed',
        detail
    };
}
const http = axios.create({
    baseURL: 'https://api.nexmo.com',
    timeout: 10_000, // 10s
    validateStatus: () => true // we handle status codes manually
});

function sendRCSText(to, message, webhook_url, callback) {
    const from = Config.data.FROM;
    if (!from || !to) {
        console.log('sendRCSText - Returning false')
        callback({
            success: false,
            message: 'Invalid data'
        })
        return false;
    }
    let data = JSON.stringify({
        "message_type": "text",
        "text": message,
        "to": to,
        "from": from,
        "channel": "rcs"
    });
    if (webhook_url) {
        data = JSON.stringify({
            "message_type": "text",
            "text": message,
            "to": to,
            "from": from,
            "channel": "rcs",
            "webhook_url": webhook_url
        });
    }
    sendRCS(data, callback);
}

function sendRCSVideo(to, videoUrl, webhook_url, callback) {
    const from = Config.data.FROM;
    if (!from || !to) {
        console.log('sendRCSVideo - Returning false')
        callback({
            success: false,
            message: 'Invalid data'
        })
        return false;
    }
    let data = JSON.stringify({
        "message_type": "video",
        "video": {
            "url": videoUrl
        },
        "to": to,
        "from": from,
        "channel": "rcs"
    });
    if (webhook_url) {
        data = JSON.stringify({
            "message_type": "video",
            "video": {
                "url": videoUrl
            },
            "to": to,
            "from": from,
            "channel": "rcs",
            "webhook_url": webhook_url
        });
    }
    sendRCS(data, callback);
}

function sendRCSButtons(to, message, buttons, webhook_url, callback) {
    const from = Config.data.FROM;
    if (!from || !to || !message) {
        return false;
    }
    const payload = {
        "message_type": "text",
        "text": message,
        "to": to,
        "from": from,
        "channel": "rcs",
        "suggestions": convertSuggestions(buttons)
    };
    if (webhook_url) payload.webhook_url = webhook_url;
    sendRCS(JSON.stringify(payload), callback);
}

function sendRCSCard(to, card, webhook_url, callback) {
    const from = Config.data.FROM;
    if (!from || !to) {
        callback({
            success: false,
            message: 'Invalid data'
        })
        return false;
    }
    const payload = {
        "message_type": "card",
        "card": convertCard(card),
        "to": to,
        "from": from,
        "channel": "rcs",
        "rcs": {
            "card_orientation": "VERTICAL",
            "image_alignment": "LEFT"
        }
    };
    if (webhook_url) payload.webhook_url = webhook_url;
    sendRCS(JSON.stringify(payload), callback);
}

function sendRCSCarousel(to, cards, webhook_url, callback) {
    const from = Config.data.FROM;
    if (!from || !to) {
        callback({
            success: false,
            message: 'Invalid data'
        })
        return false;
    }
    const payload = {
        "message_type": "carousel",
        "carousel": {
            "cards": cards.map(convertCard)
        },
        "to": to,
        "from": from,
        "channel": "rcs",
        "rcs": {
            "card_width": "MEDIUM"
        }
    };
    if (webhook_url) payload.webhook_url = webhook_url;
    sendRCS(JSON.stringify(payload), callback);
}

function sendLocationShareRequest(to, message, webhook_url, callback) {
    const from = Config.data.FROM;
    if (!from || !to) {
        callback({
            success: false,
            message: 'Invalid data'
        })
        return false;
    }
    const payload = {
        "message_type": "text",
        "text": message,
        "to": to,
        "from": from,
        "channel": "rcs",
        "suggestions": [
            {
                "type": "share_location",
                "text": "Share your location",
                "postback_data": "location_data"
            }
        ]
    };
    if (webhook_url) payload.webhook_url = webhook_url;
    sendRCS(JSON.stringify(payload), callback);
}

function sendCalendarEntry(to, message, webhook_url, callback) {
    const from = Config.data.FROM;
    if (!from || !to) {
        callback({
            success: false,
            message: 'Invalid data'
        })
        return false;
    }
    const payload = {
        "message_type": "text",
        "text": message,
        "to": to,
        "from": from,
        "channel": "rcs",
        "suggestions": [
            {
                "type": "create_calendar_event",
                "text": "Save to calendar",
                "postback_data": "calendar_entry_clicked_christmas",
                "start_time": "2024-12-24T08:00:00+02:00",
                "end_time": "2024-12-26T20:00:00+02:00",
                "title": "Vonage Christmas",
                "description": "Come to Vonage Christmas and get some RCS gifts!\n\nAgenda:\n- 9am: RCS\n- 10am: RCS\n- 11am: RCS\n- Lunch: RCS & Food\n- Afternoon: More RCS and wine!\n\nProst!",
                "fallback_url": "https://www.google.com/calendar"
            }
        ]
    };
    if (webhook_url) payload.webhook_url = webhook_url;
    sendRCS(JSON.stringify(payload), callback);
}


//
//  CONVERSION HELPERS (RBM format -> native Messages API format)
//

/**
 * Converts a single RBM-style suggestion to native Messages API format.
 * 
 * RBM format examples:
 *   { "reply": { "text": "Yes", "postbackData": "yes_1" } }
 *   { "action": { "text": "Open", "postbackData": "open_1", "openUrlAction": { "url": "https://..." } } }
 *   { "action": { "text": "Share", "postbackData": "loc_1", "shareLocationAction": {} } }
 *   { "action": { "text": "Save", "postbackData": "cal_1", "createCalendarEventAction": {...}, "fallbackUrl": "..." } }
 * 
 * Native format examples:
 *   { "type": "reply", "text": "Yes", "postback_data": "yes_1" }
 *   { "type": "open_url", "text": "Open", "postback_data": "open_1", "url": "https://..." }
 *   { "type": "share_location", "text": "Share", "postback_data": "loc_1" }
 *   { "type": "create_calendar_event", "text": "Save", "postback_data": "cal_1", ... }
 */
function convertSuggestion(suggestion) {
    if (suggestion.reply) {
        return {
            type: "reply",
            text: suggestion.reply.text,
            postback_data: suggestion.reply.postbackData
        };
    }
    if (suggestion.action) {
        const action = suggestion.action;
        if (action.openUrlAction) {
            return {
                type: "open_url",
                text: action.text,
                postback_data: action.postbackData,
                url: action.openUrlAction.url
            };
        }
        if (action.shareLocationAction !== undefined) {
            return {
                type: "share_location",
                text: action.text,
                postback_data: action.postbackData
            };
        }
        if (action.createCalendarEventAction) {
            const cal = action.createCalendarEventAction;
            return {
                type: "create_calendar_event",
                text: action.text,
                postback_data: action.postbackData,
                start_time: cal.startTime,
                end_time: cal.endTime,
                title: cal.title,
                description: cal.description,
                fallback_url: action.fallbackUrl || "https://www.google.com/calendar"
            };
        }
        // Fallback: treat unknown actions as open_url if there's a url-like field
        return {
            type: "reply",
            text: action.text,
            postback_data: action.postbackData
        };
    }
    // Already in native format (type field present) — pass through
    return suggestion;
}

/**
 * Converts an array of RBM-style suggestions to native Messages API format.
 */
function convertSuggestions(suggestions) {
    if (!suggestions || !Array.isArray(suggestions)) return [];
    return suggestions.map(convertSuggestion);
}

/**
 * Converts an RBM-style card object to native Messages API card format.
 *
 * RBM format:
 *   { "title": "...", "description": "...", "media": { "height": "MEDIUM", "contentInfo": { "fileUrl": "...", "forceRefresh": "false" } }, "suggestions": [...] }
 *
 * Native format:
 *   { "title": "...", "text": "...", "media_url": "...", "media_height": "MEDIUM", "suggestions": [...] }
 */
function convertCard(card) {
    const native = {};
    if (card.title) native.title = card.title;
    // "text" is REQUIRED in native carousel/card format — default to a space if missing
    native.text = card.description || card.text || " ";
    if (card.media && card.media.contentInfo && card.media.contentInfo.fileUrl) {
        native.media_url = card.media.contentInfo.fileUrl;
        if (card.media.height) native.media_height = card.media.height;
    }
    if (card.suggestions && card.suggestions.length > 0) {
        native.suggestions = convertSuggestions(card.suggestions);
    }
    return native;
}


//
//  INTERNAL
//
function sendRCS(data, callback) {
    try {
        let config = {
            method: 'post',
            maxBodyLength: Infinity,
            url: 'https://api.nexmo.com/v1/messages',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + generateToken()
            },
            data
        };
        axios.request(config).then((response) => {
            console.log(JSON.stringify(response.data));
            callback({
                success: true,
                data: response.data
            })
        }).catch((error) => {
            console.log(error.message);
            callback({
                success: false,
                message: error.message
            })
        });
    } catch (ex) {
        console.log(ex.message);
        callback({
            success: false,
            message: ex.message
        })
    }
}

const generateToken = () => {
    if (Config.data.DEV) {
        return Config.data.JWT;
    } else {
        return tokenGenerate(applicationId, privateKey, {
            exp: Math.floor(Date.now() / 1000) + 8 * 60 * 60, // 8 hours
        })
    }
}

async function checkNumber(msisdn, country) {
    // Cache
    // const cached = getFromCache(msisdn);
    // if (cached) return cached;

    const agentId = Config.data.FROM;
    if (!agentId) {
        return { ok: false, status: 0, error: { message: 'Missing agent id' } };
    }
    if (!country) {
        return { ok: false, status: 0, error: { message: 'Missing country ISO code' } };
    }

    const url = `https://api-eu.vonage.com/v1/channel-manager/rcs/agents/${encodeURIComponent(agentId)}/devices/capabilities`;
    const body = {
        msisdn, country 
    };

    const token = generateToken();

    // up to 3 tries for 429/5xx
    const maxTries = 3;
    for (let attempt = 1; attempt <= maxTries; attempt++) {
        try {
            const resp = await http.post(url, body, {
                headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: 'application/json',
                    'Cache-Control': 'no-cache',
                    'User-Agent': 'VONAGE-RCS/1.0',
                    'Content-Type': 'application/json'
                }
            });
            if (resp.status >= 200 && resp.status < 300) {
                const okRes = { ok: true, status: resp.status, data: resp.data };
                putInCache(msisdn, okRes);
                return okRes;
            }

            // Retry on 429 and 5xx
            if (resp.status === 429 || (resp.status >= 500 && resp.status <= 599)) {
                await backoff(attempt);
                continue;
            }

            // Hard error (4xx not 429)
            return {
                ok: false,
                status: resp.status,
                error: shapeAxiosError(resp)
            };

        } catch (e) {
            // network / timeout: retry
            if (attempt < maxTries) {
                await backoff(attempt);
                continue;
            }
            return { ok: false, status: 0, error: { message: e.message || 'Network error' } };
        }
    }
    
    // Shouldn’t hit
    return { ok: false, status: 0, error: { message: 'Unknown error' } };
}


module.exports = {
    sendRCSText,
    sendRCSVideo,
    sendRCSButtons,
    sendRCSCard,
    sendRCSCarousel,
    sendLocationShareRequest,
    sendCalendarEntry,
    checkNumber,
    sendRCS,
}

