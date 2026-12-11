const axios = require('axios');
const RcsUtils = require('./rcs_utils');
const Config = require('../config')
const DB = require('./db');
const QRCode = require('qrcode');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });
const { validatePayload, updateMap } = require('./webhook-redirector');

function action(app) {

    // Store map in memory
    /**
     * Send something like this:
        {
            "14155552671": {
                "url": "https://another-server.com/callback",
                "method": "POST",
                "headers": {
                    "Authorization": "Bearer your-token-here",
                    "X-Custom-Header": "value"
                }
            }
        }
     */
    app.post('/map', async (req, res) => {    
        const validation = validatePayload(req.body);
        if (!validation.valid) {
            return res.status(400).json({ error: validation.error });
        }

        const updatedMap = updateMap(req.body);
        if (!updatedMap) {
            return res.status(500).json({ error: 'Failed to save webhook map' });
        }

        res.json({ success: true, map: updatedMap });
    })

}

module.exports = {
    action
}