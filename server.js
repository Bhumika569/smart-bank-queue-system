/*
 * server.js — Smart Bank Queue & Customer Service Management Backend
 * -------------------------------------------------------------------
 * Built with Node.js standard modules + built-in SQLite (node:sqlite).
 * - Preserves queue.c and queue.exe untouched as the original C Circular Queue DSA engine.
 * - Provides genuine SQLite persistence, scrypt authentication, HttpOnly session cookies,
 *   role-based access control (Admin / Bank Staff), server-side validation, CSV export,
 *   and a real subprocess bridge to queue.exe (/api/c-engine/run).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

/* Load .env file if present (without external dotenv dependency) */
(function loadEnvFile() {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (!(key in process.env)) {
            process.env[key] = val;
        }
    }
})();

const { db, DB_PATH, hashPassword, verifyPassword, hashSessionToken } = require('./db');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const WORKDIR = __dirname;
const EXE_PATH = process.env.C_BINARY_PATH
    ? path.resolve(WORKDIR, process.env.C_BINARY_PATH)
    : path.join(WORKDIR, process.platform === 'win32' ? 'queue.exe' : 'queue');

const SESSION_COOKIE = 'sbq_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;

const STATIC_FILES = {
    '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/display': { file: 'display.html', type: 'text/html; charset=utf-8' },
    '/display.html': { file: 'display.html', type: 'text/html; charset=utf-8' },
    '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
    '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' }
};

/* ---------- HTTP & Cookie Helpers ---------- */
function sendJson(res, statusCode, payload, extraHeaders = {}) {
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders
    });
    res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let raw = '';
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new Error('Request payload too large.'));
                req.destroy();
                return;
            }
            raw += chunk.toString('utf8');
        });
        req.on('end', () => {
            if (!raw.trim()) return resolve({});
            try {
                resolve(JSON.parse(raw));
            } catch {
                reject(new Error('Invalid JSON request body.'));
            }
        });
        req.on('error', reject);
    });
}

function parseCookies(req) {
    const header = req.headers.cookie || '';
    const cookies = {};
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) cookies[k] = decodeURIComponent(v);
    }
    return cookies;
}

function getAuthenticatedUser(req) {
    const cookies = parseCookies(req);
    const rawToken = cookies[SESSION_COOKIE];
    if (!rawToken) return null;

    const tokenHash = hashSessionToken(rawToken);
    const row = db.prepare(`
        SELECT u.id, u.username, u.role, u.full_name, u.staff_code, u.assigned_counter_id, u.availability, u.is_active, s.expires_at
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
    `).get(tokenHash);

    if (!row) return null;
    if (!row.is_active || new Date(row.expires_at).getTime() <= Date.now()) {
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
        return null;
    }

    return {
        id: row.id,
        username: row.username,
        role: row.role,
        fullName: row.full_name,
        staffCode: row.staff_code,
        assignedCounterId: row.assigned_counter_id,
        availability: row.availability
    };
}

