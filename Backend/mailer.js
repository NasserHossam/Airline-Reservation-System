// mailer.js
//
// Sends transactional emails (currently just booking confirmations) via
// SMTP using Nodemailer. Designed to fail SAFE: if SMTP isn't configured,
// or if sending fails for any reason, this logs a warning and returns
// without throwing — a broken/misconfigured mail server should never take
// down the booking flow itself.
//
// Configure via Backend/.env (see .env.example):
//   SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM
//
// Quick setup with a real Gmail account:
//   1. Enable 2-Step Verification on the Google account.
//   2. Create an "App Password" at https://myaccount.google.com/apppasswords
//   3. SMTP_HOST=smtp.gmail.com, SMTP_PORT=587, SMTP_SECURE=false,
//      SMTP_USER=youraddress@gmail.com, SMTP_PASS=<the 16-char app password>

const nodemailer = require('nodemailer');

let transporter = null;
let isConfigured = false;

function initTransporter() {
    const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;

    if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS) {
        console.warn('⚠️  Email not configured (missing SMTP_* vars in .env) — booking confirmation emails will be skipped.');
        return;
    }

    transporter = nodemailer.createTransport({
        host: SMTP_HOST,
        port: parseInt(SMTP_PORT, 10),
        secure: process.env.SMTP_SECURE === 'true', // true for port 465, false for 587/others
        auth: {
            user: SMTP_USER,
            pass: SMTP_PASS
        }
    });

    isConfigured = true;
}

initTransporter();

// Escapes user-provided text before it is placed inside an HTML email.
function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
}

function formatDate(dateValue) {
    if (!dateValue) return '';
    return new Date(dateValue).toLocaleDateString('en-US', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
    });
}

function formatTime(dateValue) {
    if (!dateValue) return '';
    return new Date(dateValue).toLocaleTimeString('en-US', {
        hour: '2-digit', minute: '2-digit'
    });
}

/**
 * Sends the booking confirmation email for one order (one or more tickets),
 * with each boarding pass attached as a PDF. Never throws: it logs and
 * resolves on any failure so a booking is never blocked because of email.
 *
 * @param {object[]} tickets - rows from loadTickets() in server.js
 * @param {string} toAddress - the account e-mail
 * @param {{filename: string, content: Buffer}[]} pdfs - boarding passes
 */
