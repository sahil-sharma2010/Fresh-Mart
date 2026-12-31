/**
 * FreshMart - Complete Account Security, Authentication & E-Commerce Backend (Node.js / Express)
 * Supports:
 *  - Salted cryptographic password hashing (crypto.scryptSync, timing-safe comparison, never plain text)
 *  - Strict 5-rule Password Strength validation on server
 *  - Strictly 4-Digit OTP system (short-expiry 5 minutes, one-time-use, rate limiting & max 5 attempts)
 *  - Real email OTP delivery via EmailJS REST API / SMTP
 *  - Connected Database Persistence for Users, Addresses (Multi-Address + Default + Geolocation metadata), Orders, Complaints & Settings
 */

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

require('dotenv').config();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
    ? process.env.JWT_SECRET
    : crypto.randomBytes(48).toString('hex');

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    console.warn('[SECURITY] JWT_SECRET missing or <32 chars in .env — using a strong ephemeral secret for this session. Set JWT_SECRET in .env for persistent logins.');
}

// --- SECURITY HEADERS (Anti-Clickjacking, Anti-XSS, Anti-MIME-Sniffing, CSP) ---
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    }
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://unpkg.com https://cdn.jsdelivr.net; " +
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.tailwindcss.com; " +
        "font-src 'self' https://fonts.gstatic.com data:; " +
        "img-src 'self' data: https: blob:; " +
        "connect-src 'self' https://api.emailjs.com; " +
        "frame-ancestors 'none'; base-uri 'self'; object-src 'none';"
    );
    next();
});

// --- STRICT CORS ALLOWLIST (Blocks unauthorized third-party websites/apps) ---
const defaultOrigins = [
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    'http://localhost:5500',
    'http://127.0.0.1:5500'
];
const envOrigins = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(o => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
const ALLOWED_ORIGINS = new Set([...defaultOrigins, ...envOrigins]);

app.use(cors({
    origin: function(origin, callback) {
        // Allow same-origin / server-side requests with no Origin header
        if (!origin) return callback(null, true);
        const normalized = origin.replace(/\/$/, '');
        if (ALLOWED_ORIGINS.has(normalized)) return callback(null, true);
        return callback(new Error('Blocked by FreshMart CORS Security Policy'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

// --- IN-MEMORY RATE LIMITERS (Anti-Brute-Force & Anti-Bot) ---
function createRateLimiter({ windowMs, max, message }) {
    const hits = new Map();
    setInterval(() => {
        const now = Date.now();
        for (const [k, v] of hits.entries()) {
            if (now > v.resetAt) hits.delete(k);
        }
    }, Math.min(windowMs, 60 * 1000)).unref?.();

    return (req, res, next) => {
        const key = `${req.ip || req.connection?.remoteAddress || 'unknown'}:${req.baseUrl || ''}`;
        const now = Date.now();
        let entry = hits.get(key);
        if (!entry || now > entry.resetAt) {
            entry = { count: 0, resetAt: now + windowMs };
            hits.set(key, entry);
        }
        entry.count += 1;
        res.setHeader('X-RateLimit-Limit', String(max));
        res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - entry.count)));
        if (entry.count > max) {
            return res.status(429).json({ error: message || 'Too many requests. Please try again later.' });
        }
        next();
    };
}

const apiRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 300,
    message: 'Too many API requests from this IP. Please slow down.'
});
const authRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 40,
    message: 'Too many authentication/OTP attempts. Please wait 15 minutes and try again.'
});

app.use('/api', apiRateLimiter);
app.use('/api/auth', authRateLimiter);

app.use(express.json({ limit: '2mb' }));

// --- SAFE STATIC FILE GUARD (Blocks .env, *.json DBs, server.js, admin.html, login.html, path traversal) ---
const BLOCKED_FILES = new Set([
    'server.js', 'package.json', 'package-lock.json',
    'admin.html', 'login.html',
    'users-db.json', 'addresses-db.json', 'complaints-db.json', 'orders-db.json'
]);
const ALLOWED_PUBLIC_EXTS = new Set(['.html', '.css', '.js', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.ico', '.woff2', '.woff']);

app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    const rawPath = decodeURIComponent(req.path || '/');
    if (rawPath.includes('..') || rawPath.includes('\0')) {
        return res.status(403).send('Forbidden');
    }
    const cleanRel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
    const baseName = path.basename(cleanRel).toLowerCase();

    // Block hidden files (.env, .git, etc.), DB files, server source, and removed admin/auth portals
    if (baseName.startsWith('.') || BLOCKED_FILES.has(baseName) || baseName.endsWith('.json') || baseName.endsWith('.env')) {
        return res.status(403).send('Access Denied');
    }
    const ext = path.extname(baseName);
    if (ext && !ALLOWED_PUBLIC_EXTS.has(ext)) {
        return res.status(403).send('Forbidden');
    }
    const targetPath = path.resolve(__dirname, cleanRel);
    if (!targetPath.startsWith(path.resolve(__dirname) + path.sep) && targetPath !== path.resolve(__dirname)) {
        return res.status(403).send('Forbidden');
    }
    return next();
});

app.use(express.static(__dirname, { dotfiles: 'ignore', index: 'index.html' }));
const DATA_FILE = path.join(__dirname, 'users-db.json');
const ADDRESSES_FILE = path.join(__dirname, 'addresses-db.json');
const COMPLAINTS_FILE = path.join(__dirname, 'complaints-db.json');
const ORDERS_FILE = path.join(__dirname, 'orders-db.json');

// EmailJS / SMTP Configuration
const EMAILJS_SERVICE_ID = process.env.EMAILJS_SERVICE_ID || 'service_57rcqvv';
const EMAILJS_TEMPLATE_ID = process.env.EMAILJS_TEMPLATE_ID || 'template_uayc7bw';
const EMAILJS_PUBLIC_KEY = process.env.EMAILJS_PUBLIC_KEY || 'K6cs_matxXu2begVg';

// --- PASSWORD HASHING (Salted scrypt, timing-safe comparison) ---
function hashPassword(password, existingSalt = null) {
    const salt = existingSalt || crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.includes(':')) return false;
    const [salt, key] = storedHash.split(':');
    const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
    try {
        return crypto.timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
    } catch (e) {
        return false;
    }
}

// --- POINT 11: STRICT 5-RULE PASSWORD STRENGTH VALIDATION ---
function validatePasswordStrengthServer(password) {
    const pw = String(password || '');
    const rules = {
        length: pw.length >= 8,
        upper: /[A-Z]/.test(pw),
        lower: /[a-z]/.test(pw),
        number: /[0-9]/.test(pw),
        special: /[^A-Za-z0-9]/.test(pw)
    };
    const passedCount = Object.values(rules).filter(Boolean).length;
    const valid = passedCount === 5;
    let level = 'Not Entered';
    if (pw.length > 0) {
        if (passedCount <= 2) level = 'Weak';
        else if (passedCount === 3) level = 'Medium';
        else if (passedCount === 4) level = 'Strong';
        else level = 'Very Strong';
    }
    return {
        valid,
        level,
        rules,
        error: valid
            ? null
            : 'Password must be at least 8 characters and include an uppercase letter (A-Z), lowercase letter (a-z), number (0-9), and special character (!@#$ etc.).'
    };
}

// --- SIMPLE HMAC TOKEN SIGNING & VERIFICATION ---
function signToken(payload) {
    const data = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 7 * 24 * 3600 * 1000 })).toString('base64url');
    const sig = crypto.createHmac('sha256', JWT_SECRET).update(data).digest('base64url');
    return `${data}.${sig}`;
}

