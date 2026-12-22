// Builds a throw-away database from Database/Project.sql, starts the real server against it
// and gives the tests small helpers. The real database is never touched: the test database
// name is DB_NAME + "_test", and it is dropped and rebuilt on every run.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');

const BACKEND = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(BACKEND, '.env') });

const BASE_DB = process.env.DB_NAME || 'airlines_aid';
const TEST_DB = `${BASE_DB.replace(/_test$/, '')}_test`;
const PORT = Number(process.env.TEST_PORT || 3999);
const BASE = `http://127.0.0.1:${PORT}/api`;
const PASSWORD = 'Test-only-password-1';
const connection = { host: process.env.DB_HOST, user: process.env.DB_USER, password: process.env.DB_PASSWORD };

async function rebuildDatabase() {
    const admin = await mysql.createConnection({ ...connection, multipleStatements: true });
    const sql = fs.readFileSync(path.join(BACKEND, '..', 'Database', 'Project.sql'), 'utf8')
        .replace(new RegExp(`\\b${BASE_DB}\\b`, 'g'), TEST_DB)
        .replace(/\bairlines_aid\b/g, TEST_DB);
    // Refuse to run anything that would still point at the real database.
    if (new RegExp(`(DATABASE|USE)\\s+(IF\\s+EXISTS\\s+)?\`?${BASE_DB}\`?\\s*;`, 'i').test(sql)) {
        throw new Error('Test schema still refers to the real database');
    }
    await admin.query(sql);
    await admin.end();
}

async function startServer() {
    const child = spawn(process.execPath, ['server.js'], {
        cwd: BACKEND,
        // Empty SMTP settings: the tests never send real email.
        env: { ...process.env, DB_NAME: TEST_DB, PORT: String(PORT), SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Server did not start:\n${log}`)), 20000);
        const read = (chunk) => {
            log += chunk;
            if (log.includes('Server is running')) { clearTimeout(timer); resolve(); }
        };
        child.stdout.on('data', read);
        child.stderr.on('data', read);
        child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Server exited (${code}):\n${log}`)); });
    });
    return child;
}

async function api(method, url, { token, body } = {}) {
    const res = await fetch(BASE + url, {
        method,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
}

async function createUser(db, email, role = 'User') {
    await db.query(
        'INSERT INTO User (Fname, Lname, Email, Password, Role, Email_Verified) VALUES (?, ?, ?, ?, ?, 1)',
        ['Test', role, email, await bcrypt.hash(PASSWORD, 4), role]
    );
    const res = await api('POST', '/login', { body: { email, password: PASSWORD } });
    if (res.status !== 200) throw new Error(`Login failed for ${email}: ${res.status} ${JSON.stringify(res.data)}`);
    return res.data.token;
}

async function setup() {
    await rebuildDatabase();
    const server = await startServer();
    const db = mysql.createPool({ ...connection, database: TEST_DB, connectionLimit: 4 });
    const teardown = async () => {
        await db.end();
        server.kill();
    };
    return { db, teardown };
}

module.exports = { setup, api, createUser };