async function sendBookingConfirmationEmail(tickets, toAddress, pdfs = []) {
    const list = Array.isArray(tickets) ? tickets : [tickets];
    if (list.length === 0) return;
    const ids = list.map((t) => `#${t.BookingID}`).join(', ');

    if (!isConfigured) {
        console.log(`ℹ️  Skipping confirmation email for booking ${ids} (email not configured).`);
        return;
    }
    const to = toAddress || list[0].Email;
    if (!to) {
        console.warn(`⚠️  Booking ${ids} has no email on file — skipping confirmation email.`);
        return;
    }

    const fromAddress = process.env.SMTP_FROM || process.env.SMTP_USER;
    const total = list.reduce((sum, t) => sum + Number(t.Total_Amount), 0);
    const row = (label, value) => `
        <tr>
            <td style="padding: 5px 0; color: #64748b;">${label}</td>
            <td style="padding: 5px 0; text-align: right; font-weight: 600;">${value}</td>
        </tr>`;

    const blocks = list.map((t) => `
        <div style="border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 18px; margin: 14px 0;">
            <div style="font-size: 20px; font-weight: 800; color: #1e3a8a;">${esc(t.Origin)} &rarr; ${esc(t.Destination)}</div>
            <div style="color: #64748b; font-size: 13px; margin-bottom: 8px;">${esc(t.OriginCity || '')} to ${esc(t.DestCity || '')}</div>
            <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                ${row('Passenger', `${esc(t.Fname)} ${esc(t.Lname)}`)}
                ${row('Flight', esc(t.Flight_Number))}
                ${row('Date', formatDate(t.Flight_Date))}
                ${row('Departure', formatTime(t.Departure_Time))}
                ${row('Seat', `${esc(t.Seat_Number || 'N/A')} (${esc(t.Type_Name)})`)}
                ${Number(t.Baggage_Kg) > 0 ? row('Extra baggage', `+${esc(t.Baggage_Kg)} kg`) : ''}
                ${t.Meal && t.Meal !== 'Standard' ? row('Meal', esc(t.Meal)) : ''}
                ${row('Booking number', `#${esc(t.BookingID)}`)}
            </table>
        </div>`).join('');

    const html = `
        <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 580px; margin: 0 auto; color: #0f172a;">
            <div style="background: linear-gradient(135deg, #2563eb 0%, #1e3a8a 100%); padding: 26px 30px; border-radius: 12px 12px 0 0;">
                <h1 style="color: white; margin: 0; font-size: 22px;">Booking confirmed</h1>
            </div>
            <div style="border: 1px solid #e2e8f0; border-top: none; padding: 24px 30px; border-radius: 0 0 12px 12px;">
                <p>Hi ${esc(list[0].Fname)},</p>
                <p>Your booking is confirmed${list.length > 1 ? ` (${list.length} tickets)` : ''}. ${pdfs.length ? 'Your boarding pass is attached as a PDF.' : ''}</p>
                ${blocks}
                <p style="text-align: right; font-size: 16px; margin: 6px 0 18px;">
                    Total paid: <strong style="color: #2563eb; font-size: 20px;">$${total.toFixed(2)}</strong>
                </p>
                <p style="color: #64748b; font-size: 13px;">
                    This is a demo confirmation from the AeroBooker project. No real payment was processed.
                </p>
                <p>Thanks for booking with AeroBooker!</p>
            </div>
        </div>
    `;

    try {
        await transporter.sendMail({
            from: `"AeroBooker" <${fromAddress}>`,
            to,
            subject: `Booking confirmed: ${list.map((t) => `${t.Origin}-${t.Destination}`).join(', ')} (${ids})`,
            html,
            attachments: pdfs.map((p) => ({ filename: p.filename, content: p.content, contentType: 'application/pdf' }))
        });
        console.log(`✅ Confirmation email sent to ${to} for booking ${ids}`);
    } catch (error) {
        // Deliberately swallowed: a failed email should never fail the booking.
        console.error(`⚠️  Failed to send confirmation email for booking ${ids}:`, error.message);
    }
}

/**
 * Sends a password reset email with a link containing the raw reset token.
 * Never throws — logs and resolves on any failure, same as the booking
 * confirmation email, so a mail server issue never blocks the API response
 * (the forgot-password endpoint already responds before this is called).
 *
 * @param {object} user - { Fname, Email }
 * @param {string} resetLink - full URL the user clicks to reset their password
 */
async function sendPasswordResetEmail(user, resetLink) {
    if (!isConfigured) {
        console.log(`ℹ️  Skipping password reset email to ${user.Email} (email not configured).`);
        return;
    }

    const fromAddress = process.env.SMTP_FROM || process.env.SMTP_USER;

    const html = `
        <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #2d3748;">
            <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 28px 32px; border-radius: 12px 12px 0 0;">
                <h1 style="color: white; margin: 0; font-size: 22px;">🔑 Reset Your Password</h1>
            </div>
            <div style="border: 1px solid #e2e8f0; border-top: none; padding: 28px 32px; border-radius: 0 0 12px 12px;">
                <p>Hi ${esc(user.Fname)},</p>
                <p>We received a request to reset your AeroBooker password. Click the button below to choose a new one. This link expires in 1 hour.</p>

                <div style="text-align: center; margin: 28px 0;">
                    <a href="${resetLink}" style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-weight: 600; display: inline-block;">
                        Reset Password
                    </a>
                </div>

                <p style="color: #718096; font-size: 13px;">
                    If you didn't request this, you can safely ignore this email — your password won't change.
                </p>
                <p style="color: #718096; font-size: 13px;">
                    If the button doesn't work, copy and paste this link into your browser:<br>
                    <span style="word-break: break-all;">${resetLink}</span>
                </p>
            </div>
        </div>
    `;

    try {
        await transporter.sendMail({
            from: `"AeroBooker" <${fromAddress}>`,
            to: user.Email,
            subject: 'Reset Your AeroBooker Password',
            html
        });
        console.log(`✅ Password reset email sent to ${user.Email}`);
    } catch (error) {
        console.error(`⚠️  Failed to send password reset email to ${user.Email}:`, error.message);
    }
}

/**
 * Sends a welcome / sign-up confirmation email. Never throws.
 * @param {object} user - { Fname, Email }
 */
async function sendWelcomeEmail(user) {
    if (!isConfigured) {
        console.log(`ℹ️  Skipping welcome email to ${user.Email} (email not configured).`);
        return;
    }

    const fromAddress = process.env.SMTP_FROM || process.env.SMTP_USER;
    const loginUrl = `${process.env.FRONTEND_URL}/Login/login.html`;

    const html = `
        <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #2d3748;">
            <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 28px 32px; border-radius: 12px 12px 0 0;">
                <h1 style="color: white; margin: 0; font-size: 22px;">✈️ Welcome to AeroBooker</h1>
            </div>
            <div style="border: 1px solid #e2e8f0; border-top: none; padding: 28px 32px; border-radius: 0 0 12px 12px;">
                <p>Hi ${esc(user.Fname)},</p>
                <p>Your AeroBooker account has been created successfully. You can now search flights, choose your seat and manage your bookings.</p>
                <div style="text-align: center; margin: 28px 0;">
                    <a href="${esc(loginUrl)}" style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-weight: 600; display: inline-block;">
                        Log in
                    </a>
                </div>
                <p style="color: #718096; font-size: 13px;">If you didn't create this account, you can ignore this email.</p>
            </div>
        </div>
    `;

    try {
        await transporter.sendMail({
            from: `"AeroBooker" <${fromAddress}>`,
            to: user.Email,
            subject: "Welcome to AeroBooker",
            html
        });
        console.log(`✅ Welcome email sent to ${user.Email}`);
    } catch (error) {
        console.error(`⚠️  Failed to send welcome email to ${user.Email}:`, error.message);
    }
}

/**
 * Forwards a Contact Us message to the site owner (Reply-To = the visitor)
 * and sends the visitor an acknowledgement copy.
 * Resolves true if the message to the owner was sent, false otherwise.
 *
 * @param {{name:string,email:string,subject:string,message:string}} msg
 */
async function sendContactMessage(msg) {
    if (!isConfigured) {
        console.warn("⚠️  Contact message not sent: email is not configured.");
        return false;
    }

    const fromAddress = process.env.SMTP_FROM || process.env.SMTP_USER;
    const ownerAddress = process.env.CONTACT_TO || fromAddress;

    try {
        await transporter.sendMail({
            from: `"AeroBooker Contact Form" <${fromAddress}>`,
            to: ownerAddress,
            replyTo: `"${msg.name.replace(/["\r\n]/g, "")}" <${msg.email}>`,
            subject: `[Contact] ${msg.subject.replace(/[\r\n]/g, " ")}`,
            html: `
                <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 560px; color: #2d3748;">
                    <h2>New message from the Contact Us form</h2>
                    <p><strong>From:</strong> ${esc(msg.name)} &lt;${esc(msg.email)}&gt;</p>
                    <p><strong>Subject:</strong> ${esc(msg.subject)}</p>
                    <hr>
                    <p style="white-space: pre-wrap;">${esc(msg.message)}</p>
                </div>`
        });
    } catch (error) {
        console.error("⚠️  Failed to send contact message:", error.message);
        return false;
    }

    // Acknowledgement to the visitor — best effort, never fails the request.
    try {
        await transporter.sendMail({
            from: `"AeroBooker" <${fromAddress}>`,
            to: msg.email,
            subject: "We received your message",
            html: `
                <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 560px; color: #2d3748;">
                    <p>Hi ${esc(msg.name)},</p>
                    <p>Thanks for contacting AeroBooker — we received your message and will get back to you soon.</p>
                    <p style="color: #718096; font-size: 13px;">Your message:<br><em style="white-space: pre-wrap;">${esc(msg.message)}</em></p>
                </div>`
        });
    } catch (error) {
        console.error("⚠️  Failed to send contact acknowledgement:", error.message);
    }
    return true;
}