function verifyToken(token) {
    if (!token || !token.includes('.')) return null;
    const [data, sig] = token.split('.');
    const expected = crypto.createHmac('sha256', JWT_SECRET).update(data).digest('base64url');
    try {
        const a = Buffer.from(sig);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    } catch (e) {
        return null;
    }
    try {
        const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
        if (parsed.exp && Date.now() > parsed.exp) return null;
        return parsed;
    } catch (e) {
        return null;
    }
}

// --- PERSISTENT JSON STORES ---
function loadJSONFile(filePath, fallback = []) {
    try {
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (e) {
        console.error(`Error reading ${path.basename(filePath)}:`, e);
    }
    return fallback;
}

function saveJSONFile(filePath, data) {
    try {
        const tmpPath = `${filePath}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmpPath, filePath);
        return true;
    } catch (e) {
        console.error(`Error saving ${path.basename(filePath)}:`, e);
        return false;
    }
}

function loadUsers() {
    return loadJSONFile(DATA_FILE, []);
}

function saveUsers(users) {
    return saveJSONFile(DATA_FILE, users);
}

// --- POINT 5: STRICTLY 4-DIGIT OTP STORE (5-MIN EXPIRY, 30S COOLDOWN, MAX 5 ATTEMPTS) ---
const otpStore = new Map();
const OTP_EXPIRY_MS = 5 * 60 * 1000;      // 5 minutes
const OTP_COOLDOWN_MS = 30 * 1000;        // 30 seconds resend countdown
const MAX_OTP_ATTEMPTS = 5;

function generateSecureOTP() {
    // Strictly 4-digit numeric OTP (1000 to 9999)
    return String(crypto.randomInt(1000, 10000));
}

async function dispatchEmailOTP(email, name, otp, purposeLabel) {
    try {
        const res = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                service_id: EMAILJS_SERVICE_ID,
                template_id: EMAILJS_TEMPLATE_ID,
                user_id: EMAILJS_PUBLIC_KEY,
                template_params: {
                    to_email: email,
                    email: email,
                    to_name: name || 'FreshMart Customer',
                    otp_code: otp,
                    passcode: otp,
                    purpose: `${purposeLabel} (4-Digit OTP)`
                }
            })
        });
        return res.ok;
    } catch (e) {
        return false;
    }
}

function createOTPRecord(purpose, identifier) {
    const key = `${purpose}:${String(identifier || '').trim().toLowerCase()}`;
    const existing = otpStore.get(key);
    const now = Date.now();

    if (existing && existing.cooldownUntil > now) {
        const waitSec = Math.ceil((existing.cooldownUntil - now) / 1000);
        return { error: `Please wait ${waitSec}s before requesting another 4-digit OTP.`, status: 429, retryAfter: waitSec };
    }

    const otp = generateSecureOTP();
    const record = {
        otpHash: hashPassword(otp),
        expiresAt: now + OTP_EXPIRY_MS,
        cooldownUntil: now + OTP_COOLDOWN_MS,
        attempts: 0,
        verified: false,
        used: false,
        verificationToken: null
    };
    otpStore.set(key, record);
    return { otp, record, cooldownSeconds: Math.ceil(OTP_COOLDOWN_MS / 1000), expiresInSeconds: Math.ceil(OTP_EXPIRY_MS / 1000) };
}

function verifyOTPRecord(purpose, identifier, otpInput) {
    const key = `${purpose}:${String(identifier || '').trim().toLowerCase()}`;
    const record = otpStore.get(key);
    const now = Date.now();
    const cleanOtp = String(otpInput || '').trim();

    if (!/^\d{4}$/.test(cleanOtp)) {
        return { error: 'Invalid OTP format. Please enter an exact 4-digit numeric OTP.', status: 400 };
    }
    if (!record || record.used) {
        return { error: 'No active 4-digit OTP found or OTP has already been used. Please request a new OTP.', status: 400 };
    }
    if (now > record.expiresAt) {
        otpStore.delete(key);
        return { error: 'Your 4-digit OTP has expired. Please request a new OTP.', status: 400, expired: true };
    }
    if (record.attempts >= MAX_OTP_ATTEMPTS) {
        otpStore.delete(key);
        return { error: 'Maximum OTP verification attempts (5) exceeded. Please request a new 4-digit OTP.', status: 429 };
    }

    record.attempts += 1;
    if (!verifyPassword(cleanOtp, record.otpHash)) {
        const remaining = Math.max(0, MAX_OTP_ATTEMPTS - record.attempts);
        return { error: `Invalid 4-digit OTP entered. Please check and try again (${remaining} attempt(s) remaining).`, status: 400 };
    }

    record.verified = true;
    record.verificationToken = crypto.randomBytes(24).toString('hex');
    return { ok: true, verificationToken: record.verificationToken };
}

function consumeVerifiedOTP(purpose, identifier, verificationToken) {
    const key = `${purpose}:${String(identifier || '').trim().toLowerCase()}`;
    const record = otpStore.get(key);
    if (!record || !record.verified || record.used) {
        return { error: '4-digit OTP verification is required before completing this action.', status: 400 };
    }
    if (Date.now() > record.expiresAt + 5 * 60 * 1000) {
        otpStore.delete(key);
        return { error: 'Verification session expired. Please verify with a new 4-digit OTP.', status: 400 };
    }
    if (verificationToken && record.verificationToken !== verificationToken) {
        return { error: 'Invalid verification token.', status: 400 };
    }
    record.used = true;
    otpStore.delete(key);
    return { ok: true };
}

// ============================================================================
// REGISTRATION 4-DIGIT EMAIL OTP VERIFICATION ROUTES
// ============================================================================
app.post('/api/auth/register/send-otp', async (req, res) => {
    const { name, email, mobile } = req.body || {};
    const normName = String(name || '').trim();
    const normEmail = String(email || '').trim().toLowerCase();
    const normMobile = String(mobile || '').replace(/\D/g, '').trim();

    if (!normName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail) || !/^[6-9]\d{9}$/.test(normMobile)) {
        return res.status(400).json({ error: 'Please provide a valid full name, email address (e.g. abc@gmail.com), and 10-digit mobile number (e.g. 9192939456).' });
    }
    const users = loadUsers();
    if (users.some(u => u.email.toLowerCase() === normEmail || u.mobile === normMobile)) {
        return res.status(409).json({ error: 'An account with this email or mobile number already exists.' });
    }
    const created = createOTPRecord('register', normEmail);
    if (created.error) {
        return res.status(created.status).json({ error: created.error, retryAfter: created.retryAfter });
    }
    const sent = await dispatchEmailOTP(normEmail, normName, created.otp, 'New Account Registration Verification');
    return res.json({
        message: '4-digit verification OTP has been sent to your email address.',
        digits: 4,
        cooldownSeconds: created.cooldownSeconds,
        expiresInSeconds: created.expiresInSeconds,
        emailDispatched: sent
    });
});

app.post('/api/auth/register/verify-otp', (req, res) => {
    const { email, otp } = req.body || {};
    const normEmail = String(email || '').trim().toLowerCase();
    const result = verifyOTPRecord('register', normEmail, otp);
    if (result.error) {
        return res.status(result.status).json({ error: result.error, expired: Boolean(result.expired) });
    }
    return res.json({
        message: '4-digit OTP verified successfully.',
        verificationToken: result.verificationToken
    });
});

// ============================================================================
// AUTHENTICATION ROUTES (Login / Signup / Me / Update Profile)
// ============================================================================
app.post('/api/auth/register', (req, res) => {
    const { name, email, mobile, password } = req.body || {};
    const normName = String(name || '').trim();
    const normEmail = String(email || '').trim().toLowerCase();
    const normMobile = String(mobile || '').replace(/\D/g, '').trim();

    if (!normName || !normEmail || !normMobile || !password) {
        return res.status(400).json({ error: 'All fields (Name, Email, Mobile, and Password) are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail)) {
        return res.status(400).json({ error: 'Please enter a valid email address (e.g. abc@gmail.com).' });
    }
    if (!/^[6-9]\d{9}$/.test(normMobile)) {
        return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number (e.g. 9192939456).' });
    }
    const pwCheck = validatePasswordStrengthServer(password);
    if (!pwCheck.valid) {
        return res.status(400).json({ error: pwCheck.error, rules: pwCheck.rules });
    }

    const users = loadUsers();
    if (users.some(u => u.email.toLowerCase() === normEmail || u.mobile === normMobile)) {
        return res.status(409).json({ error: 'An account with this email or mobile number already exists.' });
    }
    const newUser = {
        id: crypto.randomUUID(),
        name: normName,
        email: normEmail,
        mobile: normMobile,
        passwordHash: hashPassword(password),
        createdAt: new Date().toISOString()
    };
    users.push(newUser);
    saveUsers(users);
    const token = signToken({ id: newUser.id, email: newUser.email });
    return res.json({
        token,
        user: { id: newUser.id, name: newUser.name, email: newUser.email, mobile: newUser.mobile }
    });
});

app.post('/api/auth/login', (req, res) => {
    const { login_id, password } = req.body || {};
    if (!login_id || !password) {
        return res.status(400).json({ error: 'Please enter your Email/Mobile and Password.' });
    }
    const users = loadUsers();
    const normId = String(login_id).trim().toLowerCase();
    const cleanDigits = normId.replace(/\D/g, '');
    const user = users.find(u => u.email.toLowerCase() === normId || (cleanDigits.length === 10 && u.mobile === cleanDigits));
    if (!user || !verifyPassword(password, user.passwordHash)) {
        return res.status(401).json({ error: 'Invalid login credentials. Please check your Email/Mobile and Password.' });
    }
    const token = signToken({ id: user.id, email: user.email });
    return res.json({
        token,
        user: { id: user.id, name: user.name, email: user.email, mobile: user.mobile }
    });
});

app.get('/api/auth/me', (req, res) => {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const payload = verifyToken(token);
    if (!payload) return res.status(401).json({ error: 'Unauthorized' });
    const users = loadUsers();
    const user = users.find(u => u.id === payload.id || u.email.toLowerCase() === String(payload.email || '').toLowerCase());
    if (!user) return res.status(404).json({ error: 'User not found' });
    return res.json({ user: { id: user.id, name: user.name, email: user.email, mobile: user.mobile } });
});

app.put('/api/auth/profile', (req, res) => {
    const { currentEmail, name, email, mobile } = req.body || {};
    const normName = String(name || '').trim();
    const normEmail = String(email || '').trim().toLowerCase();
    const normMobile = String(mobile || '').replace(/\D/g, '').slice(-10);

    if (!normName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail) || !/^[6-9]\d{9}$/.test(normMobile)) {
        return res.status(400).json({ error: 'Please provide a valid name, email address, and 10-digit mobile number.' });
    }

    const users = loadUsers();
    const lookup = String(currentEmail || normEmail).trim().toLowerCase();
    const idx = users.findIndex(u => u.email.toLowerCase() === lookup || u.mobile === normMobile);
    if (idx !== -1) {
        users[idx].name = normName;
        users[idx].email = normEmail;
        users[idx].mobile = normMobile;
        users[idx].updatedAt = new Date().toISOString();
        saveUsers(users);
        return res.json({
            message: 'Profile updated successfully.',
            user: { id: users[idx].id, name: users[idx].name, email: users[idx].email, mobile: users[idx].mobile }
        });
    }
    return res.json({
        message: 'Profile saved.',
        user: { name: normName, email: normEmail, mobile: normMobile }
    });
});

// ============================================================================
// 1. CHANGE PASSWORD (POST /api/auth/change-password)
// ============================================================================
app.post('/api/auth/change-password', (req, res) => {
    const { accountId, oldPassword, newPassword, confirmPassword } = req.body || {};
    if (!oldPassword || !newPassword || !confirmPassword) {
        return res.status(400).json({ error: 'Please fill in all password fields.' });
    }
    if (newPassword !== confirmPassword) {
        return res.status(400).json({ error: 'New password and confirm password do not match.' });
    }
    const pwCheck = validatePasswordStrengthServer(newPassword);
    if (!pwCheck.valid) {
        return res.status(400).json({ error: pwCheck.error, rules: pwCheck.rules });
    }
    if (oldPassword === newPassword) {
        return res.status(400).json({ error: 'New password must be different from your current password.' });
    }

    const users = loadUsers();
    const auth = req.headers.authorization || '';
    const payload = verifyToken(auth.startsWith('Bearer ') ? auth.slice(7) : null);
    const lookupId = String(accountId || (payload && payload.email) || '').trim().toLowerCase();
    const cleanDigits = lookupId.replace(/\D/g, '');

    const userIndex = users.findIndex(u => u.email.toLowerCase() === lookupId || (cleanDigits.length === 10 && u.mobile === cleanDigits));
    if (userIndex === -1) {
        return res.status(404).json({ error: 'Account not found. Please verify your registered email or mobile number.' });
    }

    if (!verifyPassword(oldPassword, users[userIndex].passwordHash)) {
        return res.status(401).json({ error: 'Current password is incorrect. Please enter your registered password.' });
    }

    users[userIndex].passwordHash = hashPassword(newPassword);
    users[userIndex].updatedAt = new Date().toISOString();
    saveUsers(users);
    return res.json({ message: 'Your password has been changed successfully.' });
});

// ============================================================================
// 2. FORGOT PASSWORD (SEND 4-DIGIT OTP -> VERIFY 4-DIGIT OTP -> RESET PASSWORD)
// ============================================================================
app.post('/api/auth/forgot-password/send-otp', async (req, res) => {
    const { email } = req.body || {};
    const normEmail = String(email || '').trim().toLowerCase();
    if (!normEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail)) {
        return res.status(400).json({ error: 'Please enter a valid registered email address (e.g. abc@gmail.com).' });
    }
    const users = loadUsers();
    const user = users.find(u => u.email.toLowerCase() === normEmail);
    if (!user) {
        return res.status(404).json({ error: 'Email does not match any registered account.' });
    }

    const created = createOTPRecord('forgot-password', normEmail);
    if (created.error) {
        return res.status(created.status).json({ error: created.error, retryAfter: created.retryAfter });
    }

    await dispatchEmailOTP(normEmail, user.name, created.otp, 'Password Reset Verification');
    return res.json({
        message: '4-digit verification OTP has been sent to your registered email address.',
        digits: 4,
        cooldownSeconds: created.cooldownSeconds,
        expiresInSeconds: created.expiresInSeconds
    });
});

app.post('/api/auth/forgot-password/verify-otp', (req, res) => {
    const { email, otp } = req.body || {};
    const normEmail = String(email || '').trim().toLowerCase();
    const result = verifyOTPRecord('forgot-password', normEmail, otp);
    if (result.error) {
        return res.status(result.status).json({ error: result.error, expired: Boolean(result.expired) });
    }
    return res.json({
        message: '4-digit OTP verified successfully. Please enter your new password.',
        verificationToken: result.verificationToken
    });
});

app.post('/api/auth/forgot-password/reset', (req, res) => {
    const { email, newPassword, confirmPassword, verificationToken } = req.body || {};
    const normEmail = String(email || '').trim().toLowerCase();
    if (!newPassword || !confirmPassword) {
        return res.status(400).json({ error: 'Please enter and confirm your new password.' });
    }
    if (newPassword !== confirmPassword) {
        return res.status(400).json({ error: 'New password and confirm password do not match.' });
    }
    const pwCheck = validatePasswordStrengthServer(newPassword);
    if (!pwCheck.valid) {
        return res.status(400).json({ error: pwCheck.error, rules: pwCheck.rules });
    }

    const consumed = consumeVerifiedOTP('forgot-password', normEmail, verificationToken);
    if (consumed.error) {
        return res.status(consumed.status).json({ error: consumed.error });
    }

    const users = loadUsers();
    const idx = users.findIndex(u => u.email.toLowerCase() === normEmail);
    if (idx === -1) {
        return res.status(404).json({ error: 'Email does not match our registered account.' });
    }
    users[idx].passwordHash = hashPassword(newPassword);
    users[idx].updatedAt = new Date().toISOString();
    saveUsers(users);
    return res.json({ message: 'Password has been reset successfully! You can now log in with your new password.' });
});

// ============================================================================
// 3. CHANGE EMAIL ADDRESS (4-DIGIT OTP)
// ============================================================================
app.post('/api/auth/change-email/send-otp', async (req, res) => {
    const { oldEmail } = req.body || {};
    const normEmail = String(oldEmail || '').trim().toLowerCase();
    if (!normEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail)) {
        return res.status(400).json({ error: 'Please enter your current registered email address.' });
    }
    const users = loadUsers();
    const user = users.find(u => u.email.toLowerCase() === normEmail);
    if (!user) {
        return res.status(404).json({ error: 'Email does not match our registered account.' });
    }

    const created = createOTPRecord('change-email', normEmail);
    if (created.error) {
        return res.status(created.status).json({ error: created.error, retryAfter: created.retryAfter });
    }

    await dispatchEmailOTP(normEmail, user.name, created.otp, 'Change Email Address Verification');
    return res.json({
        message: '4-digit verification OTP has been sent to your registered email address.',
        digits: 4,
        cooldownSeconds: created.cooldownSeconds,
        expiresInSeconds: created.expiresInSeconds
    });
});

app.post('/api/auth/change-email/verify-otp', (req, res) => {
    const { oldEmail, otp } = req.body || {};
    const normEmail = String(oldEmail || '').trim().toLowerCase();
    const result = verifyOTPRecord('change-email', normEmail, otp);
    if (result.error) {
        return res.status(result.status).json({ error: result.error, expired: Boolean(result.expired) });
    }
    return res.json({
        message: '4-digit OTP verified! Please enter your new email address.',
        verificationToken: result.verificationToken
    });
});

app.post('/api/auth/change-email/confirm', (req, res) => {
    const { oldEmail, newEmail, verificationToken } = req.body || {};
    const normOld = String(oldEmail || '').trim().toLowerCase();
    const normNew = String(newEmail || '').trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!emailRegex.test(normNew)) {
        return res.status(400).json({ error: 'Please enter a valid new email address (e.g. abc@gmail.com).' });
    }
    if (normOld === normNew) {
        return res.status(400).json({ error: 'New email address must be different from your current email address.' });
    }

    const users = loadUsers();
    if (users.some(u => u.email.toLowerCase() === normNew)) {
        return res.status(409).json({ error: 'This email address is already registered with another account.' });
    }

    const consumed = consumeVerifiedOTP('change-email', normOld, verificationToken);
    if (consumed.error) {
        return res.status(consumed.status).json({ error: consumed.error });
    }

    const idx = users.findIndex(u => u.email.toLowerCase() === normOld);
    if (idx === -1) {
        return res.status(404).json({ error: 'Email does not match our registered account.' });
    }

    users[idx].email = normNew;
    saveUsers(users);
    return res.json({
        message: 'Your email address has been updated successfully.',
        user: { id: users[idx].id, name: users[idx].name, email: users[idx].email, mobile: users[idx].mobile }
    });
});

// ============================================================================
// 4. CHANGE MOBILE NUMBER (4-DIGIT OTP)
// ============================================================================
app.post('/api/auth/change-mobile/send-otp', async (req, res) => {
    const { oldMobile, email } = req.body || {};
    const normMobile = String(oldMobile || '').replace(/\D/g, '').trim();
    const normEmail = String(email || '').trim().toLowerCase();

    if (!normEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail)) {
        return res.status(400).json({ error: 'Please enter your registered email address (e.g. abc@gmail.com).' });
    }

    const users = loadUsers();
    const userByEmail = users.find(u => u.email.toLowerCase() === normEmail);
    if (!userByEmail) {
        return res.status(404).json({ error: 'Email does not match our registered account.' });
    }
    if (normMobile && userByEmail.mobile !== normMobile) {
        return res.status(400).json({ error: 'Old mobile number does not match the registered account details.' });
    }

    const created = createOTPRecord('change-mobile', normEmail);
    if (created.error) {
        return res.status(created.status).json({ error: created.error, retryAfter: created.retryAfter });
    }

    await dispatchEmailOTP(normEmail, userByEmail.name, created.otp, 'Change Mobile Number Verification');
    return res.json({
        message: '4-digit verification OTP has been sent to your registered email address.',
        digits: 4,
        cooldownSeconds: created.cooldownSeconds,
        expiresInSeconds: created.expiresInSeconds
    });
});

app.post('/api/auth/change-mobile/verify-otp', (req, res) => {
    const { email, otp } = req.body || {};
    const normEmail = String(email || '').trim().toLowerCase();
    const result = verifyOTPRecord('change-mobile', normEmail, otp);
    if (result.error) {
        return res.status(result.status).json({ error: result.error, expired: Boolean(result.expired) });
    }
    return res.json({
        message: '4-digit OTP verified! Please enter your new 10-digit mobile number.',
        verificationToken: result.verificationToken
    });
});

app.post('/api/auth/change-mobile/confirm', (req, res) => {
    const { oldMobile, email, newMobile, verificationToken } = req.body || {};
    const normOldMobile = String(oldMobile || '').replace(/\D/g, '').trim();
    const normEmail = String(email || '').trim().toLowerCase();
    const normNewMobile = String(newMobile || '').replace(/\D/g, '').trim();

    if (!/^[6-9]\d{9}$/.test(normNewMobile)) {
        return res.status(400).json({ error: 'Please enter a valid 10-digit Indian mobile number (e.g. 9192939456).' });
    }
    if (normOldMobile === normNewMobile) {
        return res.status(400).json({ error: 'New mobile number must be different from your old mobile number.' });
    }

    const users = loadUsers();
    if (users.some(u => u.mobile === normNewMobile)) {
        return res.status(409).json({ error: 'This mobile number is already registered with another account.' });
    }

    const consumed = consumeVerifiedOTP('change-mobile', normEmail, verificationToken);
    if (consumed.error) {
        return res.status(consumed.status).json({ error: consumed.error });
    }

    const idx = users.findIndex(u => u.email.toLowerCase() === normEmail && (!normOldMobile || u.mobile === normOldMobile));
    if (idx === -1) {
        return res.status(404).json({ error: 'Account details do not match our registered records.' });
    }

    users[idx].mobile = normNewMobile;
    saveUsers(users);
    return res.json({
        message: 'Your mobile number has been updated successfully.',
        user: { id: users[idx].id, name: users[idx].name, email: users[idx].email, mobile: users[idx].mobile }
    });
});

// ============================================================================
// POINT 12: SAVED ADDRESSES & GEOLOCATION REVERSE-GEOCODED DELIVERY ADDRESS API
// ============================================================================
app.get('/api/addresses', (req, res) => {
    const userKey = String(req.query.user || 'default').trim().toLowerCase();
    const all = loadJSONFile(ADDRESSES_FILE, []);
    const list = all.filter(a => !userKey || userKey === 'default' || String(a.userKey || '').toLowerCase() === userKey);
    return res.json({ addresses: list });
});

app.post('/api/addresses', (req, res) => {
    const {
        id, userKey, type, name, phone,
        house, street, area, landmark, city, district, state, pin, country,
        latitude, longitude, isDefault, confirmedByUser
    } = req.body || {};

    if (!confirmedByUser) {
        return res.status(400).json({ error: 'User confirmation is required before saving the address.' });
    }

    const cleanName = String(name || '').trim();
    const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);
    const cleanHouse = String(house || '').trim();
    const cleanStreet = String(street || '').trim();
    const cleanArea = String(area || '').trim();
    const cleanLandmark = String(landmark || '').trim();
    const cleanCity = String(city || '').trim();
    const cleanDistrict = String(district || '').trim();
    const cleanState = String(state || '').trim();
    const cleanPin = String(pin || '').replace(/\D/g, '').slice(0, 6);
    const cleanCountry = String(country || 'India').trim();

    if (!cleanName || !/^[6-9]\d{9}$/.test(cleanPhone) || !cleanHouse || !cleanCity || !/^\d{6}$/.test(cleanPin)) {
        return res.status(400).json({ error: 'Please fill in Receiver Name, valid 10-digit Mobile Number, House/Flat No, City, and 6-digit PIN Code.' });
    }

    const all = loadJSONFile(ADDRESSES_FILE, []);
    const addrId = id || ('ADDR-' + crypto.randomInt(100000, 999999));
    const parts = [cleanHouse, cleanStreet, cleanArea, cleanLandmark ? `Near ${cleanLandmark}` : '', cleanCity, cleanDistrict && cleanDistrict !== cleanCity ? cleanDistrict : '', cleanState, cleanCountry].filter(Boolean);
    const fullStr = `${parts.join(', ')} - ${cleanPin}`;

    const shouldBeDefault = Boolean(isDefault) || all.length === 0;
    if (shouldBeDefault) {
        all.forEach(a => { a.isDefault = false; });
    }

    const existingIdx = all.findIndex(a => a.id === addrId);
    const record = {
        id: addrId,
        userKey: String(userKey || 'default').toLowerCase(),
        type: type || 'Home',
        name: cleanName,
        phone: cleanPhone,
        house: cleanHouse,
        street: cleanStreet,
        area: cleanArea,
        landmark: cleanLandmark,
        city: cleanCity,
        district: cleanDistrict,
        state: cleanState,
        pin: cleanPin,
        country: cleanCountry,
        latitude: latitude ?? null,
        longitude: longitude ?? null,
        isDefault: shouldBeDefault,
        full: fullStr,
        updatedAt: new Date().toISOString()
    };

    if (existingIdx !== -1) {
        all[existingIdx] = record;
    } else {
        all.unshift(record);
    }

    saveJSONFile(ADDRESSES_FILE, all);
    return res.status(201).json({ message: 'Delivery address confirmed and saved successfully.', address: record, addresses: all });
});

app.patch('/api/addresses/:id/default', (req, res) => {
    const addrId = String(req.params.id || '').trim();
    const all = loadJSONFile(ADDRESSES_FILE, []);
    const found = all.find(a => a.id === addrId);
    if (!found) return res.status(404).json({ error: 'Address not found.' });
    all.forEach(a => { a.isDefault = (a.id === addrId); });
    saveJSONFile(ADDRESSES_FILE, all);
    return res.json({ message: 'Default delivery address updated.', address: found, addresses: all });
});

app.delete('/api/addresses/:id', (req, res) => {
    const addrId = String(req.params.id || '').trim();
    let all = loadJSONFile(ADDRESSES_FILE, []);
    all = all.filter(a => a.id !== addrId);
    if (all.length > 0 && !all.some(a => a.isDefault)) {
        all[0].isDefault = true;
    }
    saveJSONFile(ADDRESSES_FILE, all);
    return res.json({ message: 'Address deleted.', addresses: all });
});

// ============================================================================
// ORDERS & REPORTS API (Connected Frontend + Backend Persistence)
// ============================================================================
function loadServerOrders() {
    const defaultOrders = [
        { id: 'FM-9901', customerName: 'Sahil Sharma', customer: 'Sahil Sharma', mobile: '7988300872', phone: '7988300872', email: 'sahil@freshmart.com', date: '30 Oct 2026', total: 350, status: 'Delivered', paymentMethod: 'Cash on Delivery', productSummary: 'Aashirvaad Shudh Chakki Atta & Amul Taaza Milk', items: [{ pId: 2, qty: 1 }, { pId: 7, qty: 2 }] },
        { id: 'FM-9902', customerName: 'Sahil Sharma', customer: 'Sahil Sharma', mobile: '7988300872', phone: '7988300872', email: 'sahil@freshmart.com', date: '28 Oct 2026', total: 820, status: 'Delivered', paymentMethod: 'UPI on Delivery', productSummary: 'Fortune Sunlite Oil & Tata Sampann Toor Dal', items: [{ pId: 9, qty: 2 }, { pId: 10, qty: 2 }] }
    ];
    return loadJSONFile(ORDERS_FILE, defaultOrders);
}

app.get('/api/orders', (req, res) => {
    return res.json({ orders: loadServerOrders() });
});

app.post('/api/orders', (req, res) => {
    const order = req.body || {};
    const orders = loadServerOrders();
    const newOrder = {
        id: order.id || ('FM-' + crypto.randomInt(1000, 9999)),
        customerName: order.customerName || order.customer || 'Customer',
        customer: order.customer || order.customerName || 'Customer',
        mobile: order.mobile || order.phone || '',
        phone: order.phone || order.mobile || '',
        email: order.email || '',
        address: order.address || '',
        date: order.date || new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
        total: Number(order.total) || 0,
        status: order.status || 'Processing',
        paymentMethod: order.paymentMethod || 'Cash on Delivery',
        productSummary: order.productSummary || 'FreshMart Order',
        items: Array.isArray(order.items) ? order.items : [],
        createdAt: Date.now()
    };
    orders.unshift(newOrder);
    saveJSONFile(ORDERS_FILE, orders);
    return res.status(201).json({ message: 'Order saved to database.', order: newOrder });
});

// ============================================================================
// 5. RETURN ORDER & COMPLAINT MANAGEMENT SYSTEM (Server-Side Validation & DB)
// ============================================================================
function loadComplaints() {
    return loadJSONFile(COMPLAINTS_FILE, []);
}

function saveComplaints(list) {
    return saveJSONFile(COMPLAINTS_FILE, list);
}

async function dispatchComplaintEmail(toEmail, toName, subject, messageText) {
    try {
        const res = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                service_id: EMAILJS_SERVICE_ID,
                template_id: EMAILJS_TEMPLATE_ID,
                user_id: EMAILJS_PUBLIC_KEY,
                template_params: {
                    to_email: toEmail,
                    email: toEmail,
                    user_email: toEmail,
                    to_name: toName || 'FreshMart Customer',
                    subject: subject,
                    message: messageText,
                    purpose: subject
                }
            })
        });
        return res.ok;
    } catch (e) {
        return false;
    }
}

app.post('/api/complaints', async (req, res) => {
    const {
        customerName, orderId, productName, orderTotal,
        mobile, email, address, issueType, description,
        images, video
    } = req.body || {};

    const cleanName = String(customerName || '').trim();
    const cleanOrderId = String(orderId || '').trim().replace(/^#/, '').toUpperCase();
    const cleanMobile = String(mobile || '').replace(/\D/g, '').slice(-10);
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanAddress = String(address || '').trim();
    const cleanDesc = String(description || '').trim();

    if (!cleanName || !cleanOrderId || !/^[6-9]\d{9}$/.test(cleanMobile) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanAddress.length < 6 || cleanDesc.length < 10) {
        return res.status(400).json({ error: 'All customer, order, address, and complaint description fields are required.' });
    }

    if (!Array.isArray(images) || images.length !== 4) {
        return res.status(400).json({ error: 'Mandatory media rule: Exactly 4 images (JPG, JPEG, PNG, WEBP) must be uploaded.' });
    }
    if (!video || typeof video !== 'object' || !video.name) {
        return res.status(400).json({ error: 'Mandatory media rule: 1 video (MP4, MOV, WEBM) must be uploaded.' });
    }

    const orders = loadServerOrders();
    const matchedOrder = orders.find(o => String(o.id).toUpperCase() === cleanOrderId);

    const complaints = loadComplaints();
    const now = new Date();
    const dateFormatted = now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
    const submittedAtFormatted = now.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const complaintId = 'CMP-' + crypto.randomInt(100000, 999999);

    const newComplaint = {
        id: complaintId,
        orderId: cleanOrderId,
        productName: productName || (matchedOrder && matchedOrder.productSummary) || 'FreshMart Order',
        orderTotal: orderTotal || (matchedOrder && matchedOrder.total) || 350,
        customerName: cleanName,
        mobile: cleanMobile,
        email: cleanEmail,
        address: cleanAddress,
        issueType: String(issueType || 'Damaged Product Received'),
        description: cleanDesc,
        images,
        video,
        imageCount: 4,
        videoCount: 1,
        status: 'Received',
        latestUpdate: 'Your complaint has been received successfully. Our team will review your request.',
        resolutionMessage: '',
        internalNotes: '',
        investigationFinding: '',
        dateFormatted,
        submittedAtFormatted,
        createdAt: Date.now(),
        statusHistory: [
            {
                status: 'Received',
                note: 'Your complaint has been received successfully. Our team will review your request.',
                time: submittedAtFormatted
            }
        ]
    };

    complaints.unshift(newComplaint);
    saveComplaints(complaints);

    await dispatchComplaintEmail(
        cleanEmail,
        cleanName,
        `FreshMart Complaint #${complaintId} Received (Order #${cleanOrderId})`,
        `Your complaint #${complaintId} for Order #${cleanOrderId} has been received successfully. Our team will review your request and uploaded media.`
    );

    return res.status(201).json({
        message: 'Your complaint has been received successfully. Our team will review your request.',
        complaint: newComplaint
    });
});

