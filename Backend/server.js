// server.js - COMPLETE VERSION WITH ALL ENDPOINTS
require('dotenv').config();

const express = require('express');
const mysql = require('mysql2');
const bcrypt = require('bcrypt');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
const crypto = require('crypto');
const dns = require('dns').promises;
const { buildBoardingPassPdf, ticketQrDataUrl } = require('./boardingPass');
const { ensureSchema } = require('./schema');
const { registerPerkRoutes } = require('./perks');
const { refundQuote } = require('./refunds');
const { occurrences } = require('./repeat');
const { createActivityLogger, registerActivityRoutes } = require('./activity');
const { loyaltyFor, checkPromo, redeemPromo, MAX_TOTAL_DISCOUNT } = require('./loyalty');
const { registerFeatureRoutes, checkInWindow } = require('./features');
const { BAGGAGE, MEALS, includedBaggage, priceExtras } = require('./extras');
const { sendBookingConfirmationEmail, sendPasswordResetEmail, sendWelcomeEmail, sendContactMessage, sendVerificationEmail, isEmailConfigured } = require('./mailer');

// Fail fast with a clear message if required env vars are missing,
// instead of silently connecting with `undefined` values.
const REQUIRED_ENV_VARS = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'JWT_SECRET', 'FRONTEND_URL'];
const missingEnvVars = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
if (missingEnvVars.length > 0) {
    console.error(`Missing required environment variables: ${missingEnvVars.join(', ')}`);
    console.error('Copy Backend/.env.example to Backend/.env and fill in real values.');
    process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(helmet());
// Allowed browser origins: FRONTEND_URL, the usual local addresses, and devices on the same
// private Wi-Fi/LAN (so the site can be opened from a phone during development).
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+):5500$/;
app.use(cors({
    origin: (origin, callback) => {
        if (!origin || origin === process.env.FRONTEND_URL || LOCAL_ORIGIN.test(origin)) return callback(null, true);
        callback(null, false);
    }
}));
app.use(express.json());

// Basic brute-force protection on auth endpoints
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 20,
    message: { message: 'Too many attempts, please try again later.' }
});
app.use(['/api/login', '/api/signup', '/api/auth/forgot-password', '/api/auth/resend-verification'], authLimiter);

// Contact form: tighter limit so it can't be used to spam the inbox.
const contactLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: { message: 'Too many messages, please try again later.' }
});

// MySQL Database Connection
// A connection POOL (not a single shared connection): each request gets its own
// connection, so one request's transaction can never commit or roll back
// another's. `db` is the callback API, `pdb` the promise API (used for
// transactions, via pdb.getConnection()).
const pool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10
});
const db = pool;
const pdb = pool.promise();

pool.getConnection((err, connection) => {
    if (err) {
        console.error('Error connecting to MySQL:', err);
        return;
    }
    console.log(`Connected to ${process.env.DB_NAME} database`);
    connection.release();
});

// Error carrying an HTTP status, thrown inside async route handlers.
class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const isAdmin = (user) => !!user && user.role === 'Admin';
const sameEmail = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

const logAdmin = createActivityLogger(pdb);
// An admin acting on somebody else's booking is logged; people managing their own are not.
const logIfOnBehalf = (req, ownerEmail, action, details) =>
    (isAdmin(req.user) && !sameEmail(ownerEmail, req.user.email) ? logAdmin(req, action, `${details} (${ownerEmail})`) : Promise.resolve());

// JWT Secret Key
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '2h';

// ==================== AUTH MIDDLEWARE ====================
// Verifies the JWT sent in the Authorization header and attaches the
// decoded payload to req.user. Any route that needs to know "who is
// making this request" should use this instead of trusting a userId
// that came from the URL or the request body.
function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;

    if (!token) {
        return res.status(401).json({ message: 'Access token is required' });
    }

    jwt.verify(token, JWT_SECRET, (err, decoded) => {
        if (err) {
            return res.status(403).json({ message: 'Invalid or expired token' });
        }
        req.user = decoded; // { id, email, role }
        next();
    });
}

// Gatekeeps admin-only endpoints (flight/aircraft management, all-bookings view,
// dashboard stats). Must run AFTER authenticateToken so req.user is populated.
function requireAdmin(req, res, next) {
    if (!req.user || req.user.role !== 'Admin') {
        return res.status(403).json({ message: 'Admin access required' });
    }
    next();
}

// ==================== EMAIL VERIFICATION HELPER ====================
// Creates a fresh one-time token (only its SHA-256 hash is stored), then
// emails the verification link. Resolves true if the email was sent.
async function issueVerificationEmail(user) {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    await pdb.query(
        'UPDATE User SET VerifyToken = ?, VerifyExpires = ? WHERE UserID = ?',
        [tokenHash, expires, user.UserID]
    );

    const link = `${process.env.FRONTEND_URL}/Login/verify-email.html?token=${rawToken}`;
    return sendVerificationEmail({ Fname: user.Fname, Email: user.Email }, link);
}

// Rejects addresses whose domain can't receive mail at all (typos like
// "gmial.com", made-up domains). It cannot prove the mailbox exists: only the
// verification link can do that.
async function domainCanReceiveMail(email) {
    const domain = String(email).split('@')[1];
    if (!domain) return false;
    try {
        const records = await dns.resolveMx(domain);
        return records.length > 0;
    } catch (err) {
        // Temporary DNS trouble: don't block a possibly-real user; the email itself decides.
        if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') return false;
        return true;
    }
}

// Light limiter for the sign-up page polling "has this email been verified yet?"
const pollLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 400,
    message: { message: 'Too many checks, please wait a moment.' }
});

// ==================== SIGNUP ENDPOINT ====================
// Creates only the User row. The Passenger record is created later, with real
// data, via POST /api/passengers/create during the booking flow.
app.post('/api/signup',
  [
    body('firstName').trim().isLength({ min: 1, max: 50 }).withMessage('Please enter your first name'),
    body('lastName').trim().isLength({ min: 1, max: 50 }).withMessage('Please enter your last name'),
    body('email').trim().isEmail().withMessage('Please enter a valid email address').normalizeEmail(),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters')
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0].msg });
    }

    const { firstName, lastName, email, password } = req.body;
    const fname = firstName.trim();
    const lname = lastName.trim();

    try {
        if (!(await domainCanReceiveMail(email))) {
            return res.status(400).json({ message: 'That email address looks invalid: its domain cannot receive mail. Please check for typos.' });
        }

        const [existing] = await pdb.query('SELECT UserID, Fname, Email_Verified FROM User WHERE Email = ?', [email]);
        if (existing.length > 0) {
            // Registered but never verified: send a fresh link instead of a dead end.
            if (!existing[0].Email_Verified) {
                await issueVerificationEmail({ UserID: existing[0].UserID, Fname: existing[0].Fname, Email: email });
                return res.status(200).json({
                    needsVerification: true,
                    message: 'This email is registered but not verified yet. We sent you a new verification link.'
                });
            }
            return res.status(400).json({ message: 'Email already exists' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        // If SMTP isn't configured nobody could ever verify, so skip verification.
        const verifyRequired = isEmailConfigured();
        const [result] = await pdb.query(
            'INSERT INTO User (Fname, Lname, Email, Password, Role, Email_Verified) VALUES (?, ?, ?, ?, ?, ?)',
            [fname, lname, email, hashedPassword, 'User', verifyRequired ? 0 : 1]
        );
        console.log(`Created user ${result.insertId}`);

        if (!verifyRequired) {
            const token = jwt.sign({ id: result.insertId, email, role: 'User' }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
            return res.status(201).json({
                message: 'Account created successfully',
                user: { id: result.insertId, name: `${fname} ${lname}`, email, role: 'User' },
                token
            });
        }

        const sent = await issueVerificationEmail({ UserID: result.insertId, Fname: fname, Email: email });
        if (!sent) {
            // Don't leave an unverifiable account behind: the address may be wrong or mail is down.
            await pdb.query('DELETE FROM User WHERE UserID = ?', [result.insertId]);
            return res.status(400).json({ message: 'We could not send a verification email to that address. Please check it and try again.' });
        }

        // Only this browser (which just chose the password) receives the poll token,
        // so the page can wait for the email click and then log the user in.
        const pollToken = jwt.sign({ uid: result.insertId, purpose: 'verify-poll' }, JWT_SECRET, { expiresIn: '24h' });

        res.status(201).json({
            needsVerification: true,
            pollToken,
            email,
            message: 'Account created. Check your inbox and click the verification link to activate it.'
        });
    } catch (err) {
        // Two simultaneous signups with the same email: the UNIQUE index wins.
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ message: 'Email already exists' });
        }
        console.error('Signup error:', err);
        res.status(500).json({ message: 'Error creating account' });
    }
});



