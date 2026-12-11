const express = require('express');
const path = require('path');
const axios = require('axios');
const multer = require('multer');
const { tokenGenerate } = require('@vonage/jwt');

const app = express();
const port = process.env.PORT || 3000;
const upload = multer({ storage: multer.memoryStorage() });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

/**
 * Serve the bulk Number Insight (current carrier) UI as the main page.
 */
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'current-carrier.html'));
});

// ---------------------------------------------------------------------------
// Bulk Number Insight (Vonage Identity Insights - current_carrier)
// ---------------------------------------------------------------------------

// Job storage (in-memory)
const jobs = new Map();

// Rate limiter: max 5 requests per second to stay well below Vonage's limits
const RATE_LIMIT_RPS = 5;
const RATE_INTERVAL_MS = Math.ceil(1000 / RATE_LIMIT_RPS); // 200ms between requests

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function generateJWT(applicationId, privateKey) {
    return tokenGenerate(applicationId, privateKey, {
        exp: Math.floor(Date.now() / 1000) + 8 * 60 * 60, // 8 hours
    });
}

/**
 * Call Vonage Identity Insights - current_carrier
 */
async function lookupCarrier(phoneNumber, applicationId, privateKey, region) {
    const jwt = generateJWT(applicationId, privateKey);
    const url = `https://api-${region}.vonage.com/identity-insights/v1/requests`;

    try {
        const resp = await axios.post(url, {
            phone_number: phoneNumber,
            purpose: "FraudPreventionAndDetection",
            insights: {
                current_carrier: {}
            }
        }, {
            headers: {
                'Authorization': `Bearer ${jwt}`,
                'Content-Type': 'application/json'
            },
            timeout: 15000,
            validateStatus: () => true
        });

        if (resp.status === 429) {
            return { retry: true, phone_number: phoneNumber };
        }

        if (resp.status >= 200 && resp.status < 300) {
            const carrier = resp.data?.insights?.current_carrier || {};
            return {
                retry: false,
                phone_number: phoneNumber,
                carrier_name: carrier.name || '',
                network_type: carrier.network_type || '',
                country_code: carrier.country_code || '',
                network_code: carrier.network_code || '',
                status_code: carrier.status?.code || '',
                status_message: carrier.status?.message || ''
            };
        }

        // Other error
        return {
            retry: false,
            phone_number: phoneNumber,
            carrier_name: '',
            network_type: '',
            country_code: '',
            network_code: '',
            status_code: 'ERROR',
            status_message: resp.data?.detail || resp.data?.title || `HTTP ${resp.status}`
        };
    } catch (err) {
        return {
            retry: false,
            phone_number: phoneNumber,
            carrier_name: '',
            network_type: '',
            country_code: '',
            network_code: '',
            status_code: 'ERROR',
            status_message: err.message || 'Network error'
        };
    }
}

/**
 * Process the queue with rate limiting and retry on 429
 */
async function processCarrierJob(jobId, phones, applicationId, privateKey, region) {
    jobs.set(jobId, {
        status: 'processing',
        progress: 0,
        total: phones.length,
        results: []
    });

    const results = [];
    const MAX_RETRIES = 3;

    for (let i = 0; i < phones.length; i++) {
        const phone = phones[i];
        let result = null;
        let retries = 0;

        while (retries <= MAX_RETRIES) {
            result = await lookupCarrier(phone, applicationId, privateKey, region);

            if (result.retry) {
                retries++;
                // Back off more aggressively on 429
                const backoffMs = 2000 * retries;
                console.log(`[carrier-job:${jobId}] 429 for ${phone}, retry ${retries}/${MAX_RETRIES} in ${backoffMs}ms`);
                await sleep(backoffMs);
            } else {
                break;
            }
        }

        // If still retrying after max, mark as rate-limited
        if (result && result.retry) {
            result = {
                retry: false,
                phone_number: phone,
                carrier_name: '',
                network_type: '',
                country_code: '',
                network_code: '',
                status_code: 'RATE_LIMITED',
                status_message: 'Too many requests - retry later'
            };
        }

        results.push(result);

        // Update progress
        jobs.set(jobId, {
            status: 'processing',
            progress: i + 1,
            total: phones.length,
            results: results.slice()
        });

        // Rate limiting delay between requests
        if (i < phones.length - 1) {
            await sleep(RATE_INTERVAL_MS);
        }
    }

    // Build CSV output
    const csvHeader = 'phone_number,carrier_name,network_type,country_code,network_code,status_code,status_message';
    const csvRows = results.map(r =>
        `${r.phone_number},${csvEscape(r.carrier_name)},${r.network_type},${r.country_code},${r.network_code},${r.status_code},${csvEscape(r.status_message)}`
    );
    const csvContent = [csvHeader, ...csvRows].join('\n');

    jobs.set(jobId, {
        status: 'completed',
        progress: phones.length,
        total: phones.length,
        results,
        csv: csvContent
    });
}

