// shared/config.js
//
// Single source of truth for the backend API URL. Previously this was
// hardcoded as 'http://localhost:3000/api' inside 7+ separate HTML files,
// which meant deploying anywhere but localhost required editing every page.
// Now it's defined once here, and every page loads this file with:
//   <script src="../shared/config.js"></script>
//
// To point the frontend at a different backend (e.g. after deploying),
// change ONLY the line below.
// The API is on the same machine as the page, so use whatever address the page was opened with:
// 127.0.0.1 on the PC, the PC's Wi-Fi address on a phone.
const API_BASE_URL = `http://${location.hostname || 'localhost'}:3000/api`;

/**
 * Fetch wrapper that automatically attaches the JWT stored in localStorage
 * (if present) as a Bearer token, and prefixes the path with API_BASE_URL.
 *
 * Use this for any request to an endpoint protected by the backend's
 * authenticateToken middleware (profile, booking creation, etc.).
 *
 * @param {string} path - endpoint path starting with '/', e.g. '/profile/5'
 * @param {RequestInit} [options] - standard fetch options
 */
async function authFetch(path, options = {}) {
    const token = localStorage.getItem('token');
    const headers = {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
        ...(options.headers || {})
    };

    return fetch(`${API_BASE_URL}${path}`, { ...options, headers });
}

/**
 * Escapes a value for safe insertion into HTML (innerHTML templates).
 * Always wrap server-provided text (names, emails, etc.) in this before
 * putting it into a template string, so a name like "<img onerror=...>"
 * is shown as text instead of being executed.
 */
function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}