// ==================== LOGIN ENDPOINT ====================
app.post('/api/login',
  [
    body('email').trim().isEmail().withMessage('Please enter a valid email address').normalizeEmail(),
    body('password').notEmpty().withMessage('Password is required')
  ],
  (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0].msg });
    }

    const { email, password } = req.body;

    const query = 'SELECT * FROM User WHERE Email = ?';
    db.query(query, [email], async (err, results) => {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ message: 'Server error' });
        }

        if (results.length === 0) {
            return res.status(401).json({ message: 'Invalid email or password' });
        }

        const user = results[0];

        try {
            const isPasswordValid = await bcrypt.compare(password, user.Password);

            if (!isPasswordValid) {
                return res.status(401).json({ message: 'Invalid email or password' });
            }

            // Checked only after the password is correct, so this can't be used to probe accounts.
            if (!user.Email_Verified) {
                return res.status(403).json({
                    code: 'EMAIL_NOT_VERIFIED',
                    message: 'Please verify your email address first. Check your inbox for the verification link.'
                });
            }

            const updateLoginQuery = 'UPDATE User SET Last_Login = NOW() WHERE UserID = ?';
            db.query(updateLoginQuery, [user.UserID]);

            const getUserQuery = 'SELECT UserID, Fname, Lname, Email, Phone, Date_of_Birth, CreatedAt, Role FROM User WHERE UserID = ?';
            db.query(getUserQuery, [user.UserID], (err, userResults) => {
                if (err) {
                    console.error('Fetch user error:', err);
                    return res.status(500).json({ message: 'Error fetching user data' });
                }

                const userData = userResults[0];
                const token = jwt.sign(
                    { id: userData.UserID, email: userData.Email, role: userData.Role },
                    JWT_SECRET,
                    { expiresIn: JWT_EXPIRES_IN }
                );

                res.status(200).json({
                    message: 'Login successful',
                    user: {
                        id: userData.UserID,
                        name: `${userData.Fname} ${userData.Lname}`,
                        email: userData.Email,
                        phone: userData.Phone,
                        date_of_birth: userData.Date_of_Birth,
                        created_at: userData.CreatedAt,
                        role: userData.Role
                    },
                    token: token
                });
            });
        } catch (error) {
            console.error('Password comparison error:', error);
            res.status(500).json({ message: 'Server error' });
        }
    });
});

// ==================== VERIFY EMAIL ENDPOINT ====================
app.post('/api/auth/verify-email',
  [ body('token').notEmpty().withMessage('Verification token is required') ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0].msg });
    }

    const tokenHash = crypto.createHash('sha256').update(String(req.body.token)).digest('hex');

    try {
        const [rows] = await pdb.query(
            'SELECT UserID, Fname, Email, Email_Verified FROM User WHERE VerifyToken = ? AND VerifyExpires > NOW()',
            [tokenHash]
        );
        if (rows.length === 0) {
            return res.status(400).json({ message: 'This verification link is invalid or has expired. Please request a new one from the login page.' });
        }

        await pdb.query(
            'UPDATE User SET Email_Verified = 1, VerifyToken = NULL, VerifyExpires = NULL WHERE UserID = ?',
            [rows[0].UserID]
        );

        sendWelcomeEmail({ Fname: rows[0].Fname, Email: rows[0].Email });
        res.status(200).json({ message: 'Your email has been verified. You can now log in.' });
    } catch (err) {
        console.error('Verify email error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// ==================== VERIFICATION STATUS (POLLED BY THE SIGN-UP PAGE) ====================
app.post('/api/auth/verification-status', pollLimiter, async (req, res) => {
    const { pollToken } = req.body || {};
    let payload;
    try {
        payload = jwt.verify(String(pollToken || ''), JWT_SECRET);
    } catch {
        return res.status(401).json({ message: 'This sign-up session has expired. Please log in or sign up again.' });
    }
    if (payload.purpose !== 'verify-poll') {
        return res.status(401).json({ message: 'Invalid session' });
    }

    try {
        const [rows] = await pdb.query(
            'SELECT UserID, Fname, Lname, Email, Phone, Date_of_Birth, CreatedAt, Role, Email_Verified FROM User WHERE UserID = ?',
            [payload.uid]
        );
        if (rows.length === 0) {
            return res.status(404).json({ message: 'Account no longer exists. Please sign up again.' });
        }
        const user = rows[0];
        if (!user.Email_Verified) {
            return res.status(200).json({ verified: false });
        }

        const token = jwt.sign({ id: user.UserID, email: user.Email, role: user.Role }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
        res.status(200).json({
            verified: true,
            user: {
                id: user.UserID,
                name: `${user.Fname} ${user.Lname}`,
                email: user.Email,
                phone: user.Phone,
                date_of_birth: user.Date_of_Birth,
                created_at: user.CreatedAt,
                role: user.Role
            },
            token
        });
    } catch (err) {
        console.error('Verification status error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// ==================== RESEND VERIFICATION ENDPOINT ====================
// Same generic reply whether or not the account exists (no user enumeration).
app.post('/api/auth/resend-verification',
  [ body('email').trim().isEmail().withMessage('Please enter a valid email address').normalizeEmail() ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0].msg });
    }

    res.status(200).json({ message: 'If that account exists and is not verified yet, a new verification link has been sent.' });

    try {
        const [rows] = await pdb.query('SELECT UserID, Fname, Email, Email_Verified FROM User WHERE Email = ?', [req.body.email]);
        if (rows.length > 0 && !rows[0].Email_Verified) {
            await issueVerificationEmail(rows[0]);
        }
    } catch (err) {
        console.error('Resend verification error:', err);
    }
});

// ==================== FORGOT PASSWORD ENDPOINT ====================
// Always responds with the same generic message whether or not the email
// exists in the database — this prevents an attacker from using this
// endpoint to discover which emails are registered (user enumeration).
app.post('/api/auth/forgot-password',
  [
    body('email').trim().isEmail().withMessage('Please enter a valid email address').normalizeEmail()
  ],
  (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0].msg });
    }

    const { email } = req.body;
    const genericMessage = { message: 'If an account exists for that email, a password reset link has been sent.' };

    const query = 'SELECT UserID, Fname, Email FROM User WHERE Email = ?';
    db.query(query, [email], (err, results) => {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ message: 'Server error' });
        }

        // Respond immediately either way — don't let the client tell whether
        // the email matched a real account based on response timing/content.
        res.status(200).json(genericMessage);

        if (results.length === 0) {
            return; // no account with this email — silently do nothing further
        }

        const user = results[0];

        // Generate a random token. Only its SHA-256 hash is stored in the
        // database, so even if the DB were leaked, the raw tokens (which
        // are what's needed to actually reset a password) aren't exposed.
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now

        const updateQuery = 'UPDATE User SET ResetPasswordToken = ?, ResetPasswordExpires = ? WHERE UserID = ?';
        db.query(updateQuery, [tokenHash, expiresAt, user.UserID], (updateErr) => {
            if (updateErr) {
                console.error('Failed to store reset token:', updateErr);
                return;
            }

            const resetLink = `${process.env.FRONTEND_URL}/Login/reset-password.html?token=${rawToken}`;
            sendPasswordResetEmail({ Fname: user.Fname, Email: user.Email }, resetLink);
        });
    });
});

// ==================== RESET PASSWORD ENDPOINT ====================
app.post('/api/auth/reset-password',
  [
    body('token').notEmpty().withMessage('Reset token is required'),
    body('newPassword').isLength({ min: 8 }).withMessage('Password must be at least 8 characters long')
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0].msg });
    }

    const { token, newPassword } = req.body;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const findQuery = 'SELECT UserID FROM User WHERE ResetPasswordToken = ? AND ResetPasswordExpires > NOW()';
    db.query(findQuery, [tokenHash], async (err, results) => {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ message: 'Server error' });
        }

        if (results.length === 0) {
            return res.status(400).json({ message: 'This reset link is invalid or has expired. Please request a new one.' });
        }

        const userId = results[0].UserID;

        try {
            const hashedPassword = await bcrypt.hash(newPassword, 10);
            const updateQuery = 'UPDATE User SET Password = ?, ResetPasswordToken = NULL, ResetPasswordExpires = NULL, Email_Verified = 1 WHERE UserID = ?';
            db.query(updateQuery, [hashedPassword, userId], (updateErr) => {
                if (updateErr) {
                    console.error('Failed to update password:', updateErr);
                    return res.status(500).json({ message: 'Server error' });
                }
                res.status(200).json({ message: 'Your password has been reset successfully. You can now log in.' });
            });
        } catch (hashError) {
            console.error('Password hashing error:', hashError);
            res.status(500).json({ message: 'Server error' });
        }
    });
});

// ==================== GET USER PROFILE ====================
app.get('/api/profile/:userId', authenticateToken, (req, res) => {
    const { userId } = req.params;

    // Ownership check: a logged-in user can only view their own profile,
    // not anyone else's just by changing the ID in the URL.
    if (parseInt(userId, 10) !== req.user.id) {
        return res.status(403).json({ message: 'Forbidden' });
    }

    const query = 'SELECT UserID, Fname, Lname, Email, Phone, Date_of_Birth, CreatedAt FROM User WHERE UserID = ?';
    db.query(query, [userId], (err, results) => {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ message: 'Server error' });
        }

        if (results.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        const user = results[0];
        res.status(200).json({
            user: {
                id: user.UserID,
                name: `${user.Fname} ${user.Lname}`,
                email: user.Email,
                phone: user.Phone,
                date_of_birth: user.Date_of_Birth,
                created_at: user.CreatedAt
            }
        });
    });
});

