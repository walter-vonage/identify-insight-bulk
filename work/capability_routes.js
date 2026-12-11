const axios = require('axios');
const multer = require('multer');
const { tokenGenerate } = require('@vonage/jwt');
const upload = multer({ storage: multer.memoryStorage() });

// Job storage (in-memory)
const jobs = new Map();

// Rate limiter: 5 req/s to stay well under Vonage limits
const RATE_LIMIT_RPS = 5;
const RATE_INTERVAL_MS = Math.ceil(1000 / RATE_LIMIT_RPS); // 200ms between requests

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function generateJWT(applicationId, privateKey) {
    return tokenGenerate(applicationId, privateKey, {
        exp: Math.floor(Date.now() / 1000) + 8 * 60 * 60,
    });
}

const http = axios.create({
    baseURL: 'https://api-eu.vonage.com',
    timeout: 15000,
    validateStatus: () => true
});

/**
 * Call Vonage Channel Manager - RCS capability check
 */
async function checkCapability(msisdn, country, agentId, applicationId, privateKey) {
    const jwt = generateJWT(applicationId, privateKey);
    const url = `/v1/channel-manager/rcs/agents/${encodeURIComponent(agentId)}/devices/capabilities`;

    try {
        const resp = await http.post(url, { msisdn, country }, {
            headers: {
                'Authorization': `Bearer ${jwt}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'Cache-Control': 'no-cache',
                'User-Agent': 'VONAGE-RCS/1.0'
            }
        });

        if (resp.status === 429) {
            return { retry: true };
        }

        if (resp.status >= 200 && resp.status < 300) {
            return {
                retry: false,
                phone: msisdn,
                country,
                ok: true,
                status: resp.status,
                rcs_supported: resp.data?.rcs_supported || false,
                features: resp.data?.features || []
            };
        }

        // 4xx / 5xx retryable
        if (resp.status >= 500 || resp.status === 429) {
            return { retry: true };
        }

        return {
            retry: false,
            phone: msisdn,
            country,
            ok: false,
            status: resp.status,
            rcs_supported: false,
            features: [],
            error: resp.data?.detail || resp.data?.title || `HTTP ${resp.status}`
        };
    } catch (err) {
        return {
            retry: false,
            phone: msisdn,
            country,
            ok: false,
            status: 0,
            rcs_supported: false,
            features: [],
            error: err.message || 'Network error'
        };
    }
}

/**
 * Call Vonage Bulk Capability Check (batchGet)
 * POST https://api.nexmo.com/v1/channel-manager/rcs/agents/:sender_id/google/users:batchGet
 * Body: { "users": ["447900000000", ...] }
 */
async function checkCapabilityBulk(users, agentId, applicationId, privateKey) {
    const jwt = generateJWT(applicationId, privateKey);
    const url = `https://api.nexmo.com/v1/channel-manager/rcs/agents/${encodeURIComponent(agentId)}/google/users:batchGet`;

    try {
        const resp = await axios.post(url, { users }, {
            headers: {
                'Authorization': `Bearer ${jwt}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            timeout: 30000,
            validateStatus: () => true
        });

        if (resp.status === 429) {
            return { retry: true };
        }

        if (resp.status >= 200 && resp.status < 300) {
            return { retry: false, ok: true, status: resp.status, data: resp.data };
        }

        if (resp.status >= 500) {
            return { retry: true };
        }

        return {
            retry: false,
            ok: false,
            status: resp.status,
            error: resp.data?.detail || resp.data?.title || `HTTP ${resp.status}`
        };
    } catch (err) {
        return {
            retry: false,
            ok: false,
            status: 0,
            error: err.message || 'Network error'
        };
    }
}

/**
 * Process using the BULK batchGet endpoint (chunks of 1000)
 */
async function processCapabilityJobBulk(jobId, phones, agentId, applicationId, privateKey) {
    jobs.set(jobId, {
        status: 'processing',
        progress: 0,
        total: phones.length,
        results: []
    });

    const BATCH_SIZE = 1000;
    const MAX_RETRIES = 3;
    const results = [];
    const allNumbers = phones.map(p => p.phone);

    // Split into batches of 1000
    const batches = [];
    for (let i = 0; i < allNumbers.length; i += BATCH_SIZE) {
        batches.push(allNumbers.slice(i, i + BATCH_SIZE));
    }

    for (let b = 0; b < batches.length; b++) {
        const batch = batches[b];
        let resp = null;
        let retries = 0;

        while (retries <= MAX_RETRIES) {
            resp = await checkCapabilityBulk(batch, agentId, applicationId, privateKey);

            if (resp.retry) {
                retries++;
                const backoffMs = 3000 * retries;
                console.log(`[capability-bulk-job:${jobId}] 429 on batch ${b + 1}/${batches.length}, retry ${retries}/${MAX_RETRIES} in ${backoffMs}ms`);
                await sleep(backoffMs);
            } else {
                break;
            }
        }

        if (resp && resp.retry) {
            // Mark all numbers in this batch as rate-limited
            batch.forEach(phone => {
                const entry = phones.find(p => p.phone === phone);
                results.push({
                    phone,
                    country: entry ? entry.country : '',
                    ok: false,
                    status: 429,
                    rcs_supported: false,
                    features: [],
                    error: 'Rate limited - retry later'
                });
            });
        } else if (resp && resp.ok && resp.data) {
            // Parse the batchGet response
            // Response format: { "reachableUsers": ["447900000000", ...] } or similar
            const reachable = resp.data.reachableUsers || resp.data.reachable_users || [];
            const reachableSet = new Set(reachable.map(String));

            batch.forEach(phone => {
                const entry = phones.find(p => p.phone === phone);
                results.push({
                    phone,
                    country: entry ? entry.country : '',
                    ok: true,
                    status: 200,
                    rcs_supported: reachableSet.has(phone),
                    features: reachableSet.has(phone) ? ['RICHCARD_STANDALONE', 'ACTION_CREATE_CALENDAR_EVENT', 'ACTION_DIAL', 'ACTION_OPEN_URL', 'ACTION_SHARE_LOCATION', 'ACTION_VIEW_LOCATION', 'RICHCARD_CAROUSEL'] : [],
                    error: ''
                });
            });
        } else {
            // Error for whole batch
            batch.forEach(phone => {
                const entry = phones.find(p => p.phone === phone);
                results.push({
                    phone,
                    country: entry ? entry.country : '',
                    ok: false,
                    status: resp ? resp.status : 0,
                    rcs_supported: false,
                    features: [],
                    error: resp ? (resp.error || 'Unknown error') : 'Unknown error'
                });
            });
        }

        // Update progress
        const processed = Math.min((b + 1) * BATCH_SIZE, phones.length);
        jobs.set(jobId, {
            status: 'processing',
            progress: processed,
            total: phones.length,
            results: results.slice()
        });

        // Rate limit between batches
        if (b < batches.length - 1) {
            await sleep(1000);
        }
    }

    // Build CSV
    const csvHeader = 'phone,country,rcs_supported,features,status,error';
    const csvRows = results.map(r =>
        `${r.phone},${r.country},${r.rcs_supported},"${(r.features || []).join(';')}",${r.status},"${csvEscape(r.error || '')}"`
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

/**
 * Process the queue with rate limiting and retry on 429 (single-number mode)
 */
async function processCapabilityJob(jobId, phones, agentId, applicationId, privateKey) {
    jobs.set(jobId, {
        status: 'processing',
        progress: 0,
        total: phones.length,
        results: []
    });

    const results = [];
    const MAX_RETRIES = 3;

    for (let i = 0; i < phones.length; i++) {
        const { phone, country } = phones[i];
        let result = null;
        let retries = 0;

        while (retries <= MAX_RETRIES) {
            result = await checkCapability(phone, country, agentId, applicationId, privateKey);

            if (result.retry) {
                retries++;
                const backoffMs = 2000 * retries;
                console.log(`[capability-job:${jobId}] 429 for ${phone}, retry ${retries}/${MAX_RETRIES} in ${backoffMs}ms`);
                await sleep(backoffMs);
            } else {
                break;
            }
        }

        // If still retrying after max attempts
        if (result && result.retry) {
            result = {
                retry: false,
                phone,
                country,
                ok: false,
                status: 429,
                rcs_supported: false,
                features: [],
                error: 'Rate limited - retry later'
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

        // Rate limiting delay
        if (i < phones.length - 1) {
            await sleep(RATE_INTERVAL_MS);
        }
    }

    // Build CSV
    const csvHeader = 'phone,country,rcs_supported,features,status,error';
    const csvRows = results.map(r =>
        `${r.phone},${r.country},${r.rcs_supported},"${(r.features || []).join(';')}",${r.status},"${csvEscape(r.error || '')}"`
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
    return value.replace(/"/g, '""');
}

function getJobStatus(jobId) {
    const job = jobs.get(jobId);
    if (!job) return null;
    return {
        status: job.status,
        progress: job.progress,
        total: job.total,
        csv_ready: !!job.csv
    };
}

function action(app) {

    // Start a capability check job
    app.post('/rcs-capability-check', upload.single('csvFile'), async (req, res) => {
        try {
            const applicationId = req.body.applicationId;
            const privateKey = req.body.privateKey;
            const agentId = req.body.agentId;
            const bulkMode = req.body.bulkMode === 'true' || req.body.bulkMode === '1';

            if (!applicationId || !privateKey || !agentId) {
                return res.status(400).json({
                    success: false,
                    message: 'Application ID, Private Key, and Agent ID are required'
                });
            }

            let phones = [];

            if (req.file) {
                const csvContent = req.file.buffer.toString('utf-8');
                const lines = csvContent.split('\n').map(l => l.trim()).filter(l => l);

                // Skip header
                for (let i = 1; i < lines.length; i++) {
                    const parts = lines[i].split(',').map(s => s.trim());
                    const phone = parts[0];
                    const country = parts[1] || '';
                    if (phone && phone.length >= 8) {
                        phones.push({ phone: phone.replace(/\D/g, ''), country });
                    }
                }
            }

            if (phones.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: 'No valid phone numbers found in the CSV'
                });
            }

            const jobId = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

            // Start processing in background
            if (bulkMode) {
                processCapabilityJobBulk(jobId, phones, agentId, applicationId, privateKey);
            } else {
                processCapabilityJob(jobId, phones, agentId, applicationId, privateKey);
            }

            return res.status(200).json({
                success: true,
                jobId,
                status: 'processing',
                total: phones.length
            });
        } catch (err) {
            console.error('rcs-capability-check error:', err);
            return res.status(500).json({
                success: false,
                message: 'Internal error: ' + err.message
            });
        }
    });

    // Check job status
    app.get('/rcs-capability-check/:jobId', (req, res) => {
        const status = getJobStatus(req.params.jobId);
        if (!status) {
            return res.status(404).json({ success: false, message: 'Job not found' });
        }
        res.status(200).json({ success: true, ...status });
    });

    // Download result CSV
    app.get('/rcs-capability-check/:jobId/download', (req, res) => {
        const job = jobs.get(req.params.jobId);
        if (!job) {
            return res.status(404).json({ success: false, message: 'Job not found' });
        }
        if (!job.csv) {
            return res.status(400).json({ success: false, message: 'Job not yet completed' });
        }
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="rcs-capability-${req.params.jobId}.csv"`);
        res.send(job.csv);
    });

    // Download CSV template
    app.get('/rcs-capability-check-template', (req, res) => {
        const csvContent = 'phone,country\n14155552671,US\n447700900000,GB\n34612345678,ES';
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="rcs-capability-template.csv"');
        res.send(csvContent);
    });
}

module.exports = {
    action
};
