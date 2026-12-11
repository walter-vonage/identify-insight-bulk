const axios = require('axios');
const RcsUtils = require('./rcs_utils');
const Config = require('../config')
const DB = require('./db');
const QRCode = require('qrcode');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });

function action(app) {

    // Root
    app.get('/', async (req, res) => {
        res.render('index', { config: Config });
    })

    // Send RCS message to any number
    app.get('/send/:phone', async (req, res) => {
        const phone = req.params.phone;
        if (phone) {
            RcsUtils.sendRCSText(phone, 'Welcome to Vonage Demos!', null, () => {
                res.status(200).json({ success: true });
            })
        } else {
            res.status(200).json({ success: false, message: 'No phone provided' });
        }
    })
    
    // Send RCS message to any number with a custom body
    app.post('/send', async (req, res) => {
        if (!req.body) {
            return res.status(200).json({ 
                success: false, 
                message: 'You need to send a Vonage payload for RCS' 
            });
        }
        RcsUtils.sendRCS(req.body, () => {
            res.status(200).json({ 
                success: true 
            });
        })
    })

    // QR generator endpoint from index.ejs
    app.get('/qr', async (req, res) => {
        try {
            const nameRaw = (req.query.name || '').toString().trim();
            const phoneRaw = (req.query.phone || '').toString().trim();
            
            const name = nameRaw || 'Guest';
            const sender = Config.data.SENDER_ID; // e.g. "447700900000"
            const body = `Hello ${name}`;

            // Store/overwrite name for this phone (if provided)
            await DB.upsertContact(phoneRaw, name);

            const target = `sms:${sender}@rbm.goog?body=${encodeURIComponent(body)}`;

            res.set('Content-Type', 'image/png');
            await QRCode.toFileStream(res, target, { margin: 1, width: 512 });
        } catch (err) {
            console.error('QR generation failed:', err);
            res.status(500).send('QR generation failed');
        }
    });

    app.get('/changewh', async (req, res) => {
        const appId = "1e38efc1-cc18-4c9e-81a4-b119e7162a8c";
        const jwtToken = generateJWT();
    
        try {
            const response = await axios.put(
                `https://api.nexmo.com/v2/applications/${appId}`,
                {
                    name: "Dreamforce",
                    capabilities: {
                        messages: {
                            webhooks: {
                                inbound_url: {
                                    address: "https://yourdomain.com/inbound",
                                    http_method: "POST"
                                },
                                status_url: {
                                    address: "https://yourdomain.com/status",
                                    http_method: "POST"
                                }
                            }
                        }
                    }
                },
                {
                    headers: {
                        "Authorization": `Bearer ${jwtToken}`,
                        "Content-Type": "application/json"
                    }
                }
            );
    
            console.log("✅ Webhooks updated:", response.data);
            res.status(200).json({success:true})
        } catch (error) {
            console.error("❌ Error updating webhooks:", error.response?.data || error.message);
            res.status(200).json({success:false})
        }
    })

    // Validate if phone is RCS valid
    //  POST /capability-check
    //  body: CSV file with headers: phone,country
    app.post('/capability-check', upload.single('csvFile'), async (req, res) => {
        try {
            let body = [];

            if (req.file) {
                // Parse CSV file
                const csvContent = req.file.buffer.toString('utf-8');
                const lines = csvContent.split('\n').map(line => line.trim()).filter(line => line);
                
                // Skip header row
                for (let i = 1; i < lines.length; i++) {
                    const [phone, country] = lines[i].split(',').map(s => s.trim());
                    if (phone) {
                        body.push({ phone, country: country || '' });
                    }
                }
            } else {
                // Fallback to JSON body
                body = req.body;
            }

            if (!Array.isArray(body) || body.length === 0) {
                return res.status(400).json({ success: false, message: 'Nothing to check' });
            }

            const jobId = Date.now().toString();
            
            // Start processing in background
            processCapabilityCheck(jobId, body);
            
            // Return job ID immediately
            return res.status(200).json({ 
                success: true, 
                jobId, 
                status: 'processing',
                total: body.length
            });
        } catch (err) {
            console.error('capability-check error:', err);
            return res.status(500).json({ 
                success: false, 
                message: 'Internal error' 
            });
        }
    });

    // Check job status
    app.get('/capability-check/:jobId', (req, res) => {
        const status = getJobStatus(req.params.jobId);
        if (!status) {
            return res.status(404).json({ success: false, message: 'Job not found' });
        }
        res.status(200).json({ success: true, ...status });
    });

    // Download CSV template
    app.get('/capability-check-template', (req, res) => {
        const csvContent = 'phone,country\n14155552671,US\n447700900000,GB';
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="capability-check-template.csv"');
        res.send(csvContent);
    });
    
}

function generateJWT() {
    if (Config.data.DEV) {
        return Config.data.JWT;
    } else {
        return tokenGenerate(applicationId, privateKey, {
            exp: Math.floor(Date.now() / 1000) + 8 * 60 * 60, // 8 hours
        })
    }
}

function normalizeMsisdn(input) {
    if (input == null) return null;
    const digits = String(input).replace(/\D/g, '');
    // very light sanity check; adjust to your policy (E.164 without '+')
    if (digits.length < 8) return null;
    // accept both 00-prefix and plain national/international—keep digits only
    return digits.startsWith('00') ? digits.slice(2) : digits;
}

async function mapWithConcurrency(items, limit, fn) {
    const out = new Array(items.length);
    let i = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (true) {
            const idx = i++;
            if (idx >= items.length) break;
            try {
                out[idx] = await fn(items[idx]);
            } catch (e) {
                out[idx] = { ok: false, status: 0, error: { message: String(e) } };
            }
        }
    });
    await Promise.all(workers);
    return out;
}

// Job storage
const jobs = new Map();

// Background processing
async function processCapabilityCheck(jobId, phones) {
    jobs.set(jobId, { 
        status: 'processing', 
        progress: 0, 
        total: phones.length,
        results: []
    });

    const CONCURRENCY = 8;
    const results = [];

    try {
        let processed = 0;
        await mapWithConcurrency(phones, CONCURRENCY, async ({ phone, country }) => {
            const r = await RcsUtils.checkNumber(phone, country);
            const result = {
                phone,
                country,
                ok: r.ok,
                status: r.status,
                data: r.data,
                error: r.error
            };
            results.push(result);
            processed++;
            
            // Update progress
            jobs.set(jobId, {
                status: 'processing',
                progress: processed,
                total: phones.length,
                results: results.slice()
            });
            
            return result;
        });

        jobs.set(jobId, { 
            status: 'completed', 
            progress: phones.length,
            total: phones.length,
            results 
        });
    } catch (err) {
        jobs.set(jobId, { 
            status: 'failed', 
            progress: results.length,
            total: phones.length,
            error: err.message,
            results 
        });
    }
}

function getJobStatus(jobId) {
    return jobs.get(jobId);
}

module.exports = {
    action
}