// ==================== UPDATE PROFILE ENDPOINT ====================
app.put('/api/profile/update', authenticateToken, (req, res) => {
    const { userId, name, phone, dob } = req.body;

    if (!userId || !name) {
        return res.status(400).json({ message: 'User ID and name are required' });
    }

    if (parseInt(userId, 10) !== req.user.id) {
        return res.status(403).json({ message: 'Forbidden' });
    }

    const nameParts = name.trim().split(/\s+/);
    const fname = nameParts[0];
    // If only one word was given, keep the existing last name instead of copying the first name.
    const lname = nameParts.slice(1).join(' ') || null;

    // Handle empty date of birth - convert empty string to NULL
    const dateOfBirth = dob && dob.trim() !== '' ? dob : null;
    const phoneNumber = phone && phone.trim() !== '' ? phone : null;

    const updateQuery = 'UPDATE User SET Fname = ?, Lname = COALESCE(?, Lname), Phone = ?, Date_of_Birth = ? WHERE UserID = ?';
    db.query(updateQuery, [fname, lname, phoneNumber, dateOfBirth, userId], (err, result) => {
        if (err) {
            console.error('Update error:', err);
            return res.status(500).json({ message: 'Error updating profile' });
        }

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        const getUserQuery = 'SELECT UserID, Fname, Lname, Email, Phone, Date_of_Birth, CreatedAt FROM User WHERE UserID = ?';
        db.query(getUserQuery, [userId], (err, results) => {
            if (err) {
                console.error('Fetch error:', err);
                return res.status(500).json({ message: 'Error fetching updated data' });
            }

            const user = results[0];

            res.status(200).json({
                message: 'Profile updated successfully',
                user: {
                    id: user.UserID,
                    name: `${user.Fname} ${user.Lname}`,
                    email: user.Email,
                    phone: user.Phone,
                    date_of_birth: user.Date_of_Birth,
                    created_at: user.CreatedAt
                }
            });
        });
    });
});

// ==================== CHANGE PASSWORD ENDPOINT ====================
app.put('/api/profile/change-password', authenticateToken, async (req, res) => {
    const { userId, currentPassword, newPassword } = req.body;

    if (!userId || !currentPassword || !newPassword) {
        return res.status(400).json({ message: 'All fields are required' });
    }

    if (parseInt(userId, 10) !== req.user.id) {
        return res.status(403).json({ message: 'Forbidden' });
    }

    if (newPassword.length < 8) {
        return res.status(400).json({ message: 'Password must be at least 8 characters long' });
    }

    const getUserQuery = 'SELECT Password FROM User WHERE UserID = ?';
    db.query(getUserQuery, [userId], async (err, results) => {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ message: 'Server error' });
        }

        if (results.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        const user = results[0];

        try {
            const isPasswordValid = await bcrypt.compare(currentPassword, user.Password);

            if (!isPasswordValid) {
                return res.status(401).json({ message: 'Current password is incorrect' });
            }

            const hashedPassword = await bcrypt.hash(newPassword, 10);

            const updateQuery = 'UPDATE User SET Password = ? WHERE UserID = ?';
            db.query(updateQuery, [hashedPassword, userId], (err, result) => {
                if (err) {
                    console.error('Update error:', err);
                    return res.status(500).json({ message: 'Error updating password' });
                }

                res.status(200).json({
                    message: 'Password changed successfully'
                });
            });
        } catch (error) {
            console.error('Password error:', error);
            res.status(500).json({ message: 'Server error' });
        }
    });
});

// ==================== GET USER STATISTICS ====================
app.get('/api/profile/stats/:userId', authenticateToken, (req, res) => {
    const { userId } = req.params;

    if (parseInt(userId, 10) !== req.user.id) {
        return res.status(403).json({ message: 'Forbidden' });
    }

    // Get user email first
    const getUserEmailQuery = 'SELECT Email FROM User WHERE UserID = ?';
    db.query(getUserEmailQuery, [userId], (err, userResults) => {
        if (err || userResults.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        const userEmail = userResults[0].Email;

        // Get statistics using the user's email to match with passenger records.
        // Uses a LEFT JOIN starting FROM a one-row constant so this still
        // returns a (zeroed) row for brand-new users who haven't gone through
        // the booking flow yet and therefore have no Passenger record at all
        // (previously a Passenger row was auto-created at signup with fake
        // data; now it's only created for real during booking).
        const statsQuery = `
            SELECT 
                COUNT(DISTINCT b.BookingID) as total_bookings,
                COUNT(DISTINCT CASE WHEN b.Booking_Status IN ('Confirmed', 'Pending') THEN b.BookingID END) as active_bookings,
                COALESCE(SUM(CASE WHEN b.Booking_Status = 'Confirmed' THEN b.Total_Amount ELSE 0 END), 0) as total_spent,
                COUNT(DISTINCT CASE WHEN b.Booking_Status = 'Completed' THEN b.BookingID END) as completed_flights
            FROM (SELECT 1) AS dummy
            LEFT JOIN Passenger p ON p.Email = ?
            LEFT JOIN Booking b ON p.PassengerID = b.PassengerID
        `;

        db.query(statsQuery, [userEmail], (err, statsResults) => {
            if (err) {
                console.error('Stats error:', err);
                return res.status(500).json({ message: 'Error fetching statistics' });
            }

            const stats = statsResults[0];
            
            res.status(200).json({
                stats: {
                    total_flights: parseInt(stats.completed_flights) || 0,
                    active_bookings: parseInt(stats.active_bookings) || 0,
                    total_spent: parseFloat(stats.total_spent) || 0,
                    loyalty_points: Math.floor(parseFloat(stats.total_spent) / 10) || 0
                }
            });
        });
    });
});

// ==================== SEARCH FLIGHTS ENDPOINT ====================
app.get('/api/flights/search', (req, res) => {
    const { origin, destination, date, class: flightClass } = req.query;

    let query = `
        SELECT 
            f.FlightID,
            f.Flight_Number,
            f.Departure_Time,
            f.Arrival_Time,
            f.Flight_Date,
            orig.City AS Origin_City,
            orig.IATA_Code AS Origin_Code,
            dest.City AS Destination_City,
            dest.IATA_Code AS Destination_Code,
            a.Model AS Aircraft_Model,
            fs.Status_Name AS Flight_Status,
            tt.Type_Name AS Ticket_Type,
            tt.Base_Fare,
            tt.TicketTypeID,
            COUNT(CASE WHEN fls.Is_Booked = 0 THEN 1 END) AS Available_Seats
        FROM Flight f
        INNER JOIN Route r ON f.RouteID = r.RouteID
        INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
        INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
        INNER JOIN Aircraft a ON f.AircraftID = a.AircraftID
        INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
        CROSS JOIN Ticket_Type tt
        INNER JOIN Seat st ON st.AircraftID = f.AircraftID AND st.Seat_Class = tt.Type_Name
        INNER JOIN Flight_Seat fls ON fls.FlightID = f.FlightID AND fls.SeatID = st.SeatID
        WHERE fs.Status_Name IN ('Scheduled', 'Boarding')
          AND f.Departure_Time > NOW()
    `;

    const params = [];

    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
        return res.status(400).json({ message: 'Date must be in YYYY-MM-DD format' });
    }

    if (origin && origin.trim() !== '') {
        query += ' AND (orig.City LIKE ? OR orig.IATA_Code LIKE ? OR orig.Airport_Name LIKE ?)';
        const searchTerm = `%${origin.trim()}%`;
        params.push(searchTerm, searchTerm, searchTerm);
    }

    if (destination && destination.trim() !== '') {
        query += ' AND (dest.City LIKE ? OR dest.IATA_Code LIKE ? OR dest.Airport_Name LIKE ?)';
        const searchTerm = `%${destination.trim()}%`;
        params.push(searchTerm, searchTerm, searchTerm);
    }

    if (date && date.trim() !== '') {
        query += ' AND f.Flight_Date = ?';
        params.push(date);
    }

    if (flightClass && flightClass.trim() !== '') {
        query += ' AND tt.Type_Name = ?';
        params.push(flightClass);
    }

    query += ` 
        GROUP BY f.FlightID, f.Flight_Number, f.Departure_Time, f.Arrival_Time, 
                 f.Flight_Date, orig.City, orig.IATA_Code, dest.City, dest.IATA_Code,
                 a.Model, fs.Status_Name, tt.Type_Name, tt.Base_Fare, tt.TicketTypeID
        ${req.query.includeFull === '1' ? '' : 'HAVING Available_Seats > 0'}
        ORDER BY f.Departure_Time
    `;

    db.query(query, params, (err, results) => {
        if (err) {
            console.error('Search error:', err);
            return res.status(500).json({ message: 'Error searching flights' });
        }

        res.status(200).json({
            flights: results,
            count: results.length
        });
    });
});

// ==================== GET AVAILABLE SEATS FOR FLIGHT - UPDATED ====================
// Replace the existing endpoint in your server.js with this updated version

app.get('/api/flights/:flightId/seats', (req, res) => {
    const flightId = parseInt(req.params.flightId, 10);
    const { class: seatClass } = req.query;

    if (!Number.isInteger(flightId)) {
        return res.status(400).json({ message: 'Invalid flight ID' });
    }

    // First, get the aircraft for this flight
    const getAircraftQuery = `
        SELECT AircraftID 
        FROM Flight 
        WHERE FlightID = ?
    `;

    db.query(getAircraftQuery, [flightId], (err, flightResults) => {
        if (err) {
            console.error('Error fetching flight:', err);
            return res.status(500).json({ message: 'Error fetching flight' });
        }

        if (flightResults.length === 0) {
            return res.status(404).json({ message: 'Flight not found' });
        }

        const aircraftId = flightResults[0].AircraftID;

        // Get all seats for this aircraft with their booking status for this flight
        let query = `
            SELECT 
                s.SeatID,
                s.Seat_Number,
                s.Seat_Class,
                COALESCE(fs.Is_Booked, 0) AS Is_Booked
            FROM Seat s
            LEFT JOIN Flight_Seat fs ON s.SeatID = fs.SeatID AND fs.FlightID = ?
            WHERE s.AircraftID = ?
        `;

        const params = [flightId, aircraftId];

        if (seatClass) {
            query += ' AND s.Seat_Class = ?';
            params.push(seatClass);
        }

        query += ' ORDER BY s.Seat_Number';

        db.query(query, params, (err, results) => {
            if (err) {
                console.error('Seats error:', err);
                return res.status(500).json({ message: 'Error fetching seats' });
            }

            res.status(200).json({
                seats: results
            });
        });
    });
});