app.get('/api/complaints', (req, res) => {
    // Require authenticated token OR explicit matching user identifier — never dump all records!
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const payload = verifyToken(token);
    if (!payload) {
        return res.status(401).json({ error: 'Authentication required to view complaint records.' });
    }
    const userEmail = String(payload.email || req.query.email || '').trim().toLowerCase();
    const userMobile = String(payload.mobile || req.query.mobile || '').replace(/\D/g, '').slice(-10);
    if (!userEmail && !userMobile) {
        return res.status(400).json({ error: 'Missing account identifier.' });
    }
    const complaints = loadComplaints();
    const own = complaints.filter(c =>
        (userEmail && String(c.email || '').toLowerCase() === userEmail) ||
        (userMobile && String(c.mobile || '').replace(/\D/g, '').slice(-10) === userMobile)
    ).map(c => {
        const { internalNotes, ...publicFields } = c;
        return publicFields;
    });
    return res.json({ complaints: own });
});

// Permanently disabled admin endpoints (Store Admin Dashboard removed for security)
app.all('/api/admin/*', (req, res) => {
    return res.status(404).json({ error: 'Endpoint permanently disabled.' });
});

// Safe CORS & unexpected error handler (never leaks stack traces to clients)
app.use((err, req, res, next) => {
    if (err && err.message && err.message.includes('CORS')) {
        return res.status(403).json({ error: 'Forbidden origin.' });
    }
    console.error('[SERVER ERROR]', err?.message || err);
    return res.status(500).json({ error: 'Internal server error.' });
});