/**
 * Sends the "verify your email" message containing the one-time link.
 * Resolves true if the email was handed to the SMTP server, false otherwise.
 * @param {object} user - { Fname, Email }
 * @param {string} verifyLink - full URL the user clicks to confirm the address
 */
async function sendVerificationEmail(user, verifyLink) {
    if (!isConfigured) return false;

    const fromAddress = process.env.SMTP_FROM || process.env.SMTP_USER;
    const html = `
        <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #2d3748;">
            <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 28px 32px; border-radius: 12px 12px 0 0;">
                <h1 style="color: white; margin: 0; font-size: 22px;">✉️ Confirm your email</h1>
            </div>
            <div style="border: 1px solid #e2e8f0; border-top: none; padding: 28px 32px; border-radius: 0 0 12px 12px;">
                <p>Hi ${esc(user.Fname)},</p>
                <p>Thanks for signing up to AeroBooker. Please confirm that this is your email address. The link expires in 24 hours.</p>
                <div style="text-align: center; margin: 28px 0;">
                    <a href="${esc(verifyLink)}" style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-weight: 600; display: inline-block;">
                        Verify my email
                    </a>
                </div>
                <p style="color: #718096; font-size: 13px;">If the button doesn't work, copy this link into your browser:<br><span style="word-break: break-all;">${esc(verifyLink)}</span></p>
                <p style="color: #718096; font-size: 13px;">If you didn't create an account, you can ignore this email.</p>
            </div>
        </div>`;

    try {
        await transporter.sendMail({
            from: `"AeroBooker" <${fromAddress}>`,
            to: user.Email,
            subject: "Confirm your AeroBooker email",
            html
        });
        console.log(`✅ Verification email sent to ${user.Email}`);
        return true;
    } catch (error) {
        console.error(`⚠️  Failed to send verification email to ${user.Email}:`, error.message);
        return false;
    }
}

