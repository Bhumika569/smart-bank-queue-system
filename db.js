/*
 * db.js — Persistent SQLite Database Layer (Node.js built-in node:sqlite)
 * -----------------------------------------------------------------------
 * Stores users, sessions, banking services, counters, queue tickets,
 * appointments, feedback, and branch settings in a local SQLite database.
 *
 * Note: queue.c remains completely unchanged as the original C Circular Queue
 * DSA implementation and can be invoked directly via server.js.
 */

const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB_PATH
    ? path.resolve(__dirname, process.env.DB_PATH)
    : path.join(__dirname, 'bank_queue.db');

const db = new DatabaseSync(DB_PATH);

/* Enable foreign keys and WAL mode for reliable concurrent reads */
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

/* ---------- Password & Token Hashing Helpers ---------- */
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.includes(':')) return false;
    const [salt, originalHex] = storedHash.split(':');
    const derivedBuf = crypto.scryptSync(String(password), salt, 64);
    const originalBuf = Buffer.from(originalHex, 'hex');
    if (derivedBuf.length !== originalBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

function hashSessionToken(rawToken) {
    const secret = process.env.SESSION_SECRET || 'smart-bank-dev-secret-2026';
    return crypto.createHmac('sha256', secret).update(rawToken).digest('hex');
}

/* ---------- Schema Initialization ---------- */
function initSchema() {
    db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('admin', 'staff')),
            full_name TEXT NOT NULL,
            staff_code TEXT NOT NULL UNIQUE,
            assigned_counter_id INTEGER,
            availability TEXT NOT NULL DEFAULT 'Available'
                CHECK(availability IN ('Available', 'Busy', 'On Break', 'Offline')),
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS services (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            code TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            prefix TEXT NOT NULL,
            description TEXT NOT NULL,
            estimated_minutes INTEGER NOT NULL DEFAULT 5,
            icon_key TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS counters (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            counter_number INTEGER NOT NULL UNIQUE,
            name TEXT NOT NULL,
            staff_id INTEGER,
            staff_name TEXT NOT NULL DEFAULT 'Unassigned',
            service_codes TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'Available'
                CHECK(status IN ('Available', 'Busy', 'Offline')),
            current_ticket_id INTEGER,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tickets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            seq_number INTEGER NOT NULL,
            token_number TEXT NOT NULL UNIQUE,
            customer_name TEXT NOT NULL,
            mobile TEXT DEFAULT '',
            service_code TEXT NOT NULL,
            service_name TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Waiting'
                CHECK(status IN ('Waiting', 'Called', 'In Service', 'Skipped', 'Completed')),
            counter_id INTEGER,
            counter_name TEXT DEFAULT '',
            registered_at TEXT NOT NULL,
            called_at TEXT,
            started_at TEXT,
            completed_at TEXT,
            wait_seconds INTEGER DEFAULT 0,
            is_sample INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS appointments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_name TEXT NOT NULL,
            mobile TEXT DEFAULT '',
            service_code TEXT NOT NULL,
            service_name TEXT NOT NULL,
            preferred_date TEXT NOT NULL,
            time_slot TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Scheduled'
                CHECK(status IN ('Scheduled', 'Checked In', 'Completed', 'Cancelled')),
            created_at TEXT NOT NULL,
            is_sample INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS feedback (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ticket_id INTEGER,
            token_number TEXT DEFAULT '',
            customer_name TEXT NOT NULL,
            service_name TEXT NOT NULL,
            rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
            experience TEXT NOT NULL,
            comment TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            is_sample INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS call_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ticket_id INTEGER NOT NULL,
            token_number TEXT NOT NULL,
            service_name TEXT NOT NULL,
            counter_id INTEGER,
            counter_number INTEGER,
            counter_name TEXT DEFAULT '',
            event_type TEXT NOT NULL CHECK(event_type IN ('CALLED', 'RECALLED')),
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS notifications (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ticket_id INTEGER,
            token_number TEXT NOT NULL,
            customer_name TEXT NOT NULL,
            type TEXT NOT NULL CHECK(type IN ('approaching', 'called')),
            title TEXT NOT NULL,
            message TEXT NOT NULL,
            counter_number INTEGER,
            is_read INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
    `);
}

/* ---------- Seed Initial Data (First Run Only) ---------- */
function seedInitialData() {
    const now = new Date();
    const isoNow = now.toISOString();

    /* 1. Banking Services (all 11 required categories) */
    const serviceCount = db.prepare('SELECT COUNT(*) AS c FROM services').get().c;
    if (serviceCount === 0) {
        const services = [
            ['CASH_DEPOSIT', 'Cash Deposit', 'CD', 'Deposit cash into savings or current accounts.', 4, 'deposit'],
            ['CASH_WITHDRAWAL', 'Cash Withdrawal', 'CW', 'Withdraw cash over the teller counter.', 4, 'withdraw'],
            ['NEW_ACCOUNT', 'New Account Opening', 'NA', 'Open savings, current, or fixed deposit accounts.', 12, 'account'],
            ['PASSBOOK_UPDATE', 'Passbook Update', 'PU', 'Print and verify recent passbook transactions.', 3, 'passbook'],
            ['MONEY_TRANSFER', 'Money Transfer', 'MT', 'NEFT, RTGS, IMPS, and domestic wire transfers.', 7, 'transfer'],
            ['CHEQUE_DEPOSIT', 'Cheque Deposit', 'CH', 'Submit local or outstation cheques for collection.', 4, 'cheque'],
            ['CHEQUE_CLEARANCE', 'Cheque Clearance', 'CC', 'Track clearing status or resolve cheque holds.', 6, 'clearance'],
            ['BALANCE_ENQUIRY', 'Balance Enquiry', 'BE', 'Account balance, mini-statement, and status check.', 2, 'balance'],
            ['LOAN_ENQUIRY', 'Loan Enquiry', 'LE', 'Home, personal, education, and business loan consultation.', 10, 'loan'],
            ['ATM_CARD', 'ATM / Debit Card Services', 'AT', 'New card request, PIN reset, or card replacement.', 5, 'card'],
            ['OTHER_SERVICES', 'Other Banking Services', 'OB', 'KYC updates, locker requests, and general assistance.', 6, 'other']
        ];

        const insertService = db.prepare(`
            INSERT INTO services (code, name, prefix, description, estimated_minutes, icon_key)
            VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const s of services) {
            insertService.run(...s);
        }
    }

    /* 2. Default Settings */
    const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    insertSetting.run('branch_name', 'National Trust Bank — Main Branch');
    insertSetting.run('branch_code', 'NTB-001');
    insertSetting.run('circular_queue_capacity', '50');
    insertSetting.run('auto_assign_counters', 'true');
    insertSetting.run('sms_notifications_enabled', 'false');
    insertSetting.run('whatsapp_notifications_enabled', 'false');

    /* 3. Users (Admin + Staff) */
    const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    if (userCount === 0) {
        const adminUser = process.env.ADMIN_USERNAME || 'admin';
        const adminPass = process.env.ADMIN_PASSWORD || 'Admin@Bank2026';
        const staffUser = process.env.STAFF_USERNAME || 'staff1';
        const staffPass = process.env.STAFF_PASSWORD || 'Staff@Bank2026';

        const insertUser = db.prepare(`
            INSERT INTO users (username, password_hash, role, full_name, staff_code, assigned_counter_id, availability, is_active, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
        `);

        insertUser.run(adminUser, hashPassword(adminPass), 'admin', 'Ananya Deshmukh', 'ADM-101', null, 'Available', isoNow);
        insertUser.run(staffUser, hashPassword(staffPass), 'staff', 'Rahul Verma', 'STF-201', 1, 'Available', isoNow);
        insertUser.run('staff2', hashPassword(staffPass), 'staff', 'Sneha Iyer', 'STF-202', 2, 'Available', isoNow);
        insertUser.run('staff3', hashPassword(staffPass), 'staff', 'Vikram Nair', 'STF-203', 3, 'Available', isoNow);
    }

    /* 4. Counters (Counter 1, Counter 2, Counter 3) */
    const counterCount = db.prepare('SELECT COUNT(*) AS c FROM counters').get().c;
    if (counterCount === 0) {
        const insertCounter = db.prepare(`
            INSERT INTO counters (counter_number, name, staff_id, staff_name, service_codes, status, current_ticket_id, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
        `);

        insertCounter.run(
            1,
            'Counter 1 — Teller & Cash Desk',
            2,
            'Rahul Verma',
            JSON.stringify(['CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PASSBOOK_UPDATE', 'BALANCE_ENQUIRY']),
            'Available',
            isoNow
        );
        insertCounter.run(
            2,
            'Counter 2 — Transfers & Cheques',
            3,
            'Sneha Iyer',
            JSON.stringify(['MONEY_TRANSFER', 'CHEQUE_DEPOSIT', 'CHEQUE_CLEARANCE', 'ATM_CARD']),
            'Available',
            isoNow
        );
        insertCounter.run(
            3,
            'Counter 3 — Accounts & Loans',
            4,
            'Vikram Nair',
            JSON.stringify(['NEW_ACCOUNT', 'LOAN_ENQUIRY', 'OTHER_SERVICES']),
            'Available',
            isoNow
        );
    }

    /* 5. Realistic Sample Demonstration Data (marked is_sample = 1) */
    const ticketCount = db.prepare('SELECT COUNT(*) AS c FROM tickets').get().c;
    if (ticketCount === 0) {
        const minsAgo = (m) => new Date(now.getTime() - m * 60000).toISOString();
        const daysAgo = (d, m) => new Date(now.getTime() - (d * 86400000 + m * 60000)).toISOString();

        const insertTicket = db.prepare(`
            INSERT INTO tickets (
                seq_number, token_number, customer_name, mobile, service_code, service_name,
                status, counter_id, counter_name, registered_at, called_at, started_at, completed_at, wait_seconds, is_sample
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `);

        /* Historical completed sample tickets (for weekly/monthly analytics & history) */
        insertTicket.run(1, 'CD-101', 'Sample: Aarav Mehta', '98000-00101', 'CASH_DEPOSIT', 'Cash Deposit', 'Completed', 1, 'Counter 1 — Teller & Cash Desk', daysAgo(5, 40), daysAgo(5, 36), daysAgo(5, 35), daysAgo(5, 31), 240);
        insertTicket.run(2, 'LE-102', 'Sample: Kavita Rao', '98000-00102', 'LOAN_ENQUIRY', 'Loan Enquiry', 'Completed', 3, 'Counter 3 — Accounts & Loans', daysAgo(2, 50), daysAgo(2, 43), daysAgo(2, 42), daysAgo(2, 33), 420);
        insertTicket.run(3, 'MT-103', 'Sample: Arjun Kapoor', '', 'MONEY_TRANSFER', 'Money Transfer', 'Completed', 2, 'Counter 2 — Transfers & Cheques', minsAgo(55), minsAgo(51), minsAgo(50), minsAgo(44), 240);
        insertTicket.run(4, 'CW-104', 'Sample: Meera Joshi', '98000-00104', 'CASH_WITHDRAWAL', 'Cash Withdrawal', 'Completed', 1, 'Counter 1 — Teller & Cash Desk', minsAgo(42), minsAgo(39), minsAgo(38), minsAgo(34), 180);
        insertTicket.run(5, 'NA-105', 'Sample: Devansh Kulkarni', '98000-00105', 'NEW_ACCOUNT', 'New Account Opening', 'Completed', 3, 'Counter 3 — Accounts & Loans', minsAgo(35), minsAgo(30), minsAgo(29), minsAgo(19), 300);

        /* Currently In Service at Counter 2 */
        const inServiceRes = insertTicket.run(6, 'CH-106', 'Sample: Nisha Bansal', '98000-00106', 'CHEQUE_DEPOSIT', 'Cheque Deposit', 'In Service', 2, 'Counter 2 — Transfers & Cheques', minsAgo(14), minsAgo(9), minsAgo(8), null, 300);
        db.prepare(`UPDATE counters SET status = 'Busy', current_ticket_id = ?, updated_at = ? WHERE id = 2`).run(inServiceRes.lastInsertRowid, isoNow);

        /* Active Waiting Queue (FIFO order) */
        insertTicket.run(7, 'CD-107', 'Sample: Rohan Malhotra', '98000-00107', 'CASH_DEPOSIT', 'Cash Deposit', 'Waiting', null, '', minsAgo(10), null, null, null, 0);
        insertTicket.run(8, 'AT-108', 'Sample: Pooja Menon', '', 'ATM_CARD', 'ATM / Debit Card Services', 'Waiting', null, '', minsAgo(7), null, null, null, 0);
        insertTicket.run(9, 'PU-109', 'Sample: Siddharth Jain', '98000-00109', 'PASSBOOK_UPDATE', 'Passbook Update', 'Waiting', null, '', minsAgo(4), null, null, null, 0);
        insertTicket.run(10, 'LE-110', 'Sample: Divya Krishnan', '98000-00110', 'LOAN_ENQUIRY', 'Loan Enquiry', 'Waiting', null, '', minsAgo(2), null, null, null, 0);

        /* Sample Appointments */
        const todayDate = now.toISOString().slice(0, 10);
        const tomorrowDate = new Date(now.getTime() + 86400000).toISOString().slice(0, 10);
        const insertAppt = db.prepare(`
            INSERT INTO appointments (customer_name, mobile, service_code, service_name, preferred_date, time_slot, status, created_at, is_sample)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        `);
        insertAppt.run('Sample: Harshvardhan Roy', '98000-00201', 'NEW_ACCOUNT', 'New Account Opening', todayDate, '11:00 AM - 11:30 AM', 'Scheduled', isoNow);
        insertAppt.run('Sample: Nandini Gupta', '98000-00202', 'LOAN_ENQUIRY', 'Loan Enquiry', tomorrowDate, '02:00 PM - 02:30 PM', 'Scheduled', isoNow);

        /* Sample Feedback */
        const insertFb = db.prepare(`
            INSERT INTO feedback (ticket_id, token_number, customer_name, service_name, rating, experience, comment, created_at, is_sample)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        `);
        insertFb.run(3, 'MT-103', 'Sample: Arjun Kapoor', 'Money Transfer', 5, 'Excellent', 'Smooth queue display and quick RTGS processing at Counter 2.', minsAgo(40));
        insertFb.run(4, 'CW-104', 'Sample: Meera Joshi', 'Cash Withdrawal', 4, 'Good', 'Clear token callout and minimal waiting time.', minsAgo(30));
    }
}

initSchema();
seedInitialData();

module.exports = {
    db,
    DB_PATH,
    hashPassword,
    verifyPassword,
    hashSessionToken,
    seedInitialData
};