function csvEscape(value) {
    if (!value) return '';
    if (value.includes(',') || value.includes('"') || value.includes('\n')) {
        return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
}

function getJobStatus(jobId) {
    const job = jobs.get(jobId);
    if (!job) return null;
    // Return without the full CSV in status checks (too large)
    return {
        status: job.status,
        progress: job.progress,
        total: job.total,
        csv_ready: !!job.csv
    };
}

// Start a carrier lookup job
app.post('/carrier-lookup', upload.single('csvFile'), async (req, res) => {
    try {
        const applicationId = req.body.applicationId;
        const privateKey = req.body.privateKey;
        const region = req.body.region || 'eu';

        if (!applicationId || !privateKey) {
            return res.status(400).json({
                success: false,
                message: 'Application ID and Private Key are required'
            });
        }

        let phones = [];

        if (req.file) {
            const csvContent = req.file.buffer.toString('utf-8');
            const lines = csvContent.split('\n').map(l => l.trim()).filter(l => l);

            // Skip header
            for (let i = 1; i < lines.length; i++) {
                const phone = lines[i].split(',')[0].trim();
                if (phone && phone.length >= 8) {
                    phones.push(phone.replace(/\D/g, ''));
                }
            }
        } else if (req.body.phones) {
            // Also accept a JSON array of numbers (e.g. ["14155552671", "447700900000"])
            try {
                const parsed = typeof req.body.phones === 'string' ? JSON.parse(req.body.phones) : req.body.phones;
                if (Array.isArray(parsed)) {
                    phones = parsed.map(p => String(p).replace(/\D/g, '')).filter(p => p.length >= 8);
                }
            } catch {
                // ignore malformed JSON, handled by the empty-phones check below
            }
        }

        if (phones.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'No valid phone numbers found in the CSV'
            });
        }

        const jobId = `carrier_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        // Start processing in background
        processCarrierJob(jobId, phones, applicationId, privateKey, region);

        return res.status(200).json({
            success: true,
            jobId,
            status: 'processing',
            total: phones.length
        });
    } catch (err) {
        console.error('carrier-lookup error:', err);
        return res.status(500).json({
            success: false,
            message: 'Internal error: ' + err.message
        });
    }
});

// Check job status
app.get('/carrier-lookup/:jobId', (req, res) => {
    const status = getJobStatus(req.params.jobId);
    if (!status) {
        return res.status(404).json({ success: false, message: 'Job not found' });
    }
    res.status(200).json({ success: true, ...status });
});

// Download result CSV
app.get('/carrier-lookup/:jobId/download', (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) {
        return res.status(404).json({ success: false, message: 'Job not found' });
    }
    if (!job.csv) {
        return res.status(400).json({ success: false, message: 'Job not yet completed' });
    }
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="carrier-lookup-${req.params.jobId}.csv"`);
    res.send(job.csv);
});

// Download CSV template
app.get('/carrier-lookup-template', (req, res) => {
    const csvContent = 'phone_number\n14155552671\n447700900000\n34612345678';
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="carrier-lookup-template.csv"');
    res.send(csvContent);
});

app.listen(port, () => {
    console.log(`Server running on PORT ${port}`);
});