// ---------------------------------------------------------------------------
// Trip reminder and flight-change notices
// ---------------------------------------------------------------------------
function ticketBlocks(list) {
    const row = (label, value) => `<tr><td style="padding:4px 0;color:#64748b;">${label}</td><td style="padding:4px 0;text-align:right;font-weight:600;">${value}</td></tr>`;
    return list.map((t) => `
        <div style="border:1px solid #e2e8f0;border-radius:10px;padding:12px 16px;margin:12px 0;">
            <div style="font-size:18px;font-weight:800;color:#1e3a8a;">${esc(t.Origin)} &rarr; ${esc(t.Destination)}</div>
            <table style="width:100%;border-collapse:collapse;font-size:14px;margin-top:6px;">
                ${row('Passenger', `${esc(t.Fname)} ${esc(t.Lname)}`)}
                ${row('Flight', esc(t.Flight_Number))}
                ${row('Date', formatDate(t.Flight_Date))}
                ${row('Departure', formatTime(t.Departure_Time))}
                ${row('Seat', esc(t.Seat_Number || 'N/A'))}
            </table>
        </div>`).join('');
}

function shell(title, color, inner) {
    return `
        <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:580px;margin:0 auto;color:#0f172a;">
            <div style="background:${color};padding:24px 30px;border-radius:12px 12px 0 0;">
                <h1 style="color:white;margin:0;font-size:21px;">${title}</h1>
            </div>
            <div style="border:1px solid #e2e8f0;border-top:none;padding:22px 30px;border-radius:0 0 12px 12px;">${inner}
                <p style="color:#64748b;font-size:12px;margin-top:20px;">AeroBooker demo project.</p>
            </div>
        </div>`;
}

async function sendMail(to, subject, html, label) {
    if (!isConfigured) { console.log(`ℹ️  Skipping ${label} to ${to} (email not configured).`); return false; }
    const fromAddress = process.env.SMTP_FROM || process.env.SMTP_USER;
    try {
        await transporter.sendMail({ from: `"AeroBooker" <${fromAddress}>`, to, subject, html });
        console.log(`✅ ${label} sent to ${to}`);
        return true;
    } catch (error) {
        console.error(`⚠️  Failed to send ${label} to ${to}:`, error.message);
        return false;
    }
}