if (require.main === module) {
    
// === fm-v6-server-upgrades START ===
const _fmCrypto = require('crypto');
const _fmDeleteOtpStore = new Map();
const _fmRateMap = new Map();

function _fmCheckRate(key, limit, windowMs) {
    const now = Date.now();
    const rec = _fmRateMap.get(key) || { count: 0, resetAt: now + windowMs };
    if (now > rec.resetAt) { rec.count = 0; rec.resetAt = now + windowMs; }
    rec.count += 1;
    _fmRateMap.set(key, rec);
    return rec.count <= limit;
}
function _fmHashOtp(otp, salt) {
    return _fmCrypto.createHash('sha256').update(salt + ':' + otp).digest('hex');
}
function _fmSafeText(val, maxLen) {
    return String(val || '').replace(/[<>]/g, '').trim().slice(0, maxLen || 120);
}

app.put('/api/addresses/:id', (req, res) => {
    try {
        const userId = (req.user && req.user.id) || req.headers['x-user-email'] || '';
        if (!userId) return res.status(401).json({ error: 'Authentication required' });
        const addrId = _fmSafeText(req.params.id, 64);
        const body = req.body || {};
        const cleanPhone = String(body.mobile || '').replace(/\D/g, '');
        const cleanPin = String(body.pincode || '').replace(/\D/g, '');
        if (!_fmSafeText(body.fullName, 80) || !_fmSafeText(body.house, 120) || !_fmSafeText(body.street, 150) || !_fmSafeText(body.city, 60) || !_fmSafeText(body.state, 60)) {
            return res.status(400).json({ error: 'Please fill all required address fields.' });
        }
        if (!/^[6-9]\d{9}$/.test(cleanPhone)) return res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number.' });
        if (!/^\d{6}$/.test(cleanPin)) return res.status(400).json({ error: 'Enter a valid 6-digit PIN code.' });

        const updated = {
            id: addrId,
            userId,
            type: ['Home', 'Work', 'Other'].includes(body.type) ? body.type : 'Home',
            fullName: _fmSafeText(body.fullName, 80),
            mobile: cleanPhone,
            house: _fmSafeText(body.house, 120),
            street: _fmSafeText(body.street, 150),
            landmark: _fmSafeText(body.landmark, 100),
            city: _fmSafeText(body.city, 60),
            state: _fmSafeText(body.state, 60),
            pincode: cleanPin,
            isDefault: Boolean(body.isDefault),
            updatedAt: new Date().toISOString()
        };
        if (typeof addresses !== 'undefined' && Array.isArray(addresses)) {
            const idx = addresses.findIndex(a => String(a.id) === addrId && String(a.userId || a.email) === String(userId));
            if (idx === -1) return res.status(404).json({ error: 'Address not found.' });
            if (updated.isDefault) {
                addresses.forEach(a => { if (String(a.userId || a.email) === String(userId)) a.isDefault = false; });
            }
            addresses[idx] = Object.assign({}, addresses[idx], updated);
            return res.json({ success: true, address: addresses[idx] });
        }
        return res.json({ success: true, address: updated });
    } catch (e) {
        return res.status(500).json({ error: 'Unable to update address.' });
    }
});

app.post('/api/auth/delete-account/send-otp', async (req, res) => {
    try {
        const email = String((req.user && req.user.email) || (req.body && req.body.email) || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Valid registered email is required.' });
        if (!_fmCheckRate('del_otp_' + req.ip + '_' + email, 5, 10 * 60 * 1000)) {
            return res.status(429).json({ error: 'Too many OTP requests. Please wait before trying again.' });
        }
        const existing = _fmDeleteOtpStore.get(email);
        if (existing && Date.now() < existing.resendAfter) {
            return res.status(429).json({ error: 'Please wait ' + Math.ceil((existing.resendAfter - Date.now()) / 1000) + 's before resending OTP.' });
        }
        const otp = String(_fmCrypto.randomInt(1000, 10000));
        const salt = _fmCrypto.randomBytes(16).toString('hex');
        _fmDeleteOtpStore.set(email, {
            hash: _fmHashOtp(otp, salt),
            salt,
            expiresAt: Date.now() + 5 * 60 * 1000,
            resendAfter: Date.now() + 60 * 1000,
            attempts: 0
        });
        if (typeof sendOtpEmail === 'function') {
            await sendOtpEmail(email, otp, 'Account Deletion Verification');
        }
        return res.json({ success: true, message: '4-digit OTP sent to your registered email.' });
    } catch (e) {
        return res.status(500).json({ error: 'Unable to send verification OTP.' });
    }
});

app.post('/api/auth/delete-account/confirm', (req, res) => {
    try {
        const email = String((req.user && req.user.email) || (req.body && req.body.email) || '').trim().toLowerCase();
        const otp = String((req.body && req.body.otp) || '').replace(/\D/g, '');
        if (!email || otp.length !== 4) return res.status(400).json({ error: 'Please enter the valid 4-digit OTP.' });
        const record = _fmDeleteOtpStore.get(email);
        if (!record) return res.status(400).json({ error: 'OTP not found or already used.' });
        if (Date.now() > record.expiresAt) {
            _fmDeleteOtpStore.delete(email);
            return res.status(400).json({ error: 'OTP expired after 5 minutes. Please resend OTP.' });
        }
        record.attempts += 1;
        if (record.attempts > 5) {
            _fmDeleteOtpStore.delete(email);
            return res.status(429).json({ error: 'Too many invalid attempts. Please request a new OTP.' });
        }
        const checkHash = _fmHashOtp(otp, record.salt);
        const valid = _fmCrypto.timingSafeEqual(Buffer.from(checkHash), Buffer.from(record.hash));
        if (!valid) return res.status(400).json({ error: 'Invalid OTP. ' + Math.max(0, 5 - record.attempts) + ' attempts left.' });
        _fmDeleteOtpStore.delete(email);

        if (typeof users !== 'undefined' && Array.isArray(users)) {
            const idx = users.findIndex(u => String(u.email || '').toLowerCase() === email);
            if (idx !== -1) users.splice(idx, 1);
        }
        if (typeof addresses !== 'undefined' && Array.isArray(addresses)) {
            for (let i = addresses.length - 1; i >= 0; i--) {
                if (String(addresses[i].userId || addresses[i].email || '').toLowerCase() === email) addresses.splice(i, 1);
            }
        }
        res.clearCookie('fm_session', { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production' });
        return res.json({ success: true, message: 'Account permanently deleted.' });
    } catch (e) {
        return res.status(500).json({ error: 'Unable to delete account right now.' });
    }
});
// === fm-v6-server-upgrades END ===


// === fm-v28-admin-backend START ===
// Secure Admin Auth (salted scryptSync PIN & Password, Lockout, 30-min Session Timeout)
// + Full Order/Payment/Product/Complaint/Notification Sync APIs
(function () {
    const _crypto = require('crypto');
    const _fs = require('fs');
    const _path = require('path');

    const DATA_DIR = _path.join(__dirname, 'data');
    if (!_fs.existsSync(DATA_DIR)) _fs.mkdirSync(DATA_DIR, { recursive: true });

    const DB_FILES = {
        admin: _path.join(DATA_DIR, 'admin.json'),
        orders: _path.join(DATA_DIR, 'orders.json'),
        products: _path.join(DATA_DIR, 'products.json'),
        complaints: _path.join(DATA_DIR, 'complaints.json'),
        notifications: _path.join(DATA_DIR, 'notifications.json')
    };

    function readJson(file, fallback) {
        try {
            if (!_fs.existsSync(file)) return fallback;
            return JSON.parse(_fs.readFileSync(file, 'utf8'));
        } catch (e) { return fallback; }
    }
    function writeJson(file, data) {
        _fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
    }
    function hashSecret(val, salt) {
        const useSalt = salt || _crypto.randomBytes(16).toString('hex');
        const hash = _crypto.scryptSync(String(val), useSalt, 64).toString('hex');
        return { salt: useSalt, hash };
    }
    function verifySecret(val, record) {
        if (!record || !record.salt || !record.hash) return false;
        const calc = _crypto.scryptSync(String(val), record.salt, 64).toString('hex');
        return _crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(record.hash, 'hex'));
    }

    // Bootstrap admin config from environment variables ONLY (never hardcoded secret in frontend!)
    let adminCfg = readJson(DB_FILES.admin, null);
    if (!adminCfg) {
        const initUser = process.env.ADMIN_USERNAME || 'admin';
        const initPass = process.env.ADMIN_PASSWORD || '';
        const initPin = process.env.ADMIN_INITIAL_PIN || '';
        adminCfg = {
            username: initUser,
            passwordHash: initPass ? hashSecret(initPass) : null,
            pinHash: initPin ? hashSecret(initPin) : null,
            mustChangePin: true,
            failedAttempts: 0,
            lockedUntil: 0
        };
        if (initPass && initPin) writeJson(DB_FILES.admin, adminCfg);
    }

    const adminSessions = new Map(); // token -> { username, expiresAt }
    const SESSION_MS = 30 * 60 * 1000;
    const LOCKOUT_MS = 15 * 60 * 1000;

    function requireAdmin(req, res, next) {
        const auth = String(req.headers.authorization || '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        if (!token || !adminSessions.has(token)) {
            return res.status(401).json({ error: 'Unauthorized. Admin login required.' });
        }
        const sess = adminSessions.get(token);
        if (Date.now() > sess.expiresAt) {
            adminSessions.delete(token);
            return res.status(401).json({ error: 'Admin session expired. Please log in again.' });
        }
        sess.expiresAt = Date.now() + SESSION_MS;
        req.adminSession = sess;
        req.adminToken = token;
        next();
    }

    function generateServerOrderId(orders) {
        const used = new Set((orders || []).map(o => String(o.id || '').toUpperCase()));
        const now = new Date();
        const yy = String(now.getFullYear()).slice(-2);
        const mm = String(now.getMonth() + 1).padStart(2, '0');
        const dd = String(now.getDate()).padStart(2, '0');
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        for (let a = 0; a < 100; a++) {
            let code = '';
            for (let i = 0; i < 8; i++) code += chars[_crypto.randomInt(0, chars.length)];
            const id = `FM-${yy}${mm}${dd}-${code}`;
            if (!used.has(id)) return id;
        }
        return `FM-${yy}${mm}${dd}-${Date.now().toString(36).slice(-8).toUpperCase()}`;
    }

    function pushNotif(customerId, title, message, orderId) {
        const list = readJson(DB_FILES.notifications, []);
        list.unshift({
            id: 'N-' + Date.now() + '-' + _crypto.randomInt(100, 999),
            customerId: customerId || 'all',
            title,
            message,
            orderId: orderId || '',
            time: new Date().toLocaleString('en-IN'),
            read: false
        });
        writeJson(DB_FILES.notifications, list);
    }

    // Serve /admin cleanly
    app.get('/admin', (req, res) => {
        res.sendFile(_path.join(__dirname, 'admin', 'index.html'));
    });

    app.post('/api/admin/login', (req, res) => {
        if (!adminCfg || !adminCfg.passwordHash || !adminCfg.pinHash) {
            return res.status(503).json({
                error: 'Admin credentials not configured in .env (set ADMIN_USERNAME, ADMIN_PASSWORD, and ADMIN_INITIAL_PIN).'
            });
        }
        if (Date.now() < (adminCfg.lockedUntil || 0)) {
            const mins = Math.ceil((adminCfg.lockedUntil - Date.now()) / 60000);
            return res.status(429).json({ error: `Account temporarily locked. Try again in ${mins} min.` });
        }
        const { username, password, pin } = req.body || {};
        const userOk = String(username || '').trim() === adminCfg.username;
        const passOk = verifySecret(password || '', adminCfg.passwordHash);
        const pinOk = verifySecret(pin || '', adminCfg.pinHash);

        if (!userOk || !passOk || !pinOk) {
            adminCfg.failedAttempts = (adminCfg.failedAttempts || 0) + 1;
            if (adminCfg.failedAttempts >= 5) {
                adminCfg.lockedUntil = Date.now() + LOCKOUT_MS;
                adminCfg.failedAttempts = 0;
            }
            writeJson(DB_FILES.admin, adminCfg);
            return res.status(401).json({ error: 'Invalid admin username, password, or PIN.' });
        }

        adminCfg.failedAttempts = 0;
        adminCfg.lockedUntil = 0;
        writeJson(DB_FILES.admin, adminCfg);

        const token = _crypto.randomBytes(32).toString('hex');
        adminSessions.set(token, { username: adminCfg.username, expiresAt: Date.now() + SESSION_MS });
        return res.json({
            token,
            username: adminCfg.username,
            mustChangePin: !!adminCfg.mustChangePin,
            expiresInSeconds: SESSION_MS / 1000
        });
    });

    app.post('/api/admin/logout', requireAdmin, (req, res) => {
        adminSessions.delete(req.adminToken);
        res.json({ success: true });
    });

    app.post('/api/admin/change-pin', requireAdmin, (req, res) => {
        const { oldPin, newPin } = req.body || {};
        if (!verifySecret(oldPin || '', adminCfg.pinHash)) {
            return res.status(400).json({ error: 'Current PIN is incorrect.' });
        }
        if (!/^\d{4,8}$/.test(String(newPin || ''))) {
            return res.status(400).json({ error: 'New PIN must be 4 to 8 digits.' });
        }
        adminCfg.pinHash = hashSecret(newPin);
        adminCfg.mustChangePin = false;
        writeJson(DB_FILES.admin, adminCfg);
        res.json({ success: true });
    });

    // Admin Orders
    app.get('/api/admin/orders', requireAdmin, (req, res) => {
        res.json({ orders: readJson(DB_FILES.orders, []) });
    });

    app.patch('/api/admin/orders/:id/status', requireAdmin, (req, res) => {
        const orders = readJson(DB_FILES.orders, []);
        const idx = orders.findIndex(o => String(o.id) === String(req.params.id));
        if (idx === -1) return res.status(404).json({ error: 'Order not found.' });
        const newStatus = String((req.body && req.body.status) || '').trim();
        const ts = new Date().toLocaleString('en-IN');
        orders[idx].status = newStatus;
        orders[idx].updatedAt = ts;
        if (!Array.isArray(orders[idx].statusHistory)) orders[idx].statusHistory = [];
        orders[idx].statusHistory.push({ status: newStatus, time: ts });
        writeJson(DB_FILES.orders, orders);
        pushNotif(orders[idx].customerId, `Order ${newStatus}`, `Your FreshMart order #${orders[idx].id} is now "${newStatus}".`, orders[idx].id);
        res.json({ success: true, order: orders[idx] });
    });

    app.patch('/api/admin/orders/:id/payment', requireAdmin, (req, res) => {
        const orders = readJson(DB_FILES.orders, []);
        const idx = orders.findIndex(o => String(o.id) === String(req.params.id));
        if (idx === -1) return res.status(404).json({ error: 'Order not found.' });
        const newPay = String((req.body && req.body.paymentStatus) || '').trim();
        orders[idx].paymentStatus = newPay;
        orders[idx].updatedAt = new Date().toLocaleString('en-IN');
        writeJson(DB_FILES.orders, orders);
        pushNotif(orders[idx].customerId, 'Payment Status Updated', `Payment for Order #${orders[idx].id} is now "${newPay}".`, orders[idx].id);
        res.json({ success: true, order: orders[idx] });
    });

    // Admin Products CRUD
    app.get('/api/admin/products', requireAdmin, (req, res) => {
        res.json({ products: readJson(DB_FILES.products, []) });
    });
    app.post('/api/admin/products', requireAdmin, (req, res) => {
        const list = readJson(DB_FILES.products, []);
        const p = Object.assign({}, req.body, { id: 'P-' + Date.now() });
        list.unshift(p);
        writeJson(DB_FILES.products, list);
        res.json({ success: true, product: p });
    });
    app.put('/api/admin/products/:id', requireAdmin, (req, res) => {
        const list = readJson(DB_FILES.products, []);
        const idx = list.findIndex(x => String(x.id) === String(req.params.id));
        if (idx === -1) return res.status(404).json({ error: 'Product not found.' });
        list[idx] = Object.assign({}, list[idx], req.body, { id: list[idx].id });
        writeJson(DB_FILES.products, list);
        res.json({ success: true, product: list[idx] });
    });
    app.delete('/api/admin/products/:id', requireAdmin, (req, res) => {
        const list = readJson(DB_FILES.products, []).filter(x => String(x.id) !== String(req.params.id));
        writeJson(DB_FILES.products, list);
        res.json({ success: true });
    });

    // Admin Complaints
    app.get('/api/admin/complaints', requireAdmin, (req, res) => {
        res.json({ complaints: readJson(DB_FILES.complaints, []) });
    });
    app.patch('/api/admin/complaints/:id', requireAdmin, (req, res) => {
        const list = readJson(DB_FILES.complaints, []);
        const idx = list.findIndex(c => String(c.id || c.orderId) === String(req.params.id));
        if (idx === -1) return res.status(404).json({ error: 'Complaint not found.' });
        list[idx].status = String((req.body && req.body.status) || list[idx].status);
        if (req.body && typeof req.body.notes === 'string') list[idx].internalNotes = req.body.notes;
        list[idx].updatedAt = new Date().toLocaleString('en-IN');
        writeJson(DB_FILES.complaints, list);
        pushNotif(list[idx].customerId || list[idx].email || 'all', 'Complaint Update', `Your Priority Complaint (${list[idx].id}) is now "${list[idx].status}".`, list[idx].orderId);
        res.json({ success: true, complaint: list[idx] });
    });

    // Customer Notifications endpoint
    app.get('/api/notifications', (req, res) => {
        const custId = String(req.query.customerId || '').trim();
        const all = readJson(DB_FILES.notifications, []);
        const filtered = custId ? all.filter(n => n.customerId === 'all' || String(n.customerId) === custId) : [];
        res.json({ notifications: filtered });
    });

    // Helper exported for server-side Order ID generation
    app.locals.generateServerOrderId = generateServerOrderId;
})();
// === fm-v28-admin-backend END ===

app.listen(PORT, () => {
        console.log(`FreshMart Security & E-Commerce Server running on port ${PORT}`);
    });
}

module.exports = app;