// ==================== GET AIRPORTS ====================
app.get('/api/airports', (req, res) => {
    const query = 'SELECT * FROM Airport ORDER BY City';
    
    db.query(query, (err, results) => {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ message: 'Error fetching airports' });
        }

        res.status(200).json({
            airports: results
        });
    });
});

// ==================== CREATE PASSENGER ENDPOINT ====================
// A passenger record is always tied to the logged-in account's email, so a
// user can only ever see and book for passengers they created themselves.
app.post('/api/passengers/create', authenticateToken, async (req, res) => {
    const { fname, lname, phone, dob, nationality, passport, gender } = req.body;

    if (!fname || !lname || !dob || !nationality || !passport || !gender) {
        return res.status(400).json({ message: 'All required fields must be provided' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dob)) || Number.isNaN(Date.parse(dob))) {
        return res.status(400).json({ message: 'Invalid date of birth' });
    }
    if (new Date(dob) > new Date()) {
        return res.status(400).json({ message: 'Date of birth cannot be in the future' });
    }
    if (String(gender).length !== 1) {
        return res.status(400).json({ message: 'Invalid gender value' });
    }

    const email = req.user.email;

    try {
        const [existing] = await pdb.query('SELECT * FROM Passenger WHERE Passport_Number = ?', [passport]);
        if (existing.length > 0) {
            if (!sameEmail(existing[0].Email, email) && !isAdmin(req.user)) {
                return res.status(409).json({ message: 'This passport number is already registered to another account' });
            }
            return res.status(200).json({ message: 'Passenger already exists', passenger: existing[0] });
        }

        const [result] = await pdb.query(
            `INSERT INTO Passenger (Fname, Lname, Email, Phone, Date_of_Birth, Nationality, Passport_Number, Gender)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [fname, lname, email, phone || null, dob, nationality, passport, gender]
        );
        const [created] = await pdb.query('SELECT * FROM Passenger WHERE PassengerID = ?', [result.insertId]);
        res.status(201).json({ message: 'Passenger created successfully', passenger: created[0] });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({ message: 'This passport number is already registered' });
        }
        console.error('Create passenger error:', err);
        res.status(500).json({ message: 'Error creating passenger' });
    }
});

// ==================== GET PASSENGER BY EMAIL ====================
// Callers may only look up their own email (admins may look up any).
app.get('/api/passengers/by-email/:email', authenticateToken, async (req, res) => {
    const { email } = req.params;

    if (!isAdmin(req.user) && !sameEmail(email, req.user.email)) {
        return res.status(403).json({ message: 'Forbidden' });
    }

    try {
        const [results] = await pdb.query(
            'SELECT PassengerID, Fname, Lname, Email FROM Passenger WHERE Email = ? ORDER BY PassengerID LIMIT 1',
            [email]
        );
        if (results.length === 0) {
            return res.status(404).json({ message: 'Passenger not found' });
        }
        res.status(200).json({ passenger: results[0] });
    } catch (err) {
        console.error('Database error:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// Travellers saved on the logged-in account, so they can be picked again
// instead of being typed again. Only the caller's own passengers are returned.
app.get('/api/passengers/mine', authenticateToken, async (req, res) => {
    try {
        const [rows] = await pdb.query(
            `SELECT PassengerID, Fname, Lname, Phone, DATE_FORMAT(Date_of_Birth, '%Y-%m-%d') AS Date_of_Birth,
                    Nationality, Passport_Number, Gender
             FROM Passenger WHERE Email = ? ORDER BY PassengerID`,
            [req.user.email]
        );
        res.json({ passengers: rows });
    } catch (err) {
        console.error('Error loading saved passengers:', err);
        res.status(500).json({ message: 'Could not load saved passengers' });
    }
});

// ==================== CREATE BOOKINGS ====================
// One order can hold several tickets: several passengers and/or an outbound
// plus a return flight. Every ticket is its own Booking row (one passenger,
// one flight, one seat) and they are all created in ONE transaction, so an
// order is either booked completely or not at all. Each seat's Flight_Seat
// row is locked with SELECT ... FOR UPDATE, so two people can never book the
// same seat. Prices always come from the database, never from the client.
const BOOKING_TAX = 25.00;
const BOOKABLE_STATUSES = ['Scheduled', 'Boarding'];
const MAX_TICKETS_PER_ORDER = 12;

// Everything the ticket page, the e-mail and the boarding-pass PDF need.
async function loadTickets(db, bookingIds) {
    if (bookingIds.length === 0) return [];
    const [rows] = await db.query(
        `SELECT
            b.BookingID, b.Booking_Date, b.Booking_Status, b.Total_Amount,
            b.Checked_In, b.Checked_In_At, b.Baggage_Kg, b.Meal, b.Extras_Amount,
            p.PassengerID, p.Fname, p.Lname, p.Email,
            f.FlightID, f.Flight_Number, f.Flight_Date, f.Departure_Time, f.Arrival_Time,
            orig.IATA_Code AS Origin, orig.City AS OriginCity,
            dest.IATA_Code AS Destination, dest.City AS DestCity,
            s.Seat_Number, tt.Type_Name, pay.TransactionID, fst.Status_Name AS Flight_Status
         FROM Booking b
         INNER JOIN Passenger p ON b.PassengerID = p.PassengerID
         INNER JOIN Flight f ON b.FlightID = f.FlightID
         INNER JOIN Flight_Status fst ON f.FlightStatusID = fst.FlightStatusID
         INNER JOIN Route r ON f.RouteID = r.RouteID
         INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
         INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
         LEFT JOIN Booking_Seat bs ON b.BookingID = bs.BookingID
         LEFT JOIN Seat s ON bs.SeatID = s.SeatID
         INNER JOIN Ticket_Type tt ON b.TicketTypeID = tt.TicketTypeID
         LEFT JOIN Payment pay ON b.BookingID = pay.BookingID
         WHERE b.BookingID IN (?)
         ORDER BY f.Departure_Time, b.BookingID`,
        [bookingIds]
    );
    return rows.map((r) => {
        const w = checkInWindow(r.Departure_Time);
        return { ...r, CheckIn_Opens: w.opens, CheckIn_Closes: w.closes };
    });
}

// Validates and books one ticket inside the caller's transaction.
async function bookOneTicket(conn, user, item, paymentMethodId, orderRef, index) {
    const { passengerId, flightId, seatId, ticketTypeId } = item;
    const extras = priceExtras(item.baggageKg, item.meal);
    if (!extras) throw new HttpError(400, 'Invalid baggage or meal choice');

    // The passenger must belong to the logged-in user (or the caller is an admin).
    const [passengerRows] = await conn.query('SELECT Email FROM Passenger WHERE PassengerID = ?', [passengerId]);
    if (passengerRows.length === 0 ||
        (!isAdmin(user) && !sameEmail(passengerRows[0].Email, user.email))) {
        throw new HttpError(403, 'You can only book for passengers you created');
    }

    // The flight must exist and still be open for booking.
    const [flightRows] = await conn.query(
        `SELECT f.AircraftID, f.Departure_Time, fs.Status_Name
         FROM Flight f
         INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
         WHERE f.FlightID = ?`,
        [flightId]
    );
    if (flightRows.length === 0) throw new HttpError(404, 'Flight not found');
    if (!BOOKABLE_STATUSES.includes(flightRows[0].Status_Name)) {
        throw new HttpError(400, `This flight is not open for booking (${flightRows[0].Status_Name})`);
    }
    if (new Date(flightRows[0].Departure_Time) <= new Date()) {
        throw new HttpError(400, 'This flight has already departed');
    }

    // The seat must be on this flight's aircraft.
    const [seatRows] = await conn.query(
        'SELECT Seat_Class, Seat_Number FROM Seat WHERE SeatID = ? AND AircraftID = ?',
        [seatId, flightRows[0].AircraftID]
    );
    if (seatRows.length === 0) throw new HttpError(400, 'Seat not found for this flight');

    const [ticketRows] = await conn.query('SELECT Type_Name, Base_Fare FROM Ticket_Type WHERE TicketTypeID = ?', [ticketTypeId]);
    if (ticketRows.length === 0) throw new HttpError(400, 'Invalid ticket type');
    if (ticketRows[0].Type_Name !== seatRows[0].Seat_Class) {
        throw new HttpError(400, `Seat ${seatRows[0].Seat_Number} is in ${seatRows[0].Seat_Class} class but a ${ticketRows[0].Type_Name} ticket was selected`);
    }

    // Make sure the Flight_Seat row exists, then lock it. Any concurrent
    // booking for the same seat waits here until we commit or roll back.
    await conn.query('INSERT IGNORE INTO Flight_Seat (FlightID, SeatID, Is_Booked) VALUES (?, ?, 0)', [flightId, seatId]);
    const [lockRows] = await conn.query(
        'SELECT Is_Booked FROM Flight_Seat WHERE FlightID = ? AND SeatID = ? FOR UPDATE',
        [flightId, seatId]
    );
    if (lockRows[0].Is_Booked) throw new HttpError(409, `Seat ${seatRows[0].Seat_Number} was just taken by someone else. Please pick another seat.`);

    const fare = Number(ticketRows[0].Base_Fare);
    const discount = Math.round(fare * (item.discountPct || 0)) / 100;
    const totalAmount = Math.round((fare - discount + BOOKING_TAX + extras.amount) * 100) / 100;

    const [bookingResult] = await conn.query(
        `INSERT INTO Booking (PassengerID, FlightID, Booking_Status, Total_Amount, TicketTypeID, Baggage_Kg, Meal, Extras_Amount, Discount_Amount, Promo_Code)
         VALUES (?, ?, 'Confirmed', ?, ?, ?, ?, ?, ?, ?)`,
        [passengerId, flightId, totalAmount, ticketTypeId, extras.baggageKg, extras.meal, extras.amount, discount, item.promoCode || null]
    );
    const bookingId = bookingResult.insertId;

    await conn.query('INSERT INTO Booking_Seat (BookingID, SeatID) VALUES (?, ?)', [bookingId, seatId]);
    await conn.query('UPDATE Flight_Seat SET Is_Booked = 1 WHERE FlightID = ? AND SeatID = ?', [flightId, seatId]);

    // NOTE: demo payment. No payment processor is contacted.
    await conn.query(
        `INSERT INTO Payment (BookingID, Amount, PaymentMethodID, TransactionID, Payment_Status)
         VALUES (?, ?, ?, ?, 'Completed')`,
        [bookingId, totalAmount, paymentMethodId, `${orderRef}-${index + 1}`]
    );
    return bookingId;
}

async function createOrder(req, rawItems, rawPaymentMethodId, rawPromoCode) {
    const paymentMethodId = parseInt(rawPaymentMethodId, 10);
    if (!Array.isArray(rawItems) || rawItems.length === 0 || !Number.isInteger(paymentMethodId)) {
        throw new HttpError(400, 'All fields are required');
    }
    if (rawItems.length > MAX_TICKETS_PER_ORDER) {
        throw new HttpError(400, `You can book at most ${MAX_TICKETS_PER_ORDER} tickets at once`);
    }

    const items = rawItems.map((it) => ({
        passengerId: parseInt(it && it.passengerId, 10),
        flightId: parseInt(it && it.flightId, 10),
        seatId: parseInt(it && it.seatId, 10),
        ticketTypeId: parseInt(it && it.ticketTypeId, 10)
    }));
    const extrasOf = (it) => ({ baggageKg: parseInt((it && it.baggageKg) || 0, 10), meal: String((it && it.meal) || 'Standard') });
    if (items.some((it) => Object.values(it).some((n) => !Number.isInteger(n)))) {
        throw new HttpError(400, 'All fields are required');
    }
    items.forEach((it, i) => Object.assign(it, extrasOf(rawItems[i])));
    // Same seat twice, or the same traveller twice on one flight: reject up front.
    const seatKeys = new Set(items.map((it) => `${it.flightId}:${it.seatId}`));
    const paxKeys = new Set(items.map((it) => `${it.flightId}:${it.passengerId}`));
    if (seatKeys.size !== items.length) throw new HttpError(400, 'The same seat was chosen twice');
    if (paxKeys.size !== items.length) throw new HttpError(400, 'A passenger cannot have two tickets on the same flight');

    // Lock seats in a fixed order so two orders can never deadlock each other.
    const ordered = [...items].sort((a, b) => a.flightId - b.flightId || a.seatId - b.seatId);

    const [methodRows] = await pdb.query('SELECT 1 FROM Payment_Method WHERE PaymentMethodID = ?', [paymentMethodId]);
    if (methodRows.length === 0) throw new HttpError(400, 'Invalid payment method');

    // Discounts: loyalty tier plus an optional promo code, both worked out here from the database
    let promo = null;
    if (rawPromoCode) {
        try { promo = await checkPromo(pdb, rawPromoCode); } catch (e) { throw new HttpError(400, e.message); }
    }
    const loyalty = await loyaltyFor(pdb, req.user.email);
    const discountPct = Math.min(MAX_TOTAL_DISCOUNT, loyalty.discountPercent + (promo ? promo.percentOff : 0));
    items.forEach((it) => { it.discountPct = discountPct; it.promoCode = promo ? promo.code : null; });

    const orderRef = `TXN-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const bookingIds = [];
    let conn;
    try {
        conn = await pdb.getConnection();
        await conn.beginTransaction();
        if (promo && !(await redeemPromo(conn, promo.code))) throw new HttpError(400, 'That promo code has just been used up');
        for (let i = 0; i < ordered.length; i++) {
            bookingIds.push(await bookOneTicket(conn, req.user, ordered[i], paymentMethodId, orderRef, i));
        }
        await conn.commit();
    } catch (err) {
        if (conn) await conn.rollback().catch(() => {});
        throw err;
    } finally {
        if (conn) conn.release();
    }

    await pdb.query('DELETE FROM Waitlist WHERE Email = ? AND FlightID IN (?)', [req.user.email, [...new Set(items.map((it) => it.flightId))]]).catch(() => {});
    const tickets = await loadTickets(pdb, bookingIds);
    console.log(`Order ${orderRef}: ${tickets.length} ticket(s) booked`);

    // Fire-and-forget: sending the e-mail never blocks or fails the booking.
    (async () => {
        try {
            const pdfs = await Promise.all(tickets.map(async (t) => ({
                filename: `boarding-pass-${t.Flight_Number}-${t.Seat_Number || t.BookingID}.pdf`,
                content: await buildBoardingPassPdf(t)
            })));
            await sendBookingConfirmationEmail(tickets, req.user.email, pdfs);
        } catch (e) {
            console.error('Could not send the confirmation e-mail:', e.message);
        }
    })();

    return { orderRef, tickets };
}

function sendOrderError(res, err, label) {
    if (err instanceof HttpError) return res.status(err.status).json({ message: err.message });
    console.error(`${label}:`, err);
    return res.status(500).json({ message: 'Error creating booking' });
}

// Several tickets at once (the normal path used by the website).
app.post('/api/bookings/create-batch', authenticateToken, async (req, res) => {
    try {
        const { orderRef, tickets } = await createOrder(req, req.body.items, req.body.paymentMethodId, req.body.promoCode);
        res.status(201).json({ message: 'Booking created successfully', orderRef, bookings: tickets });
    } catch (err) {
        sendOrderError(res, err, 'Create batch error');
    }
});

// A single ticket (kept for older clients).
app.post('/api/bookings/create', authenticateToken, async (req, res) => {
    try {
        const { tickets } = await createOrder(req, [req.body], req.body.paymentMethodId, req.body.promoCode);
        res.status(201).json({ message: 'Booking created successfully', booking: tickets[0] });
    } catch (err) {
        sendOrderError(res, err, 'Create booking error');
    }
});

// Boarding pass as a PDF with a QR code. Only the ticket's owner (or an admin).
app.get('/api/bookings/:bookingId/boarding-pass', authenticateToken, async (req, res) => {
    const bookingId = parseInt(req.params.bookingId, 10);
    if (!Number.isInteger(bookingId)) return res.status(400).json({ message: 'Invalid booking ID' });
    try {
        const [ticket] = await loadTickets(pdb, [bookingId]);
        // Same answer for "missing" and "not yours" so IDs can't be probed.
        if (!ticket || (!isAdmin(req.user) && !sameEmail(ticket.Email, req.user.email))) {
            return res.status(404).json({ message: 'Booking not found' });
        }
        if (ticket.Booking_Status === 'Cancelled') {
            return res.status(400).json({ message: 'This booking was cancelled, so it has no boarding pass' });
        }
        const pdf = await buildBoardingPassPdf(ticket);
        res.set({
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="boarding-pass-${ticket.Flight_Number}-${ticket.Seat_Number || bookingId}.pdf"`,
            'Content-Length': pdf.length
        });
        res.send(pdf);
    } catch (err) {
        console.error('Boarding pass error:', err);
        res.status(500).json({ message: 'Could not create the boarding pass' });
    }
});

// Every booking made on this account (all travellers), newest first.
app.get('/api/bookings/mine', authenticateToken, async (req, res) => {
    try {
        const [ids] = await pdb.query(
            `SELECT b.BookingID FROM Booking b
             INNER JOIN Passenger p ON b.PassengerID = p.PassengerID
             WHERE p.Email = ? ORDER BY b.Booking_Date DESC, b.BookingID DESC`,
            [req.user.email]
        );
        const order = ids.map((r) => r.BookingID);
        const rows = await loadTickets(pdb, order);
        rows.sort((a, b) => order.indexOf(a.BookingID) - order.indexOf(b.BookingID));
        res.json({ bookings: rows });
    } catch (err) {
        console.error('Error loading bookings:', err);
        res.status(500).json({ message: 'Error fetching bookings' });
    }
});

// Tickets of an order, for the confirmation page (owner or admin).
app.post('/api/bookings/tickets', authenticateToken, async (req, res) => {
    const ids = (Array.isArray(req.body.bookingIds) ? req.body.bookingIds : [])
        .map((n) => parseInt(n, 10)).filter(Number.isInteger).slice(0, MAX_TICKETS_PER_ORDER);
    if (ids.length === 0) return res.status(400).json({ message: 'No bookings given' });
    try {
        const tickets = (await loadTickets(pdb, ids))
            .filter((t) => isAdmin(req.user) || sameEmail(t.Email, req.user.email));
        const withQr = await Promise.all(tickets.map(async (t) => ({ ...t, QR: await ticketQrDataUrl(t) })));
        res.json({ bookings: withQr });
    } catch (err) {
        console.error('Tickets error:', err);
        res.status(500).json({ message: 'Error loading tickets' });
    }
});

// ==================== GET BOOKINGS FOR A PASSENGER (BOOKING HISTORY) ====================
app.get('/api/bookings/passenger/:passengerId', authenticateToken, async (req, res) => {
    const passengerId = parseInt(req.params.passengerId, 10);
    if (!Number.isInteger(passengerId)) {
        return res.status(400).json({ message: 'Invalid passenger ID' });
    }

    try {
        // Only the passenger's own account (or an admin) may see their bookings.
        const [owner] = await pdb.query('SELECT Email FROM Passenger WHERE PassengerID = ?', [passengerId]);
        if (owner.length === 0 || (!isAdmin(req.user) && !sameEmail(owner[0].Email, req.user.email))) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        const [results] = await pdb.query(
            `SELECT
                b.BookingID, b.Booking_Date, b.Booking_Status, b.Total_Amount,
                f.FlightID, f.Flight_Number, f.Departure_Time, f.Arrival_Time, f.Flight_Date,
                origin.IATA_Code AS Origin, dest.IATA_Code AS Destination,
                s.Seat_Number, tt.Type_Name, pay.Payment_Status, pay.TransactionID
             FROM Booking b
             INNER JOIN Flight f ON b.FlightID = f.FlightID
             INNER JOIN Route r ON f.RouteID = r.RouteID
             INNER JOIN Airport origin ON r.Origin_AirportID = origin.AirportID
             INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
             LEFT JOIN Booking_Seat bs ON b.BookingID = bs.BookingID
             LEFT JOIN Seat s ON bs.SeatID = s.SeatID
             INNER JOIN Ticket_Type tt ON b.TicketTypeID = tt.TicketTypeID
             LEFT JOIN Payment pay ON b.BookingID = pay.BookingID
             WHERE b.PassengerID = ?
             ORDER BY b.Booking_Date DESC`,
            [passengerId]
        );
        res.status(200).json({ bookings: results });
    } catch (err) {
        console.error('Error fetching bookings:', err);
        res.status(500).json({ message: 'Error fetching bookings' });
    }
});

// ==================== CANCEL A BOOKING ====================
// Marks the booking Cancelled, releases the associated seat(s) back to
// availability, and marks any related payment as Refunded. Only the owner
// of the booking (or an admin) may cancel it.
app.put('/api/bookings/:bookingId/cancel', authenticateToken, async (req, res) => {
    const bookingId = parseInt(req.params.bookingId, 10);
    if (!Number.isInteger(bookingId)) {
        return res.status(400).json({ message: 'Invalid booking ID' });
    }

    let conn;
    try {
        conn = await pdb.getConnection();
        await conn.beginTransaction();

        // Lock the booking row so two concurrent cancels can't both refund it.
        const [rows] = await conn.query(
            `SELECT b.BookingID, b.FlightID, b.Booking_Status, b.Total_Amount, f.Departure_Time, p.Email AS PassengerEmail
             FROM Booking b
             INNER JOIN Passenger p ON b.PassengerID = p.PassengerID
             INNER JOIN Flight f ON b.FlightID = f.FlightID
             WHERE b.BookingID = ? FOR UPDATE`,
            [bookingId]
        );

        // Same response for "missing" and "not yours" so IDs can't be probed.
        if (rows.length === 0 || (!isAdmin(req.user) && !sameEmail(rows[0].PassengerEmail, req.user.email))) {
            throw new HttpError(404, 'Booking not found');
        }

        const booking = rows[0];
        if (booking.Booking_Status === 'Cancelled') {
            throw new HttpError(400, 'Booking is already cancelled');
        }
        if (booking.Booking_Status === 'Completed') {
            throw new HttpError(400, 'A completed booking cannot be cancelled');
        }

        const refund = refundQuote(booking.Departure_Time, booking.Total_Amount);
        await conn.query("UPDATE Booking SET Booking_Status = 'Cancelled', Refund_Amount = ? WHERE BookingID = ?", [refund.amount, bookingId]);

        const [seatRows] = await conn.query('SELECT SeatID FROM Booking_Seat WHERE BookingID = ?', [bookingId]);
        const seatIds = seatRows.map((r) => r.SeatID);
        if (seatIds.length > 0) {
            await conn.query(
                `UPDATE Flight_Seat SET Is_Booked = 0 WHERE FlightID = ? AND SeatID IN (${seatIds.map(() => '?').join(',')})`,
                [booking.FlightID, ...seatIds]
            );
        }

        await conn.query('UPDATE Payment SET Payment_Status = ? WHERE BookingID = ?', [refund.paymentStatus, bookingId]);

        await conn.commit();
        await logIfOnBehalf(req, booking.PassengerEmail, 'Booking cancelled', `#${bookingId}, refund $${refund.amount.toFixed(2)}`);
        const note = refund.amount > 0 ? ` $${refund.amount.toFixed(2)} will be refunded.` : ' This ticket was not refundable.';
        if (app.locals.notifyWaitlist) app.locals.notifyWaitlist(booking.FlightID);
        res.status(200).json({ message: 'Booking cancelled.' + note, refund });
    } catch (err) {
        if (conn) await conn.rollback().catch(() => {});
        if (err instanceof HttpError) {
            return res.status(err.status).json({ message: err.message });
        }
        console.error('Cancel booking error:', err);
        res.status(500).json({ message: 'Error cancelling booking' });
    } finally {
        if (conn) conn.release();
    }
});

// ==================== DASHBOARD - STATISTICS ====================
app.get('/api/dashboard/stats', authenticateToken, (req, res) => {
    const statsQuery = `
        SELECT 
            (SELECT COUNT(*) FROM Flight) AS totalFlights,
            (SELECT COUNT(*) FROM Booking WHERE Booking_Status IN ('Confirmed', 'Pending')) AS activeBookings
    `;

    db.query(statsQuery, (err, results) => {
        if (err) {
            console.error('Dashboard stats error:', err);
            return res.status(500).json({ message: 'Error loading dashboard stats' });
        }

        const stats = results[0];
        res.status(200).json({
            totalFlights: stats.totalFlights,
            activeBookings: stats.activeBookings
        });
    });
});


// ==================== DASHBOARD - RECENT FLIGHTS ====================
app.get('/api/dashboard/recent-flights', authenticateToken, (req, res) => {
    const query = `
        SELECT 
            f.FlightID,
            f.Flight_Number,
            f.Departure_Time,
            f.Arrival_Time,
            orig.City AS Origin_City,
            dest.City AS Destination_City,
            fs.Status_Name AS Flight_Status
        FROM Flight f
        INNER JOIN Route r ON f.RouteID = r.RouteID
        INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
        INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
        INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
        ORDER BY f.Departure_Time DESC
        LIMIT 5
    `;

    db.query(query, (err, results) => {
        if (err) {
            console.error('Recent flights error:', err);
            return res.status(500).json({ message: 'Error loading recent flights' });
        }

        res.status(200).json({
            flights: results
        });
    });
});


// ==================== ADMIN: ANALYTICS ====================
app.get('/api/admin/analytics', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const [revenue] = await pdb.query(
            `SELECT DATE_FORMAT(Booking_Date, '%Y-%m-%d') AS day, COUNT(CASE WHEN Booking_Status <> 'Cancelled' THEN 1 END) AS bookings,
                    SUM(CASE WHEN Booking_Status = 'Cancelled' THEN Total_Amount - COALESCE(Refund_Amount, Total_Amount) ELSE Total_Amount END) AS revenue
             FROM Booking
             WHERE Booking_Date >= DATE_SUB(CURDATE(), INTERVAL 29 DAY)
             GROUP BY day ORDER BY day`
        );
        const [routes] = await pdb.query(
            `SELECT CONCAT(orig.IATA_Code, ' → ', dest.IATA_Code) AS route, COUNT(*) AS bookings
             FROM Booking b
             INNER JOIN Flight f ON b.FlightID = f.FlightID
             INNER JOIN Route r ON f.RouteID = r.RouteID
             INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
             INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
             WHERE b.Booking_Status <> 'Cancelled'
             GROUP BY route ORDER BY bookings DESC LIMIT 8`
        );
        const [occupancy] = await pdb.query(
            `SELECT f.Flight_Number AS flight,
                    CONCAT(orig.IATA_Code, ' → ', dest.IATA_Code) AS route,
                    COUNT(CASE WHEN fls.Is_Booked = 1 THEN 1 END) AS booked,
                    COUNT(fls.FlightSeatID) AS total
             FROM Flight f
             INNER JOIN Route r ON f.RouteID = r.RouteID
             INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
             INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
             LEFT JOIN Flight_Seat fls ON f.FlightID = fls.FlightID
             WHERE f.Flight_Date >= CURDATE()
             GROUP BY f.FlightID, f.Flight_Number, route, f.Flight_Date
             HAVING total > 0
             ORDER BY f.Flight_Date, f.Flight_Number LIMIT 12`
        );
        const [[totals]] = await pdb.query(
            `SELECT COALESCE(SUM(CASE WHEN Booking_Status = 'Cancelled' THEN Total_Amount - COALESCE(Refund_Amount, Total_Amount) ELSE Total_Amount END), 0) AS revenue,
                    COUNT(CASE WHEN Booking_Status <> 'Cancelled' THEN 1 END) AS bookings,
                    COUNT(CASE WHEN Booking_Status = 'Cancelled' THEN 1 END) AS cancelled
             FROM Booking`
        );
        res.json({
            revenue: revenue.map((r) => ({ day: r.day, bookings: Number(r.bookings), revenue: Number(r.revenue) })),
            routes: routes.map((r) => ({ route: r.route, bookings: Number(r.bookings) })),
            occupancy: occupancy.map((r) => ({ flight: r.flight, route: r.route, booked: Number(r.booked), total: Number(r.total) })),
            totals: { revenue: Number(totals.revenue), bookings: Number(totals.bookings), cancelled: Number(totals.cancelled) }
        });
    } catch (err) {
        console.error('Analytics error:', err);
        res.status(500).json({ message: 'Error loading analytics' });
    }
});

// ==================== ADMIN: LOOKUPS FOR FLIGHT FORM ====================
// Used to populate route/aircraft/status dropdowns in the admin panel.
app.get('/api/admin/lookups', authenticateToken, requireAdmin, (req, res) => {
    const routesQuery = `
        SELECT r.RouteID, orig.IATA_Code AS Origin, dest.IATA_Code AS Destination
        FROM Route r
        INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
        INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
        ORDER BY orig.IATA_Code, dest.IATA_Code
    `;
    const aircraftQuery = 'SELECT AircraftID, Model, Registration_Number, Total_Seats FROM Aircraft ORDER BY Model';
    const statusesQuery = 'SELECT FlightStatusID, Status_Name FROM Flight_Status ORDER BY FlightStatusID';

    db.query(routesQuery, (err, routes) => {
        if (err) return res.status(500).json({ message: 'Error loading routes' });
        db.query(aircraftQuery, (err, aircraft) => {
            if (err) return res.status(500).json({ message: 'Error loading aircraft' });
            db.query(statusesQuery, (err, statuses) => {
                if (err) return res.status(500).json({ message: 'Error loading statuses' });
                res.status(200).json({ routes, aircraft, statuses });
            });
        });
    });
});

// ==================== ADMIN: LIST ALL FLIGHTS ====================
app.get('/api/admin/flights', authenticateToken, requireAdmin, (req, res) => {
    const query = `
        SELECT
            f.FlightID,
            f.Flight_Number,
            f.Departure_Time,
            f.Arrival_Time,
            f.Flight_Date,
            f.Gate_Number,
            f.RouteID,
            f.AircraftID,
            f.FlightStatusID,
            orig.IATA_Code AS Origin,
            dest.IATA_Code AS Destination,
            a.Model AS Aircraft_Model,
            fs.Status_Name AS Flight_Status,
            COUNT(CASE WHEN fls.Is_Booked = 1 THEN 1 END) AS Booked_Seats,
            COUNT(fls.FlightSeatID) AS Total_Seats_Tracked
        FROM Flight f
        INNER JOIN Route r ON f.RouteID = r.RouteID
        INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
        INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
        INNER JOIN Aircraft a ON f.AircraftID = a.AircraftID
        INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
        LEFT JOIN Flight_Seat fls ON f.FlightID = fls.FlightID
        GROUP BY f.FlightID, f.Flight_Number, f.Departure_Time, f.Arrival_Time, f.Flight_Date,
                 f.Gate_Number, f.RouteID, f.AircraftID, f.FlightStatusID,
                 orig.IATA_Code, dest.IATA_Code, a.Model, fs.Status_Name
        ORDER BY f.Flight_Date DESC, f.Departure_Time DESC
    `;

    db.query(query, (err, results) => {
        if (err) {
            console.error('Admin list flights error:', err);
            return res.status(500).json({ message: 'Error loading flights' });
        }
        res.status(200).json({ flights: results });
    });
});

// Validates the body of an admin create/update flight request.
// Returns an error message string, or null if the body is valid.
function validateFlightBody(b) {
    const { flightNumber, routeId, aircraftId, departureTime, arrivalTime, flightDate, flightStatusId } = b;
    if (!flightNumber || !routeId || !aircraftId || !departureTime || !arrivalTime || !flightDate || !flightStatusId) {
        return 'All flight fields except gate number are required';
    }
    if ([routeId, aircraftId, flightStatusId].some((n) => !Number.isInteger(Number(n)))) {
        return 'Route, aircraft and status must be valid IDs';
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(flightDate)) || Number.isNaN(Date.parse(flightDate))) {
        return 'Flight date must be in YYYY-MM-DD format';
    }
    const dep = new Date(departureTime);
    const arr = new Date(arrivalTime);
    if (Number.isNaN(dep.getTime()) || Number.isNaN(arr.getTime())) {
        return 'Departure and arrival times must be valid date-times';
    }
    if (arr <= dep) {
        return 'Arrival time must be after departure time';
    }
    return null;
}

// ==================== ADMIN: CREATE FLIGHT ====================
// One flight, or a daily/weekly series (repeat + count). Dates that already have a flight with
// this number are skipped; everything else is created together with its seat map.
app.post('/api/admin/flights', authenticateToken, requireAdmin, async (req, res) => {
    const { flightNumber, routeId, aircraftId, flightStatusId, gateNumber } = req.body;

    const validationError = validateFlightBody(req.body);
    if (validationError) {
        return res.status(400).json({ message: validationError });
    }
    let series;
    try {
        series = occurrences(req.body);
    } catch (err) {
        return res.status(400).json({ message: err.message });
    }

    let conn;
    try {
        conn = await pdb.getConnection();
        await conn.beginTransaction();
        const flightIds = [];
        const skipped = [];
        for (const f of series) {
            let result;
            try {
                [result] = await conn.query(
                    `INSERT INTO Flight (Flight_Number, RouteID, AircraftID, Departure_Time, Arrival_Time, Flight_Date, FlightStatusID, Gate_Number)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [flightNumber, routeId, aircraftId, f.departureTime, f.arrivalTime, f.flightDate, flightStatusId, gateNumber || null]
                );
            } catch (err) {
                if (err.code !== 'ER_DUP_ENTRY') throw err;
                skipped.push(f.flightDate);
                continue;
            }
            // Every seat of the aircraft, so the seat map is complete from the start.
            await conn.query('INSERT INTO Flight_Seat (FlightID, SeatID, Is_Booked) SELECT ?, SeatID, 0 FROM Seat WHERE AircraftID = ?', [result.insertId, aircraftId]);
            flightIds.push(result.insertId);
        }
        if (flightIds.length === 0) {
            throw new HttpError(409, series.length === 1 ? 'A flight with this number already exists on this date' : 'A flight with this number already exists on every one of those dates');
        }
        await conn.commit();
        await logAdmin(req, 'Flight added', `${flightNumber} on ${series[0].flightDate}` + (flightIds.length > 1 ? `, ${flightIds.length} flights (${req.body.repeat})` : ''));

        let message = flightIds.length === 1 ? 'Flight created successfully' : `${flightIds.length} flights created`;
        if (skipped.length) message += `. Skipped ${skipped.length} date(s) that already had this flight: ${skipped.join(', ')}`;
        res.status(201).json({ message, flightId: flightIds[0], flightIds, skipped });
    } catch (err) {
        if (conn) await conn.rollback().catch(() => {});
        if (err instanceof HttpError) return res.status(err.status).json({ message: err.message });
        console.error('Admin create flight error:', err);
        res.status(500).json({ message: 'Error creating flight' });
    } finally {
        if (conn) conn.release();
    }
});

// ==================== ADMIN: UPDATE FLIGHT ====================
app.put('/api/admin/flights/:flightId', authenticateToken, requireAdmin, async (req, res) => {
    const flightId = parseInt(req.params.flightId, 10);
    const {
        flightNumber, routeId, aircraftId, departureTime,
        arrivalTime, flightDate, flightStatusId, gateNumber
    } = req.body;

    if (!Number.isInteger(flightId)) {
        return res.status(400).json({ message: 'Invalid flight ID' });
    }
    const validationError = validateFlightBody(req.body);
    if (validationError) {
        return res.status(400).json({ message: validationError });
    }

    let conn;
    try {
        conn = await pdb.getConnection();
        await conn.beginTransaction();

        const [current] = await conn.query(
            'SELECT f.AircraftID, f.Departure_Time, f.Gate_Number, fs.Status_Name FROM Flight f INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID WHERE f.FlightID = ? FOR UPDATE',
            [flightId]
        );
        if (current.length === 0) throw new HttpError(404, 'Flight not found');

        const aircraftChanged = current[0].AircraftID !== Number(aircraftId);
        if (aircraftChanged) {
            // Seats belong to an aircraft, so existing bookings would point at seats
            // that no longer exist on the flight. Refuse instead of corrupting them.
            const [bookings] = await conn.query('SELECT COUNT(*) AS count FROM Booking WHERE FlightID = ?', [flightId]);
            if (bookings[0].count > 0) {
                throw new HttpError(409, `Cannot change the aircraft: this flight has ${bookings[0].count} booking(s). Cancel or move them first.`);
            }
        }

        await conn.query(
            `UPDATE Flight SET
                Flight_Number = ?, RouteID = ?, AircraftID = ?, Departure_Time = ?,
                Arrival_Time = ?, Flight_Date = ?, FlightStatusID = ?, Gate_Number = ?
             WHERE FlightID = ?`,
            [flightNumber, routeId, aircraftId, departureTime, arrivalTime, flightDate, flightStatusId, gateNumber || null, flightId]
        );

        if (aircraftChanged) {
            // Rebuild the seat map for the new aircraft (no bookings exist, so nothing is lost).
            await conn.query('DELETE FROM Flight_Seat WHERE FlightID = ?', [flightId]);
            await conn.query(
                'INSERT INTO Flight_Seat (FlightID, SeatID, Is_Booked) SELECT ?, SeatID, 0 FROM Seat WHERE AircraftID = ?',
                [flightId, aircraftId]
            );
        }

        await conn.commit();

        // Cancelling a flight cancels its bookings; a new time or a delay emails the passengers
        let note = {};
        try {
            const [[after]] = await pdb.query('SELECT f.Departure_Time, fs.Status_Name FROM Flight f INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID WHERE f.FlightID = ?', [flightId]);
            note = await app.locals.afterFlightUpdate({
                flightId, oldDeparture: current[0].Departure_Time, newDeparture: after.Departure_Time,
                oldStatus: current[0].Status_Name, newStatus: after.Status_Name
            });
        } catch (e) { console.error('Flight change follow-up failed:', e.message); }
        const [[now]] = await pdb.query('SELECT f.Departure_Time, f.Gate_Number, fs.Status_Name FROM Flight f INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID WHERE f.FlightID = ?', [flightId]);
        const when = (d) => new Date(d).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
        const changes = [];
        if (current[0].Status_Name !== now.Status_Name) changes.push(`status ${current[0].Status_Name} → ${now.Status_Name}`);
        if (when(current[0].Departure_Time) !== when(now.Departure_Time)) changes.push(`departure ${when(current[0].Departure_Time)} → ${when(now.Departure_Time)}`);
        if ((current[0].Gate_Number || '') !== (now.Gate_Number || '')) changes.push(`gate ${current[0].Gate_Number || 'none'} → ${now.Gate_Number || 'none'}`);
        if (aircraftChanged) changes.push('aircraft changed');
        if (note.cancelled) changes.push(`${note.cancelled} booking(s) cancelled`);
        await logAdmin(req, 'Flight edited', `${flightNumber}: ${changes.join(', ') || 'other details'}`);
        const extra = note.cancelled ? ` ${note.cancelled} booking(s) were cancelled and the passengers notified.` : (note.notified ? ` ${note.notified} booking(s) notified of the change.` : '');
        res.status(200).json({ message: 'Flight updated successfully.' + extra });
    } catch (err) {
        if (conn) await conn.rollback().catch(() => {});
        if (err instanceof HttpError) {
            return res.status(err.status).json({ message: err.message });
        }
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({ message: 'A flight with this number already exists on this date' });
        }
        console.error('Admin update flight error:', err);
        res.status(500).json({ message: 'Error updating flight' });
    } finally {
        if (conn) conn.release();
    }
});

// ==================== ADMIN: DELETE FLIGHT ====================
app.delete('/api/admin/flights/:flightId', authenticateToken, requireAdmin, (req, res) => {
    const { flightId } = req.params;

    // Refuse to delete a flight that already has bookings against it — the
    // Booking table has no ON DELETE CASCADE for FlightID on purpose, so this
    // would otherwise fail with an opaque FK constraint error.
    const checkBookingsQuery = 'SELECT COUNT(*) AS count FROM Booking WHERE FlightID = ?';
    db.query(checkBookingsQuery, [flightId], (err, results) => {
        if (err) {
            console.error('Error checking bookings before delete:', err);
            return res.status(500).json({ message: 'Error checking existing bookings' });
        }

        if (results[0].count > 0) {
            return res.status(409).json({
                message: `Cannot delete: this flight has ${results[0].count} existing booking(s). Cancel or reassign them first.`
            });
        }

        const deleteQuery = 'DELETE FROM Flight WHERE FlightID = ?';
        db.query("SELECT Flight_Number, DATE_FORMAT(Flight_Date, '%Y-%m-%d') AS day FROM Flight WHERE FlightID = ?", [flightId], (lookupErr, found) => db.query(deleteQuery, [flightId], (err, result) => {
            if (err) {
                console.error('Admin delete flight error:', err);
                return res.status(500).json({ message: 'Error deleting flight' });
            }
            if (result.affectedRows === 0) {
                return res.status(404).json({ message: 'Flight not found' });
            }
            const gone = !lookupErr && found[0];
            logAdmin(req, 'Flight deleted', gone ? `${gone.Flight_Number} on ${gone.day}` : `flight #${flightId}`);
            res.status(200).json({ message: 'Flight deleted successfully' });
        }));
    });
});

// ==================== ADMIN: VIEW ALL BOOKINGS ====================
app.get('/api/admin/bookings', authenticateToken, requireAdmin, (req, res) => {
    const query = `
        SELECT
            b.BookingID,
            b.Booking_Date,
            b.Booking_Status,
            b.Total_Amount,
            p.Fname, p.Lname, p.Email,
            f.Flight_Number, f.Flight_Date,
            s.Seat_Number,
            tt.Type_Name,
            pay.Payment_Status
        FROM Booking b
        INNER JOIN Passenger p ON b.PassengerID = p.PassengerID
        INNER JOIN Flight f ON b.FlightID = f.FlightID
        LEFT JOIN Booking_Seat bs ON b.BookingID = bs.BookingID
        LEFT JOIN Seat s ON bs.SeatID = s.SeatID
        INNER JOIN Ticket_Type tt ON b.TicketTypeID = tt.TicketTypeID
        LEFT JOIN Payment pay ON b.BookingID = pay.BookingID
        ORDER BY b.Booking_Date DESC
        LIMIT 200
    `;

    db.query(query, (err, results) => {
        if (err) {
            console.error('Admin list bookings error:', err);
            return res.status(500).json({ message: 'Error loading bookings' });
        }
        res.status(200).json({ bookings: results });
    });
});

// ==================== ADMIN: VIEW ALL USERS ====================
app.get('/api/admin/users', authenticateToken, requireAdmin, (req, res) => {
    const query = `
        SELECT UserID, Fname, Lname, Email, Phone, Role, Last_Login, CreatedAt
        FROM User
        ORDER BY CreatedAt DESC
        LIMIT 200
    `;

    db.query(query, (err, results) => {
        if (err) {
            console.error('Admin list users error:', err);
            return res.status(500).json({ message: 'Error loading users' });
        }
        res.status(200).json({ users: results });
    });
});

// ==================== CONTACT FORM ====================
app.post('/api/contact', contactLimiter,
  [
    body('name').trim().isLength({ min: 2, max: 100 }).withMessage('Name must be between 2 and 100 characters'),
    body('email').trim().isEmail().withMessage('Please enter a valid email address'),
    body('subject').trim().isLength({ min: 3, max: 150 }).withMessage('Subject must be between 3 and 150 characters'),
    body('message').trim().isLength({ min: 10, max: 2000 }).withMessage('Message must be between 10 and 2000 characters')
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ message: errors.array()[0].msg });
    }

    const { name, email, subject, message } = req.body;
    const sent = await sendContactMessage({ name, email, subject, message });
    if (!sent) {
        return res.status(503).json({ message: 'We could not send your message right now. Please try again later.' });
    }
    res.status(200).json({ message: 'Thank you! Your message has been sent.' });
});