/** "Your flight leaves soon": sent about 24 hours before departure. Resolves true if it was sent. */
async function sendReminderEmail(tickets, to, ticketUrl) {
    const list = Array.isArray(tickets) ? tickets : [tickets];
    if (list.length === 0 || !to) return false;
    const soonest = list[0];
    const hours = Math.max(1, Math.round((new Date(soonest.Departure_Time) - Date.now()) / 3600000));
    const inner = `
        <p>Hi ${esc(soonest.Fname)},</p>
        <p>Your flight leaves in about <strong>${hours} hour${hours === 1 ? '' : 's'}</strong>. Online check-in is open now and closes an hour before departure.</p>
        ${ticketBlocks(list)}
        ${ticketUrl ? `<p style="text-align:center;margin:22px 0;"><a href="${esc(ticketUrl)}" style="background:#2563eb;color:white;text-decoration:none;padding:12px 26px;border-radius:8px;font-weight:600;display:inline-block;">Check in and get your boarding pass</a></p>` : ''}
        <p style="color:#475569;font-size:14px;">Bring your passport. Boarding starts 45 minutes before departure.</p>`;
    return sendMail(to, `Reminder: ${soonest.Origin} to ${soonest.Destination} ${soonest.Flight_Number} leaves soon`,
        shell('Your trip is coming up', 'linear-gradient(135deg,#2563eb 0%,#1e3a8a 100%)', inner), 'trip reminder');
}

/**
 * Tells passengers their flight changed.
 * @param {'cancelled'|'rescheduled'} change
 * @param {{ oldDeparture?: Date|string, newDeparture?: Date|string }} details
 */
async function sendFlightChangeEmail(tickets, to, change, details = {}) {
    const list = Array.isArray(tickets) ? tickets : [tickets];
    if (list.length === 0 || !to) return false;
    const f = list[0];
    let title, color, message;
    if (change === 'cancelled') {
        title = 'Your flight was cancelled';
        color = 'linear-gradient(135deg,#dc2626 0%,#7f1d1d 100%)';
        message = `<p>We are sorry: flight <strong>${esc(f.Flight_Number)}</strong> (${esc(f.Origin)} &rarr; ${esc(f.Destination)}) has been cancelled. Your booking was cancelled and your payment will be refunded. You can book another flight any time.</p>`;
    } else {
        title = 'Your flight time changed';
        color = 'linear-gradient(135deg,#d97706 0%,#92400e 100%)';
        message = `<p>The schedule of flight <strong>${esc(f.Flight_Number)}</strong> (${esc(f.Origin)} &rarr; ${esc(f.Destination)}) has changed.</p>
            <p>${details.oldDeparture ? `Was: <s>${formatDate(details.oldDeparture)}, ${formatTime(details.oldDeparture)}</s><br>` : ''}
            Now: <strong>${formatDate(details.newDeparture || f.Departure_Time)}, ${formatTime(details.newDeparture || f.Departure_Time)}</strong></p>
            <p>Your seat and booking stay the same. If the new time does not suit you, you can change or cancel the booking from My Bookings.</p>`;
    }
    const inner = `<p>Hi ${esc(f.Fname)},</p>${message}${ticketBlocks(list)}`;
    return sendMail(to, change === 'cancelled' ? `Flight ${f.Flight_Number} cancelled` : `Flight ${f.Flight_Number}: new departure time`,
        shell(title, color, inner), `flight ${change} notice`);
}

/** "A seat opened up": sent to the person who has waited longest. */
async function sendWaitlistEmail(w, to, bookUrl) {
    const inner = `
        <p>Good news: a <strong>${esc(w.Type_Name)}</strong> seat is now free on flight <strong>${esc(w.Flight_Number)}</strong>
        (${esc(w.Origin)} &rarr; ${esc(w.Destination)}, ${formatDate(w.Departure_Time)} at ${formatTime(w.Departure_Time)}).</p>
        <p>Seats go to whoever books first, so don't wait too long.</p>
        ${bookUrl ? `<p style="text-align:center;margin:22px 0;"><a href="${esc(bookUrl)}" style="background:#2563eb;color:white;text-decoration:none;padding:12px 26px;border-radius:8px;font-weight:600;display:inline-block;">Book this seat</a></p>` : ''}`;
    return sendMail(to, `A seat opened up on ${w.Flight_Number}`,
        shell('A seat is available', 'linear-gradient(135deg,#16a34a 0%,#14532d 100%)', inner), 'waitlist notice');
}

const isEmailConfigured = () => isConfigured;

module.exports = { sendWaitlistEmail, sendReminderEmail, sendFlightChangeEmail, sendBookingConfirmationEmail, sendPasswordResetEmail, sendWelcomeEmail, sendContactMessage, sendVerificationEmail, isEmailConfigured };