function sanitizeString(val, maxLen = 100) {
    if (typeof val !== 'string') return '';
    return val.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

/* ---------- Original C Binary Runner (queue.exe) ---------- */
function runCQueueBinary(stdinText) {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(EXE_PATH)) {
            reject(new Error(`Compiled C binary not found at ${path.basename(EXE_PATH)}.`));
            return;
        }
        const child = spawn(EXE_PATH, [], { cwd: WORKDIR, windowsHide: true });
        let stdout = '';
        let stderr = '';
        let done = false;

        const timer = setTimeout(() => {
            if (!done) {
                done = true;
                child.kill();
                reject(new Error('queue.exe timed out.'));
            }
        }, 5000);

        child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
        child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
        child.on('error', (err) => {
            if (!done) { done = true; clearTimeout(timer); reject(err); }
        });
        child.on('close', (code) => {
            if (!done) {
                done = true;
                clearTimeout(timer);
                if (code !== 0) {
                    reject(new Error(`queue.exe exited with code ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
                } else {
                    resolve(stdout.replace(/\r\n/g, '\n'));
                }
            }
        });

        child.stdin.write(stdinText);
        child.stdin.end();
    });
}

/* ---------- Business Logic Helpers ---------- */
function generateNextToken(servicePrefix) {
    const maxRow = db.prepare('SELECT COALESCE(MAX(seq_number), 100) AS maxSeq FROM tickets').get();
    const nextSeq = Number(maxRow.maxSeq) + 1;
    return {
        seqNumber: nextSeq,
        tokenNumber: `${servicePrefix}-${nextSeq}`
    };
}

function getAllCountersEnriched() {
    const counters = db.prepare(`
        SELECT c.*, t.token_number AS current_token, t.customer_name AS current_customer, t.service_name AS current_service, t.started_at AS current_started_at
        FROM counters c
        LEFT JOIN tickets t ON t.id = c.current_ticket_id
        ORDER BY c.counter_number ASC
    `).all();

    return counters.map((c) => {
        let serviceCodes = [];
        try { serviceCodes = JSON.parse(c.service_codes || '[]'); } catch { serviceCodes = []; }
        return {
            id: c.id,
            counterNumber: c.counter_number,
            name: c.name,
            staffId: c.staff_id,
            staffName: c.staff_name,
            serviceCodes,
            status: c.status,
            currentTicketId: c.current_ticket_id,
            currentToken: c.current_token || null,
            currentCustomer: c.current_customer || null,
            currentService: c.current_service || null,
            currentStartedAt: c.current_started_at || null,
            updatedAt: c.updated_at
        };
    });
}

function recordCallAndNotifications(ticket, counter, eventType = 'CALLED') {
    const nowIso = new Date().toISOString();
    const counterId = counter ? counter.id : (ticket.counter_id || null);
    const counterNumber = counter ? counter.counter_number : null;
    const counterName = counter ? counter.name : (ticket.counter_name || 'Service Desk');

    const evRes = db.prepare(`
        INSERT INTO call_events (ticket_id, token_number, service_name, counter_id, counter_number, counter_name, event_type, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ticket.id, ticket.token_number, ticket.service_name, counterId, counterNumber, counterName, eventType, nowIso);

    const counterLabel = counterNumber ? `Counter ${counterNumber}` : counterName;
    db.prepare(`
        INSERT INTO notifications (ticket_id, token_number, customer_name, type, title, message, counter_number, is_read, created_at)
        VALUES (?, ?, ?, 'called', ?, ?, ?, 0, ?)
    `).run(
        ticket.id,
        ticket.token_number,
        ticket.customer_name,
        `${eventType === 'RECALLED' ? 'Token Recalled' : 'Token Called'}: ${ticket.token_number}`,
        `Token ${ticket.token_number} (${ticket.customer_name}), please proceed to ${counterLabel}.`,
        counterNumber,
        nowIso
    );

    /* Notify next 2 approaching waiting customers if not already notified */
    const approaching = db.prepare("SELECT * FROM tickets WHERE status = 'Waiting' ORDER BY id ASC LIMIT 2").all();
    approaching.forEach((nextT, idx) => {
        const already = db.prepare("SELECT id FROM notifications WHERE ticket_id = ? AND type = 'approaching'").get(nextT.id);
        if (!already) {
            db.prepare(`
                INSERT INTO notifications (ticket_id, token_number, customer_name, type, title, message, counter_number, is_read, created_at)
                VALUES (?, ?, ?, 'approaching', ?, ?, NULL, 0, ?)
            `).run(
                nextT.id,
                nextT.token_number,
                nextT.customer_name,
                `Turn Approaching: ${nextT.token_number}`,
                `${nextT.customer_name}, your token ${nextT.token_number} is #${idx + 1} in line. Please be ready.`,
                nowIso
            );
        }
    });

    return db.prepare('SELECT * FROM call_events WHERE id = ?').get(evRes.lastInsertRowid);
}

function assignNextTicketToCounter(counterId) {
    const counter = db.prepare('SELECT * FROM counters WHERE id = ?').get(counterId);
    if (!counter) return { error: 'Counter not found.', status: 404 };
    if (counter.status === 'Offline') return { error: 'Counter is currently Offline.', status: 400 };
    if (counter.current_ticket_id) {
        return { error: 'Counter is already serving a customer. Complete current service first.', status: 400 };
    }

    let allowedServices = [];
    try { allowedServices = JSON.parse(counter.service_codes || '[]'); } catch { allowedServices = []; }
    if (allowedServices.length === 0) {
        return { error: 'No services are configured for this counter.', status: 400 };
    }

    const placeholders = allowedServices.map(() => '?').join(', ');
    const nextTicket = db.prepare(`
        SELECT * FROM tickets
        WHERE status = 'Waiting' AND service_code IN (${placeholders})
        ORDER BY id ASC
        LIMIT 1
    `).get(...allowedServices);

    if (!nextTicket) {
        return { error: 'No waiting customers match the services handled by this counter.', status: 404 };
    }

    const nowIso = new Date().toISOString();
    const waitSeconds = Math.max(0, Math.round((Date.now() - new Date(nextTicket.registered_at).getTime()) / 1000));

    db.prepare(`
        UPDATE tickets
        SET status = 'In Service', counter_id = ?, counter_name = ?, called_at = COALESCE(called_at, ?), started_at = ?, wait_seconds = ?
        WHERE id = ? AND status = 'Waiting'
    `).run(counter.id, counter.name, nowIso, nowIso, waitSeconds, nextTicket.id);

    db.prepare(`
        UPDATE counters SET status = 'Busy', current_ticket_id = ?, updated_at = ? WHERE id = ?
    `).run(nextTicket.id, nowIso, counter.id);

    const updatedTicket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(nextTicket.id);
    const callEvent = recordCallAndNotifications(updatedTicket, counter, 'CALLED');
    return { ticket: updatedTicket, counter, callEvent, status: 200 };
}

/* ---------- HTTP Request Router ---------- */
const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = reqUrl.pathname;

    try {
        /* 1. Static Frontend Assets */
        if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_FILES, pathname)) {
            const asset = STATIC_FILES[pathname];
            const filePath = path.join(WORKDIR, asset.file);
            fs.readFile(filePath, (err, data) => {
                if (err) return sendJson(res, 404, { error: 'Asset not found.' });
                res.writeHead(200, { 'Content-Type': asset.type });
                res.end(data);
            });
            return;
        }

        /* 1b. Public Live TV Display Endpoint (no sensitive customer PII) */
        if (req.method === 'GET' && pathname === '/api/display/live') {
            const branchRow = db.prepare("SELECT value FROM settings WHERE key = 'branch_name'").get();
            const latestEvent = db.prepare('SELECT * FROM call_events ORDER BY id DESC LIMIT 1').get() || null;

            /* Active called / in-service ticket for NOW SERVING */
            let nowServing = db.prepare(`
                SELECT t.id, t.token_number, t.service_name, t.status, t.counter_id, t.counter_name, t.called_at,
                       c.counter_number
                FROM tickets t
                LEFT JOIN counters c ON c.id = t.counter_id
                WHERE t.status IN ('Called', 'In Service')
                ORDER BY COALESCE(t.called_at, t.started_at, t.registered_at) DESC, t.id DESC
                LIMIT 1
            `).get() || null;

            if (!nowServing && latestEvent) {
                const evTicket = db.prepare('SELECT status FROM tickets WHERE id = ?').get(latestEvent.ticket_id);
                if (evTicket && (evTicket.status === 'Called' || evTicket.status === 'In Service')) {
                    nowServing = {
                        id: latestEvent.ticket_id,
                        token_number: latestEvent.token_number,
                        service_name: latestEvent.service_name,
                        status: evTicket.status,
                        counter_id: latestEvent.counter_id,
                        counter_name: latestEvent.counter_name,
                        counter_number: latestEvent.counter_number,
                        called_at: latestEvent.created_at
                    };
                }
            }

            const nextThree = db.prepare(`
                SELECT id, token_number, service_name, status, registered_at
                FROM tickets
                WHERE status = 'Waiting'
                ORDER BY id ASC
                LIMIT 3
            `).all();

            const recentlyCalled = db.prepare(`
                SELECT id, ticket_id, token_number, service_name, counter_number, counter_name, event_type, created_at
                FROM call_events
                ORDER BY id DESC
                LIMIT 6
            `).all();

            const counters = db.prepare(`
                SELECT c.counter_number, c.name, c.status, t.token_number AS current_token
                FROM counters c
                LEFT JOIN tickets t ON t.id = c.current_ticket_id
                ORDER BY c.counter_number ASC
            `).all();

            return sendJson(res, 200, {
                branchName: branchRow ? branchRow.value : 'National Trust Bank — Main Branch',
                serverTime: new Date().toISOString(),
                nowServing,
                nextThree,
                recentlyCalled,
                counters,
                latestEvent
            });
        }

        /* 2. Authentication Endpoints */
        if (req.method === 'POST' && pathname === '/api/auth/login') {
            const body = await readJsonBody(req);
            const username = sanitizeString(body.username, 50);
            const password = typeof body.password === 'string' ? body.password : '';

            if (!username || !password) {
                return sendJson(res, 400, { error: 'Username and password are required.' });
            }

            const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
            if (!user || !user.is_active || !verifyPassword(password, user.password_hash)) {
                return sendJson(res, 401, { error: 'Invalid username or password.' });
            }

            const rawToken = crypto.randomBytes(32).toString('hex');
            const tokenHash = hashSessionToken(rawToken);
            const nowIso = new Date().toISOString();
            const expiresIso = new Date(Date.now() + SESSION_TTL_MS).toISOString();

            db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso);
            db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
                .run(tokenHash, user.id, expiresIso, nowIso);

            const cookie = `${SESSION_COOKIE}=${encodeURIComponent(rawToken)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
            return sendJson(res, 200, {
                user: {
                    id: user.id,
                    username: user.username,
                    role: user.role,
                    fullName: user.full_name,
                    staffCode: user.staff_code,
                    assignedCounterId: user.assigned_counter_id,
                    availability: user.availability
                }
            }, { 'Set-Cookie': cookie });
        }

        if (req.method === 'POST' && pathname === '/api/auth/logout') {
            const cookies = parseCookies(req);
            if (cookies[SESSION_COOKIE]) {
                db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashSessionToken(cookies[SESSION_COOKIE]));
            }
            return sendJson(res, 200, { ok: true }, {
                'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`
            });
        }

        if (req.method === 'GET' && pathname === '/api/auth/me') {
            const user = getAuthenticatedUser(req);
            if (!user) return sendJson(res, 401, { error: 'Not authenticated.' });
            return sendJson(res, 200, { user });
        }

        /* 3. Protected API Gate */
        if (pathname.startsWith('/api/')) {
            const currentUser = getAuthenticatedUser(req);
            if (!currentUser) {
                return sendJson(res, 401, { error: 'Authentication required. Please log in.' });
            }

            /* --- Dashboard Overview --- */
            if (req.method === 'GET' && pathname === '/api/dashboard') {
                const todayPrefix = new Date().toISOString().slice(0, 10);
                const totalToday = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE substr(registered_at, 1, 10) = ?`).get(todayPrefix).c;
                const waitingCount = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE status = 'Waiting'`).get().c;
                const servingCount = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE status IN ('Called', 'In Service')`).get().c;
                const completedCount = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE status = 'Completed'`).get().c;
                const availableCounters = db.prepare(`SELECT COUNT(*) AS c FROM counters WHERE status = 'Available'`).get().c;
                const avgWaitRow = db.prepare(`SELECT COALESCE(AVG(wait_seconds), 0) AS avgWait FROM tickets WHERE wait_seconds > 0`).get();

                const serviceStats = db.prepare(`
                    SELECT s.code, s.name, s.prefix,
                           COUNT(t.id) AS total,
                           SUM(CASE WHEN t.status = 'Waiting' THEN 1 ELSE 0 END) AS waiting,
                           SUM(CASE WHEN t.status = 'Completed' THEN 1 ELSE 0 END) AS completed
                    FROM services s
                    LEFT JOIN tickets t ON t.service_code = s.code
                    GROUP BY s.code, s.name, s.prefix
                    ORDER BY total DESC, s.id ASC
                `).all();

                const recentActivity = db.prepare(`
                    SELECT id, token_number, customer_name, service_name, status, counter_name, registered_at, completed_at, is_sample
                    FROM tickets
                    ORDER BY id DESC
                    LIMIT 8
                `).all();

                const upcomingAppointments = db.prepare(`
                    SELECT * FROM appointments ORDER BY preferred_date ASC, id DESC LIMIT 5
                `).all();

                const recentFeedback = db.prepare(`
                    SELECT * FROM feedback ORDER BY id DESC LIMIT 5
                `).all();

                return sendJson(res, 200, {
                    kpis: {
                        totalToday,
                        waitingCount,
                        servingCount,
                        completedCount,
                        availableCounters,
                        avgWaitMinutes: Math.round((Number(avgWaitRow.avgWait) / 60) * 10) / 10
                    },
                    serviceStats,
                    recentActivity,
                    upcomingAppointments,
                    recentFeedback
                });
            }

            /* --- Services --- */
            if (req.method === 'GET' && pathname === '/api/services') {
                const services = db.prepare('SELECT * FROM services ORDER BY id ASC').all();
                return sendJson(res, 200, { services });
            }

            /* --- Queue Management --- */
            if (req.method === 'GET' && pathname === '/api/queue') {
                const service = sanitizeString(reqUrl.searchParams.get('service') || '', 40);
                const status = sanitizeString(reqUrl.searchParams.get('status') || '', 30);
                const search = sanitizeString(reqUrl.searchParams.get('search') || '', 60);

                let sql = 'SELECT * FROM tickets WHERE 1=1';
                const params = [];

                if (service && service !== 'ALL') {
                    sql += ' AND service_code = ?';
                    params.push(service);
                }
                if (status && status !== 'ALL') {
                    sql += ' AND status = ?';
                    params.push(status);
                } else {
                    sql += " AND status IN ('Waiting', 'Called', 'In Service', 'Skipped')";
                }
                if (search) {
                    sql += ' AND (LOWER(token_number) LIKE ? OR LOWER(customer_name) LIKE ?)';
                    const q = `%${search.toLowerCase()}%`;
                    params.push(q, q);
                }
                sql += ' ORDER BY id ASC';

                const tickets = db.prepare(sql).all(...params);
                const nextWaiting = db.prepare("SELECT * FROM tickets WHERE status = 'Waiting' ORDER BY id ASC LIMIT 1").get() || null;

                const countsByService = db.prepare(`
                    SELECT service_code, COUNT(*) AS waiting
                    FROM tickets
                    WHERE status = 'Waiting'
                    GROUP BY service_code
                `).all();

                return sendJson(res, 200, { tickets, nextWaiting, countsByService });
            }

            /* --- Register Customer & Generate Token --- */
            if (req.method === 'POST' && pathname === '/api/tickets') {
                const body = await readJsonBody(req);
                const customerName = sanitizeString(body.customerName, 50);
                const mobile = sanitizeString(body.mobile, 20);
                const serviceCode = sanitizeString(body.serviceCode, 40);

                if (customerName.length < 2) {
                    return sendJson(res, 400, { error: 'Customer name must be at least 2 characters.' });
                }
                if (mobile && !/^[0-9+\-\s()]{7,20}$/.test(mobile)) {
                    return sendJson(res, 400, { error: 'Please enter a valid mobile number (7–20 digits) or leave it blank.' });
                }

                const service = db.prepare('SELECT * FROM services WHERE code = ?').get(serviceCode);
                if (!service) {
                    return sendJson(res, 400, { error: 'Please select a valid banking service.' });
                }

                const { seqNumber, tokenNumber } = generateNextToken(service.prefix);
                const nowIso = new Date().toISOString();

                const result = db.prepare(`
                    INSERT INTO tickets (seq_number, token_number, customer_name, mobile, service_code, service_name, status, registered_at, is_sample)
                    VALUES (?, ?, ?, ?, ?, ?, 'Waiting', ?, 0)
                `).run(seqNumber, tokenNumber, customerName, mobile, service.code, service.name, nowIso);

                const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(result.lastInsertRowid);
                const position = db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE status = 'Waiting' AND service_code = ? AND id <= ?")
                    .get(service.code, ticket.id).c;

                return sendJson(res, 201, {
                    ticket,
                    positionInServiceQueue: position,
                    message: `Token ${ticket.token_number} generated for ${ticket.customer_name}.`
                });
            }

            /* --- Call Next Waiting Customer (FIFO + Counter Binding + Duplicate Prevention) --- */
            if (req.method === 'POST' && pathname === '/api/queue/call-next') {
                const body = await readJsonBody(req);
                const serviceCode = sanitizeString(body.serviceCode || '', 40);
                const requestedCounterId = body.counterId ? Number(body.counterId) : null;

                let targetCounter = null;
                if (requestedCounterId) {
                    targetCounter = db.prepare('SELECT * FROM counters WHERE id = ?').get(requestedCounterId);
                    if (!targetCounter) return sendJson(res, 404, { error: 'Selected counter not found.' });
                    if (targetCounter.status === 'Offline') {
                        return sendJson(res, 400, { error: `${targetCounter.name} is currently Offline.` });
                    }
                    if (targetCounter.current_ticket_id) {
                        const activeT = db.prepare('SELECT token_number, status FROM tickets WHERE id = ?').get(targetCounter.current_ticket_id);
                        if (activeT && (activeT.status === 'Called' || activeT.status === 'In Service')) {
                            return sendJson(res, 409, {
                                error: `${targetCounter.name} already has active token ${activeT.token_number} (${activeT.status}). Complete or skip it before calling another.`
                            });
                        }
                    }
                }

                let nextTicket = null;
                if (serviceCode && serviceCode !== 'ALL') {
                    nextTicket = db.prepare("SELECT * FROM tickets WHERE status = 'Waiting' AND service_code = ? ORDER BY id ASC LIMIT 1").get(serviceCode);
                } else if (targetCounter) {
                    let allowedServices = [];
                    try { allowedServices = JSON.parse(targetCounter.service_codes || '[]'); } catch { allowedServices = []; }
                    if (allowedServices.length > 0) {
                        const placeholders = allowedServices.map(() => '?').join(', ');
                        nextTicket = db.prepare(`SELECT * FROM tickets WHERE status = 'Waiting' AND service_code IN (${placeholders}) ORDER BY id ASC LIMIT 1`).get(...allowedServices);
                    }
                }

                /* Fallback to overall FIFO Waiting queue if no service-specific match */
                if (!nextTicket && (!serviceCode || serviceCode === 'ALL')) {
                    nextTicket = db.prepare("SELECT * FROM tickets WHERE status = 'Waiting' ORDER BY id ASC LIMIT 1").get();
                }

                if (!nextTicket) {
                    return sendJson(res, 404, { error: 'No customers are currently waiting in the selected queue.' });
                }

                /* Auto-select an Available matching counter if none explicitly chosen */
                if (!targetCounter) {
                    const availCounters = db.prepare("SELECT * FROM counters WHERE status = 'Available' AND current_ticket_id IS NULL ORDER BY counter_number ASC").all();
                    targetCounter = availCounters.find((c) => {
                        try { return JSON.parse(c.service_codes || '[]').includes(nextTicket.service_code); } catch { return false; }
                    }) || availCounters[0] || null;
                }

                const nowIso = new Date().toISOString();
                const waitSeconds = Math.max(0, Math.round((Date.now() - new Date(nextTicket.registered_at).getTime()) / 1000));
                const cId = targetCounter ? targetCounter.id : null;
                const cName = targetCounter ? targetCounter.name : 'Service Desk';

                const upd = db.prepare(`
                    UPDATE tickets
                    SET status = 'Called', called_at = ?, wait_seconds = ?, counter_id = ?, counter_name = ?
                    WHERE id = ? AND status = 'Waiting'
                `).run(nowIso, waitSeconds, cId, cName, nextTicket.id);

                if (upd.changes === 0) {
                    return sendJson(res, 409, { error: 'Token was already called by another staff member.' });
                }

                if (targetCounter) {
                    db.prepare("UPDATE counters SET status = 'Busy', current_ticket_id = ?, updated_at = ? WHERE id = ?")
                        .run(nextTicket.id, nowIso, targetCounter.id);
                }

                const updated = db.prepare('SELECT * FROM tickets WHERE id = ?').get(nextTicket.id);
                const callEvent = recordCallAndNotifications(updated, targetCounter, 'CALLED');

                return sendJson(res, 200, {
                    ticket: updated,
                    counter: targetCounter,
                    callEvent,
                    message: `Called ${updated.token_number} (${updated.customer_name})${targetCounter ? ` to Counter ${targetCounter.counter_number}` : ''}.`
                });
            }

            /* --- Recall a Called or Skipped Token --- */
            const recallMatch = pathname.match(/^\/api\/tickets\/(\d+)\/recall$/);
            if (req.method === 'POST' && recallMatch) {
                const ticketId = Number(recallMatch[1]);
                const body = await readJsonBody(req);
                const requestedCounterId = body.counterId ? Number(body.counterId) : null;

                const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
                if (!ticket) return sendJson(res, 404, { error: 'Ticket not found.' });
                if (ticket.status === 'Completed') {
                    return sendJson(res, 400, { error: 'Completed tokens cannot be recalled.' });
                }
                if (ticket.status === 'In Service') {
                    return sendJson(res, 400, { error: 'Customer is already In Service at a counter.' });
                }

                let targetCounter = null;
                if (requestedCounterId) {
                    targetCounter = db.prepare('SELECT * FROM counters WHERE id = ?').get(requestedCounterId);
                } else if (ticket.counter_id) {
                    targetCounter = db.prepare('SELECT * FROM counters WHERE id = ?').get(ticket.counter_id);
                } else {
                    targetCounter = db.prepare("SELECT * FROM counters WHERE status = 'Available' AND current_ticket_id IS NULL ORDER BY counter_number ASC LIMIT 1").get() || null;
                }

                if (targetCounter && targetCounter.status === 'Offline') {
                    return sendJson(res, 400, { error: `${targetCounter.name} is Offline.` });
                }
                if (targetCounter && targetCounter.current_ticket_id && targetCounter.current_ticket_id !== ticket.id) {
                    return sendJson(res, 409, { error: `${targetCounter.name} is currently busy with another token.` });
                }

                const nowIso = new Date().toISOString();
                const cId = targetCounter ? targetCounter.id : ticket.counter_id;
                const cName = targetCounter ? targetCounter.name : (ticket.counter_name || 'Service Desk');

                db.prepare("UPDATE tickets SET status = 'Called', called_at = ?, counter_id = ?, counter_name = ? WHERE id = ?")
                    .run(nowIso, cId, cName, ticket.id);

                if (targetCounter) {
                    db.prepare("UPDATE counters SET status = 'Busy', current_ticket_id = ?, updated_at = ? WHERE id = ?")
                        .run(ticket.id, nowIso, targetCounter.id);
                }

                const updated = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id);
                const callEvent = recordCallAndNotifications(updated, targetCounter, 'RECALLED');

                return sendJson(res, 200, {
                    ticket: updated,
                    counter: targetCounter,
                    callEvent,
                    message: `Recalled ${updated.token_number}${targetCounter ? ` to Counter ${targetCounter.counter_number}` : ''}.`
                });
            }

            /* --- Update Ticket Status (Called / In Service / Skipped / Recall->Waiting / Completed) --- */
            const ticketStatusMatch = pathname.match(/^\/api\/tickets\/(\d+)\/status$/);
            if (req.method === 'POST' && ticketStatusMatch) {
                const ticketId = Number(ticketStatusMatch[1]);
                const body = await readJsonBody(req);
                const nextStatus = sanitizeString(body.status, 30);
                const counterId = body.counterId ? Number(body.counterId) : null;

                const validStatuses = ['Waiting', 'Called', 'In Service', 'Skipped', 'Completed'];
                if (!validStatuses.includes(nextStatus)) {
                    return sendJson(res, 400, { error: 'Invalid ticket status.' });
                }

                const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
                if (!ticket) return sendJson(res, 404, { error: 'Ticket not found.' });

                const nowIso = new Date().toISOString();
                let assignedCounterId = ticket.counter_id;
                let assignedCounterName = ticket.counter_name;

                if (counterId) {
                    const c = db.prepare('SELECT * FROM counters WHERE id = ?').get(counterId);
                    if (!c) return sendJson(res, 404, { error: 'Selected counter not found.' });
                    assignedCounterId = c.id;
                    assignedCounterName = c.name;
                }

                if (nextStatus === 'Waiting') {
                    /* Recall back to Waiting queue; free counter if it was holding this ticket */
                    if (ticket.counter_id) {
                        db.prepare("UPDATE counters SET status = 'Available', current_ticket_id = NULL, updated_at = ? WHERE id = ? AND current_ticket_id = ?")
                            .run(nowIso, ticket.counter_id, ticket.id);
                    }
                    db.prepare("UPDATE tickets SET status = 'Waiting', counter_id = NULL, counter_name = '' WHERE id = ?").run(ticket.id);
                } else if (nextStatus === 'Called') {
                    const waitSeconds = ticket.wait_seconds || Math.max(0, Math.round((Date.now() - new Date(ticket.registered_at).getTime()) / 1000));
                    db.prepare("UPDATE tickets SET status = 'Called', called_at = ?, wait_seconds = ?, counter_id = ?, counter_name = ? WHERE id = ?")
                        .run(nowIso, waitSeconds, assignedCounterId, assignedCounterName, ticket.id);
                } else if (nextStatus === 'In Service') {
                    const waitSeconds = ticket.wait_seconds || Math.max(0, Math.round((Date.now() - new Date(ticket.registered_at).getTime()) / 1000));
                    db.prepare("UPDATE tickets SET status = 'In Service', called_at = COALESCE(called_at, ?), started_at = ?, wait_seconds = ?, counter_id = ?, counter_name = ? WHERE id = ?")
                        .run(nowIso, nowIso, waitSeconds, assignedCounterId, assignedCounterName, ticket.id);
                    if (assignedCounterId) {
                        db.prepare("UPDATE counters SET status = 'Busy', current_ticket_id = ?, updated_at = ? WHERE id = ?")
                            .run(ticket.id, nowIso, assignedCounterId);
                    }
                } else if (nextStatus === 'Skipped') {
                    if (ticket.counter_id) {
                        db.prepare("UPDATE counters SET status = 'Available', current_ticket_id = NULL, updated_at = ? WHERE id = ? AND current_ticket_id = ?")
                            .run(nowIso, ticket.counter_id, ticket.id);
                    }
                    db.prepare("UPDATE tickets SET status = 'Skipped', counter_id = NULL, counter_name = '' WHERE id = ?").run(ticket.id);
                } else if (nextStatus === 'Completed') {
                    db.prepare("UPDATE tickets SET status = 'Completed', completed_at = ? WHERE id = ?").run(nowIso, ticket.id);
                    if (ticket.counter_id) {
                        db.prepare("UPDATE counters SET status = 'Available', current_ticket_id = NULL, updated_at = ? WHERE id = ? AND current_ticket_id = ?")
                            .run(nowIso, ticket.counter_id, ticket.id);
                    }
                }

                const updated = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id);
                return sendJson(res, 200, {
                    ticket: updated,
                    message: `Token ${updated.token_number} updated to ${updated.status}.`
                });
            }

            /* --- Counter Management --- */
            if (req.method === 'GET' && pathname === '/api/counters') {
                return sendJson(res, 200, { counters: getAllCountersEnriched() });
            }

            if (req.method === 'POST' && pathname === '/api/counters') {
                if (currentUser.role !== 'admin') {
                    return sendJson(res, 403, { error: 'Only Administrators can add new counters.' });
                }
                const body = await readJsonBody(req);
                const name = sanitizeString(body.name, 60);
                const staffId = body.staffId ? Number(body.staffId) : null;
                const serviceCodes = Array.isArray(body.serviceCodes) ? body.serviceCodes : ['OTHER_SERVICES'];

                if (name.length < 3) return sendJson(res, 400, { error: 'Counter name is required.' });

                const maxNum = db.prepare('SELECT COALESCE(MAX(counter_number), 0) AS m FROM counters').get().m;
                const nextNum = Number(maxNum) + 1;
                let staffName = 'Unassigned';
                if (staffId) {
                    const st = db.prepare('SELECT full_name FROM users WHERE id = ?').get(staffId);
                    if (st) staffName = st.full_name;
                }

                const nowIso = new Date().toISOString();
                db.prepare(`
                    INSERT INTO counters (counter_number, name, staff_id, staff_name, service_codes, status, updated_at)
                    VALUES (?, ?, ?, ?, ?, 'Available', ?)
                `).run(nextNum, name, staffId, staffName, JSON.stringify(serviceCodes), nowIso);

                return sendJson(res, 201, {
                    counters: getAllCountersEnriched(),
                    message: `Counter ${nextNum} created.`
                });
            }

            const counterMatch = pathname.match(/^\/api\/counters\/(\d+)$/);
            if (req.method === 'PATCH' && counterMatch) {
                const counterId = Number(counterMatch[1]);
                const counter = db.prepare('SELECT * FROM counters WHERE id = ?').get(counterId);
                if (!counter) return sendJson(res, 404, { error: 'Counter not found.' });

                const body = await readJsonBody(req);
                const nowIso = new Date().toISOString();

                if (currentUser.role !== 'admin' && (body.name !== undefined || body.serviceCodes !== undefined || body.staffId !== undefined)) {
                    return sendJson(res, 403, { error: 'Only Administrators can reconfigure counter services or staff.' });
                }

                const name = body.name !== undefined ? sanitizeString(body.name, 60) : counter.name;
                const status = body.status !== undefined ? sanitizeString(body.status, 20) : counter.status;
                if (!['Available', 'Busy', 'Offline'].includes(status)) {
                    return sendJson(res, 400, { error: 'Invalid counter status.' });
                }

                let staffId = counter.staff_id;
                let staffName = counter.staff_name;
                if (body.staffId !== undefined) {
                    staffId = body.staffId ? Number(body.staffId) : null;
                    if (staffId) {
                        const st = db.prepare('SELECT full_name FROM users WHERE id = ?').get(staffId);
                        staffName = st ? st.full_name : 'Unassigned';
                    } else {
                        staffName = 'Unassigned';
                    }
                }

                let serviceCodesJson = counter.service_codes;
                if (Array.isArray(body.serviceCodes)) {
                    if (body.serviceCodes.length === 0) {
                        return sendJson(res, 400, { error: 'Select at least one banking service for this counter.' });
                    }
                    serviceCodesJson = JSON.stringify(body.serviceCodes);
                }

                db.prepare(`
                    UPDATE counters
                    SET name = ?, staff_id = ?, staff_name = ?, service_codes = ?, status = ?, updated_at = ?
                    WHERE id = ?
                `).run(name, staffId, staffName, serviceCodesJson, status, nowIso, counterId);

                return sendJson(res, 200, {
                    counters: getAllCountersEnriched(),
                    message: `${name} updated.`
                });
            }

            const counterAssignMatch = pathname.match(/^\/api\/counters\/(\d+)\/assign-next$/);
            if (req.method === 'POST' && counterAssignMatch) {
                const counterId = Number(counterAssignMatch[1]);
                const resAssign = assignNextTicketToCounter(counterId);
                if (resAssign.error) return sendJson(res, resAssign.status, { error: resAssign.error });
                return sendJson(res, 200, {
                    ticket: resAssign.ticket,
                    counters: getAllCountersEnriched(),
                    message: `Assigned ${resAssign.ticket.token_number} (${resAssign.ticket.customer_name}) to Counter.`
                });
            }

            const counterCompleteMatch = pathname.match(/^\/api\/counters\/(\d+)\/complete$/);
            if (req.method === 'POST' && counterCompleteMatch) {
                const counterId = Number(counterCompleteMatch[1]);
                const counter = db.prepare('SELECT * FROM counters WHERE id = ?').get(counterId);
                if (!counter) return sendJson(res, 404, { error: 'Counter not found.' });
                if (!counter.current_ticket_id) return sendJson(res, 400, { error: 'No active customer at this counter.' });

                const nowIso = new Date().toISOString();
                db.prepare("UPDATE tickets SET status = 'Completed', completed_at = ? WHERE id = ?").run(nowIso, counter.current_ticket_id);
                db.prepare("UPDATE counters SET status = 'Available', current_ticket_id = NULL, updated_at = ? WHERE id = ?").run(nowIso, counterId);

                return sendJson(res, 200, {
                    counters: getAllCountersEnriched(),
                    message: `${counter.name} completed service and is now Available.`
                });
            }

            /* --- Customer History --- */
            if (req.method === 'GET' && pathname === '/api/history') {
                const search = sanitizeString(reqUrl.searchParams.get('search') || '', 60);
                const service = sanitizeString(reqUrl.searchParams.get('service') || '', 40);
                const status = sanitizeString(reqUrl.searchParams.get('status') || '', 30);

                let sql = 'SELECT * FROM tickets WHERE 1=1';
                const params = [];
                if (service && service !== 'ALL') {
                    sql += ' AND service_code = ?';
                    params.push(service);
                }
                if (status && status !== 'ALL') {
                    sql += ' AND status = ?';
                    params.push(status);
                }
                if (search) {
                    sql += ' AND (LOWER(token_number) LIKE ? OR LOWER(customer_name) LIKE ?)';
                    const q = `%${search.toLowerCase()}%`;
                    params.push(q, q);
                }
                sql += ' ORDER BY id DESC LIMIT 250';

                const records = db.prepare(sql).all(...params);
                return sendJson(res, 200, { records });
            }

            /* --- Appointments --- */
            if (req.method === 'GET' && pathname === '/api/appointments') {
                const appointments = db.prepare('SELECT * FROM appointments ORDER BY preferred_date ASC, id DESC').all();
                return sendJson(res, 200, { appointments });
            }

            if (req.method === 'POST' && pathname === '/api/appointments') {
                const body = await readJsonBody(req);
                const customerName = sanitizeString(body.customerName, 50);
                const mobile = sanitizeString(body.mobile, 20);
                const serviceCode = sanitizeString(body.serviceCode, 40);
                const preferredDate = sanitizeString(body.preferredDate, 20);
                const timeSlot = sanitizeString(body.timeSlot, 40);

                if (customerName.length < 2) return sendJson(res, 400, { error: 'Customer name is required.' });
                if (!/^\d{4}-\d{2}-\d{2}$/.test(preferredDate)) return sendJson(res, 400, { error: 'Select a valid preferred date.' });
                if (!timeSlot) return sendJson(res, 400, { error: 'Select an available time slot.' });

                const service = db.prepare('SELECT * FROM services WHERE code = ?').get(serviceCode);
                if (!service) return sendJson(res, 400, { error: 'Select a valid banking service.' });

                const nowIso = new Date().toISOString();
                const resIns = db.prepare(`
                    INSERT INTO appointments (customer_name, mobile, service_code, service_name, preferred_date, time_slot, status, created_at, is_sample)
                    VALUES (?, ?, ?, ?, ?, ?, 'Scheduled', ?, 0)
                `).run(customerName, mobile, service.code, service.name, preferredDate, timeSlot, nowIso);

                const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(resIns.lastInsertRowid);
                return sendJson(res, 201, {
                    appointment: appt,
                    message: `Appointment booked for ${appt.customer_name} on ${appt.preferred_date} (${appt.time_slot}).`
                });
            }

            const apptMatch = pathname.match(/^\/api\/appointments\/(\d+)$/);
            if (req.method === 'PATCH' && apptMatch) {
                const id = Number(apptMatch[1]);
                const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
                if (!appt) return sendJson(res, 404, { error: 'Appointment not found.' });

                const body = await readJsonBody(req);
                const status = sanitizeString(body.status, 30);
                if (!['Scheduled', 'Checked In', 'Completed', 'Cancelled'].includes(status)) {
                    return sendJson(res, 400, { error: 'Invalid appointment status.' });
                }

                db.prepare('UPDATE appointments SET status = ? WHERE id = ?').run(status, id);

                let generatedTicket = null;
                if (status === 'Checked In') {
                    const service = db.prepare('SELECT * FROM services WHERE code = ?').get(appt.service_code);
                    if (service) {
                        const { seqNumber, tokenNumber } = generateNextToken(service.prefix);
                        const nowIso = new Date().toISOString();
                        const tRes = db.prepare(`
                            INSERT INTO tickets (seq_number, token_number, customer_name, mobile, service_code, service_name, status, registered_at, is_sample)
                            VALUES (?, ?, ?, ?, ?, ?, 'Waiting', ?, 0)
                        `).run(seqNumber, tokenNumber, appt.customer_name, appt.mobile, service.code, service.name, nowIso);
                        generatedTicket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(tRes.lastInsertRowid);
                    }
                }

                return sendJson(res, 200, {
                    appointment: db.prepare('SELECT * FROM appointments WHERE id = ?').get(id),
                    generatedTicket,
                    message: generatedTicket
                        ? `Checked in & generated Token ${generatedTicket.token_number}.`
                        : `Appointment marked as ${status}.`
                });
            }

            /* --- Reports & Analytics + CSV Export --- */
            if (req.method === 'GET' && pathname === '/api/reports') {
                const now = new Date();
                const dayCutoff = now.toISOString().slice(0, 10);
                const weekCutoff = new Date(now.getTime() - 7 * 86400000).toISOString();
                const monthCutoff = new Date(now.getTime() - 30 * 86400000).toISOString();

                const dailyTotal = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE substr(registered_at, 1, 10) = ?`).get(dayCutoff).c;
                const weeklyTotal = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE registered_at >= ?`).get(weekCutoff).c;
                const monthlyTotal = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE registered_at >= ?`).get(monthCutoff).c;
                const completedTotal = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE status = 'Completed'`).get().c;
                const pendingTotal = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE status IN ('Waiting', 'Called', 'In Service', 'Skipped')`).get().c;
                const avgWaitSec = db.prepare(`SELECT COALESCE(AVG(wait_seconds), 0) AS a FROM tickets WHERE wait_seconds > 0`).get().a;

                const topServices = db.prepare(`
                    SELECT service_name, service_code, COUNT(*) AS total,
                           SUM(CASE WHEN status = 'Completed' THEN 1 ELSE 0 END) AS completed,
                           ROUND(AVG(CASE WHEN wait_seconds > 0 THEN wait_seconds / 60.0 END), 1) AS avg_wait_min
                    FROM tickets
                    GROUP BY service_code, service_name
                    ORDER BY total DESC
                `).all();

                const counterPerf = db.prepare(`
                    SELECT c.counter_number, c.name, c.staff_name, c.status,
                           COUNT(t.id) AS total_handled,
                           SUM(CASE WHEN t.status = 'Completed' THEN 1 ELSE 0 END) AS completed_count
                    FROM counters c
                    LEFT JOIN tickets t ON t.counter_id = c.id
                    GROUP BY c.id
                    ORDER BY c.counter_number ASC
                `).all();

                return sendJson(res, 200, {
                    summary: {
                        dailyTotal,
                        weeklyTotal,
                        monthlyTotal,
                        completedTotal,
                        pendingTotal,
                        avgWaitMinutes: Math.round((Number(avgWaitSec) / 60) * 10) / 10
                    },
                    topServices,
                    counterPerf
                });
            }

            if (req.method === 'GET' && pathname === '/api/reports/export') {
                const rows = db.prepare('SELECT token_number, customer_name, service_name, status, counter_name, registered_at, completed_at, wait_seconds FROM tickets ORDER BY id DESC').all();
                const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
                const header = ['Token Number', 'Customer Name', 'Service', 'Status', 'Counter', 'Registered At', 'Completed At', 'Wait (Seconds)'].join(',');
                const lines = rows.map((r) => [
                    csvEscape(r.token_number),
                    csvEscape(r.customer_name),
                    csvEscape(r.service_name),
                    csvEscape(r.status),
                    csvEscape(r.counter_name || 'Unassigned'),
                    csvEscape(r.registered_at),
                    csvEscape(r.completed_at || ''),
                    csvEscape(r.wait_seconds || 0)
                ].join(','));

                res.writeHead(200, {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': 'attachment; filename="bank-queue-report.csv"',
                    'Cache-Control': 'no-store'
                });
                res.end([header, ...lines].join('\r\n'));
                return;
            }

            /* --- Feedback --- */
            if (req.method === 'GET' && pathname === '/api/feedback') {
                const feedbackList = db.prepare('SELECT * FROM feedback ORDER BY id DESC').all();
                const avgRow = db.prepare('SELECT COALESCE(AVG(rating), 0) AS avgRating, COUNT(*) AS total FROM feedback').get();
                return sendJson(res, 200, {
                    feedback: feedbackList,
                    averageRating: Math.round(Number(avgRow.avgRating) * 10) / 10,
                    total: avgRow.total
                });
            }

            if (req.method === 'POST' && pathname === '/api/feedback') {
                const body = await readJsonBody(req);
                const tokenNumber = sanitizeString(body.tokenNumber || '', 20);
                const customerName = sanitizeString(body.customerName || '', 50);
                const serviceName = sanitizeString(body.serviceName || '', 60);
                const rating = Number(body.rating);
                const experience = sanitizeString(body.experience || '', 40);
                const comment = sanitizeString(body.comment || '', 300);

                if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
                    return sendJson(res, 400, { error: 'Please select a star rating from 1 to 5.' });
                }
                if (customerName.length < 2) {
                    return sendJson(res, 400, { error: 'Customer name is required.' });
                }
                if (!experience) {
                    return sendJson(res, 400, { error: 'Please select your service experience.' });
                }

                let ticketId = null;
                if (tokenNumber) {
                    const t = db.prepare('SELECT id FROM tickets WHERE UPPER(token_number) = ?').get(tokenNumber.toUpperCase());
                    if (t) ticketId = t.id;
                }

                const nowIso = new Date().toISOString();
                const ins = db.prepare(`
                    INSERT INTO feedback (ticket_id, token_number, customer_name, service_name, rating, experience, comment, created_at, is_sample)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
                `).run(ticketId, tokenNumber, customerName, serviceName || 'General Banking', rating, experience, comment, nowIso);

                return sendJson(res, 201, {
                    feedback: db.prepare('SELECT * FROM feedback WHERE id = ?').get(ins.lastInsertRowid),
                    message: 'Thank you! Customer feedback recorded.'
                });
            }

            /* --- Staff Management --- */
            if (req.method === 'GET' && pathname === '/api/staff') {
                const staff = db.prepare(`
                    SELECT u.id, u.username, u.role, u.full_name, u.staff_code, u.assigned_counter_id,
                           u.availability, u.is_active, u.created_at, c.name AS counter_name
                    FROM users u
                    LEFT JOIN counters c ON c.id = u.assigned_counter_id
                    ORDER BY u.role ASC, u.id ASC
                `).all();
                return sendJson(res, 200, { staff });
            }

            if (req.method === 'POST' && pathname === '/api/staff') {
                if (currentUser.role !== 'admin') {
                    return sendJson(res, 403, { error: 'Only Administrators can create staff accounts.' });
                }
                const body = await readJsonBody(req);
                const fullName = sanitizeString(body.fullName, 60);
                const staffCode = sanitizeString(body.staffCode, 20);
                const username = sanitizeString(body.username, 30);
                const password = typeof body.password === 'string' ? body.password : '';
                const role = body.role === 'admin' ? 'admin' : 'staff';
                const assignedCounterId = body.assignedCounterId ? Number(body.assignedCounterId) : null;
                const availability = ['Available', 'Busy', 'On Break', 'Offline'].includes(body.availability) ? body.availability : 'Available';

                if (fullName.length < 2 || !staffCode || username.length < 3 || password.length < 6) {
                    return sendJson(res, 400, { error: 'Provide full name, staff ID, username (3+ chars), and password (6+ chars).' });
                }

                try {
                    const nowIso = new Date().toISOString();
                    const resUser = db.prepare(`
                        INSERT INTO users (username, password_hash, role, full_name, staff_code, assigned_counter_id, availability, is_active, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
                    `).run(username, hashPassword(password), role, fullName, staffCode, assignedCounterId, availability, nowIso);

                    if (assignedCounterId) {
                        db.prepare('UPDATE counters SET staff_id = ?, staff_name = ?, updated_at = ? WHERE id = ?')
                            .run(resUser.lastInsertRowid, fullName, nowIso, assignedCounterId);
                    }

                    return sendJson(res, 201, { message: `Staff account ${fullName} (${staffCode}) created.` });
                } catch (err) {
                    return sendJson(res, 400, { error: 'Username or Staff ID already exists.' });
                }
            }

            const staffMatch = pathname.match(/^\/api\/staff\/(\d+)$/);
            if (req.method === 'PATCH' && staffMatch) {
                if (currentUser.role !== 'admin') {
                    return sendJson(res, 403, { error: 'Only Administrators can modify staff accounts.' });
                }
                const staffId = Number(staffMatch[1]);
                const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(staffId);
                if (!existing) return sendJson(res, 404, { error: 'Staff member not found.' });

                const body = await readJsonBody(req);
                const availability = body.availability && ['Available', 'Busy', 'On Break', 'Offline'].includes(body.availability)
                    ? body.availability
                    : existing.availability;
                const assignedCounterId = body.assignedCounterId !== undefined
                    ? (body.assignedCounterId ? Number(body.assignedCounterId) : null)
                    : existing.assigned_counter_id;
                const isActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : existing.is_active;

                db.prepare('UPDATE users SET availability = ?, assigned_counter_id = ?, is_active = ? WHERE id = ?')
                    .run(availability, assignedCounterId, isActive, staffId);

                return sendJson(res, 200, { message: `${existing.full_name} updated.` });
            }

            /* --- In-App Customer Notifications --- */
            if (req.method === 'GET' && pathname === '/api/notifications') {
                const list = db.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT 20').all();
                const unreadCount = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE is_read = 0').get().c;
                return sendJson(res, 200, { notifications: list, unreadCount });
            }

            if (req.method === 'POST' && pathname === '/api/notifications/read') {
                db.prepare('UPDATE notifications SET is_read = 1 WHERE is_read = 0').run();
                return sendJson(res, 200, { ok: true });
            }

            /* --- Settings & Original C Queue Engine Verification --- */
            if (req.method === 'GET' && pathname === '/api/settings') {
                const rows = db.prepare('SELECT key, value FROM settings').all();
                const settings = {};
                for (const r of rows) settings[r.key] = r.value;
                return sendJson(res, 200, {
                    settings,
                    cEngine: {
                        sourceFile: 'queue.c',
                        binaryFile: path.basename(EXE_PATH),
                        binaryExists: fs.existsSync(EXE_PATH),
                        databaseFile: path.basename(DB_PATH)
                    }
                });
            }

            if (req.method === 'PATCH' && pathname === '/api/settings') {
                if (currentUser.role !== 'admin') {
                    return sendJson(res, 403, { error: 'Only Administrators can update system settings.' });
                }
                const body = await readJsonBody(req);
                const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
                if (typeof body.branch_name === 'string' && body.branch_name.trim()) {
                    upsert.run('branch_name', sanitizeString(body.branch_name, 80));
                }
                if (typeof body.branch_code === 'string' && body.branch_code.trim()) {
                    upsert.run('branch_code', sanitizeString(body.branch_code, 20));
                }
                if (typeof body.sms_notifications_enabled === 'string') {
                    upsert.run('sms_notifications_enabled', body.sms_notifications_enabled === 'true' ? 'true' : 'false');
                }
                if (typeof body.whatsapp_notifications_enabled === 'string') {
                    upsert.run('whatsapp_notifications_enabled', body.whatsapp_notifications_enabled === 'true' ? 'true' : 'false');
                }
                return sendJson(res, 200, { message: 'Branch settings saved.' });
            }

            if (req.method === 'POST' && pathname === '/api/c-engine/run') {
                const body = await readJsonBody(req);
                const names = Array.isArray(body.names) && body.names.length > 0
                    ? body.names.map((n) => sanitizeString(n, 49)).filter(Boolean).slice(0, 5)
                    : ['Aarav Mehta', 'Priya Sharma'];

                /* Build a real stdin sequence for queue.exe: Enqueue names, Display (3), Peek (4), Count (5), Dequeue (2), Display (3), Exit (6) */
                const lines = [];
                for (const n of names) {
                    lines.push('1', n);
                }
                lines.push('3', '4', '5', '2', '3', '6', '');
                const stdout = await runCQueueBinary(lines.join('\n'));
                return sendJson(res, 200, {
                    executedBinary: path.basename(EXE_PATH),
                    cSource: 'queue.c',
                    stdout
                });
            }

            return sendJson(res, 404, { error: 'API endpoint not found.' });
        }

        return sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
        return sendJson(res, 500, { error: err.message || 'Internal server error.' });
    }
});

server.listen(PORT, HOST, () => {
    console.log('==============================================================');
    console.log('  Smart Bank Queue & Customer Service Management Application');
    console.log('==============================================================');
    console.log(`  App URL:      http://${HOST}:${PORT}`);
    console.log(`  SQLite DB:    ${DB_PATH}`);
    console.log(`  C Engine:     ${path.basename(EXE_PATH)} (${fs.existsSync(EXE_PATH) ? 'ready' : 'missing'})`);
    console.log('  Press Ctrl+C to stop the server.');
    console.log('==============================================================');
});