// ==================== TEST ENDPOINT ====================
app.get('/api/test', (req, res) => {
    res.json({ message: 'Backend is working with airlines_aid database!' });
});

// Wraps an async route so a thrown HttpError or any failure reaches the error handler below
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

registerPerkRoutes(app, { pdb, authenticateToken, requireAdmin, HttpError, wrap, logAdmin });
registerActivityRoutes(app, { pdb, authenticateToken, requireAdmin, wrap });
registerFeatureRoutes(app, { pdb, authenticateToken, requireAdmin, HttpError, isAdmin, sameEmail, loadTickets, wrap, logAdmin, logIfOnBehalf });

// Extras price list (baggage and meals), used by the passenger and payment pages
app.get('/api/extras', (req, res) => {
    res.json({ baggage: BAGGAGE, meals: MEALS, included: { Economy: includedBaggage('Economy'), Business: includedBaggage('Business') } });
});

// Unknown API paths get a JSON 404 instead of Express's HTML page
app.use('/api', (req, res) => {
    res.status(404).json({ message: 'Not found' });
});

// Last-resort error handler: bad JSON bodies, oversized payloads and anything uncaught
// answer with JSON and never leak a stack trace.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status || 500).json({ message: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ message: 'Invalid JSON in request body' });
    if (err.type === 'entity.too.large') return res.status(413).json({ message: 'Request body is too large' });
    console.error('Unhandled error:', err);
    res.status(500).json({ message: 'Something went wrong on the server' });
});

// Start server (after the database has every column the features need)
ensureSchema(pdb).catch((err) => console.error('Could not upgrade the database:', err.message)).finally(() => app.listen(PORT, () => {
    app.locals.startReminderJob();
    console.log(`Server is running on http://localhost:${PORT}`);
    console.log(`Connected to database: airlines_aid`);
}));