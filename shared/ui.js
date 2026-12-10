// shared/ui.js
//
// Small UI helpers loaded in <head> on every page (after theme.css):
//   - dark / light theme (saved in this browser, follows the OS by default)
//   - toast notifications; window.alert() is replaced by toasts
//   - a theme toggle button and a mobile menu button injected into the navbar
//
// Usage from page code:  toast('Saved', 'success')   // 'success' | 'error' | 'info'

(function () {
    'use strict';

    var THEME_KEY = 'aerobooker-theme';
    var PENDING_KEY = 'aerobooker-pending-toasts';

    // ---------- Theme ----------
    // Pages call localStorage.clear() on login/logout; keep the theme choice.
    var nativeClear = Storage.prototype.clear;
    Storage.prototype.clear = function () {
        if (this === window.localStorage) {
            var theme = this.getItem(THEME_KEY);
            nativeClear.call(this);
            if (theme) this.setItem(THEME_KEY, theme);
        } else {
            nativeClear.call(this);
        }
    };

    function preferredTheme() {
        var saved = localStorage.getItem(THEME_KEY);
        if (saved === 'dark' || saved === 'light') return saved;
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }

    function applyTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
    }

    // Applied immediately (script is in <head>) so there is no light flash.
    applyTheme(preferredTheme());

    function toggleTheme() {
        var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        localStorage.setItem(THEME_KEY, next);
        applyTheme(next);
    }

    var ICONS = {
        moon: '<svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
        sun: '<svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
        menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>',
        success: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M8 12.5l2.7 2.7L16 9.5"/></svg>',
        error: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 7.5v5.5M12 16.5h.01"/></svg>',
        info: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 11v5.5M12 7.5h.01"/></svg>'
    };

    function themeToggleButton(extraClass) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'theme-toggle' + (extraClass ? ' ' + extraClass : '');
        btn.setAttribute('aria-label', 'Switch between light and dark mode');
        btn.title = 'Light / dark mode';
        btn.innerHTML = ICONS.moon + ICONS.sun;
        btn.addEventListener('click', toggleTheme);
        return btn;
    }

    // ---------- Toasts ----------
    var DEFAULT_MS = 5000;

    function toastRoot() {
        var root = document.getElementById('toast-root');
        if (!root) {
            root = document.createElement('div');
            root.id = 'toast-root';
            root.setAttribute('aria-live', 'polite');
            root.setAttribute('role', 'status');
            document.body.appendChild(root);
        }
        return root;
    }

    function removeToast(el) {
        if (!el || !el.parentNode) return;
        el.classList.add('leaving');
        setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 200);
    }

    function showToast(message, type, ms) {
        type = type === 'success' || type === 'error' ? type : 'info';
        ms = ms || DEFAULT_MS;

        var el = document.createElement('div');
        el.className = 'toast ' + type;
        el.innerHTML = ICONS[type] + '<div class="toast-msg"></div><button type="button" class="toast-close" aria-label="Dismiss">&times;</button>';
        el.querySelector('.toast-msg').textContent = String(message);
        el.querySelector('.toast-close').addEventListener('click', function () { removeToast(el); });

        toastRoot().appendChild(el);
        var timer = setTimeout(function () { removeToast(el); }, ms);
        el.addEventListener('mouseenter', function () { clearTimeout(timer); });
        el.addEventListener('mouseleave', function () { timer = setTimeout(function () { removeToast(el); }, 2000); });
        return el;
    }

    // Toasts that are still showing when the page navigates (e.g. "Account
    // created" right before a redirect) are shown again on the next page.
    function rememberToast(message, type, ms) {
        try {
            var list = JSON.parse(sessionStorage.getItem(PENDING_KEY) || '[]');
            list.push({ m: String(message), t: type, until: Date.now() + ms });
            sessionStorage.setItem(PENDING_KEY, JSON.stringify(list.slice(-5)));
        } catch (e) { /* storage unavailable: skip */ }
    }

    function replayPendingToasts() {
        try {
            var list = JSON.parse(sessionStorage.getItem(PENDING_KEY) || '[]');
            sessionStorage.removeItem(PENDING_KEY);
            list.forEach(function (item) {
                var left = item.until - Date.now();
                if (left > 800) showToast(item.m, item.t, left);
            });
        } catch (e) { /* ignore */ }
    }

    function guessType(message) {
        var text = String(message);
        if (/fail|error|invalid|incorrect|expired|do not match|not match|cannot|can't|could not|couldn't|unable|forbidden|denied|too many|already|wrong|please (enter|select|choose|fill|check|use|log|make)|required|missing|no seat|not available/i.test(text)) return 'error';
        if (/success|sent|verified|created|updated|changed|saved|confirmed|thank|cancelled|booked|logged in/i.test(text)) return 'success';
        return 'info';
    }

    window.toast = function (message, type, ms) {
        return showToast(message, type, ms);
    };

    // ---------- Confirm dialog (replaces window.confirm) ----------
    // const ok = await confirmDialog('Delete this flight?', { title: 'Delete flight', confirmText: 'Delete', danger: true });
    window.confirmDialog = function (message, opts) {
        opts = opts || {};
        return new Promise(function (resolve) {
            var previous = document.activeElement;
            var overlay = document.createElement('div');
            overlay.className = 'dialog-overlay';
            var box = document.createElement('div');
            box.className = 'dialog-box';
            box.setAttribute('role', 'alertdialog');
            box.setAttribute('aria-modal', 'true');

            var title = document.createElement('h2');
            title.textContent = opts.title || 'Are you sure?';
            title.id = 'dialogTitle';
            box.setAttribute('aria-labelledby', 'dialogTitle');
            var text = document.createElement('p');
            text.textContent = message;

            var actions = document.createElement('div');
            actions.className = 'dialog-actions';
            var cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.className = 'dialog-btn dialog-cancel';
            cancel.textContent = opts.cancelText || 'Cancel';
            var ok = document.createElement('button');
            ok.type = 'button';
            ok.className = 'dialog-btn dialog-ok' + (opts.danger ? ' danger' : '');
            ok.textContent = opts.confirmText || 'Confirm';
            actions.appendChild(cancel);
            actions.appendChild(ok);
            box.appendChild(title);
            box.appendChild(text);
            box.appendChild(actions);
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            requestAnimationFrame(function () { overlay.classList.add('show'); });
            (opts.danger ? cancel : ok).focus();

            function close(result) {
                document.removeEventListener('keydown', onKey, true);
                overlay.classList.remove('show');
                setTimeout(function () { overlay.remove(); }, 150);
                if (previous && previous.focus) previous.focus();
                resolve(result);
            }
            function onKey(e) {
                if (e.key === 'Escape') { e.preventDefault(); close(false); }
                if (e.key === 'Tab') {
                    // keep focus inside the dialog
                    e.preventDefault();
                    (document.activeElement === ok ? cancel : ok).focus();
                }
            }
            document.addEventListener('keydown', onKey, true);
            cancel.addEventListener('click', function () { close(false); });
            ok.addEventListener('click', function () { close(true); });
            overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) close(false); });
        });
    };

    window.nativeAlert = window.alert.bind(window);
    window.alert = function (message) {
        var type = guessType(message);
        showToast(message, type, DEFAULT_MS);
        rememberToast(message, type, DEFAULT_MS);
    };

    // ---------- Navbar additions ----------
    function enhanceNavbar() {
        var navbar = document.querySelector('.navbar');

        if (!navbar) {
            // No navbar: float the toggle in a corner. Pages with a card header
            // (seat, passenger, payment, ticket) use the bottom corner so it never
            // covers their back button.
            var hasHeader = !!document.querySelector('.container > .header');
            document.body.appendChild(themeToggleButton(hasHeader ? 'floating fab' : 'floating'));
            return;
        }

        var right = navbar.querySelector('.nav-right');
        if (right) right.insertBefore(themeToggleButton(), right.firstChild);

        var container = navbar.querySelector('.nav-container');
        if (container && navbar.querySelector('.nav-menu')) {
            var burger = document.createElement('button');
            burger.type = 'button';
            burger.className = 'nav-toggle';
            burger.setAttribute('aria-label', 'Open menu');
            burger.setAttribute('aria-expanded', 'false');
            burger.innerHTML = ICONS.menu;
            burger.addEventListener('click', function () {
                var open = navbar.classList.toggle('nav-open');
                burger.setAttribute('aria-expanded', String(open));
            });
            container.appendChild(burger);
        }
    }

    // ---------- Booking progress stepper ----------
    // One stepper for the whole booking flow, injected under the navbar.
    var BOOKING_STEPS = [
        { label: 'Search', path: '/booking/booking.html' },
        { label: 'Seat', path: '/my-booking/seat-selection.html' },
        { label: 'Passenger', path: '/passenger/passenger.html' },
        { label: 'Payment', path: '/payment/payment.html' },
        { label: 'Ticket', path: '/ticket/ticket.html' }
    ];

    function addStepper() {
        // Pages with a navbar get the stepper under it; the booking-flow pages
        // (passenger, payment, ticket, seat) have a card header instead.
        var navbar = document.querySelector('.navbar') || document.querySelector('.container > .header');
        if (!navbar) return;

        var here = window.location.pathname.toLowerCase();
        var current = -1;
        BOOKING_STEPS.forEach(function (step, i) {
            if (here.slice(-step.path.length) === step.path) current = i;
        });
        if (current === -1) return;

        var nav = document.createElement('nav');
        nav.className = 'stepper';
        nav.setAttribute('aria-label', 'Booking progress');

        var list = document.createElement('ol');
        BOOKING_STEPS.forEach(function (step, i) {
            var li = document.createElement('li');
            li.className = i < current ? 'done' : i === current ? 'current' : '';
            if (i === current) li.setAttribute('aria-current', 'step');

            var dot = document.createElement('span');
            dot.className = 'step-dot';
            dot.textContent = i < current ? '✓' : String(i + 1);
            var label = document.createElement('span');
            label.className = 'step-label';
            label.textContent = step.label;

            li.appendChild(dot);
            li.appendChild(label);
            list.appendChild(li);
        });
        nav.appendChild(list);
        navbar.insertAdjacentElement('afterend', nav);
    }

    function init() {
        enhanceNavbar();
        addStepper();
        replayPendingToasts();
    }

    // ---- Expired sessions ----
    // Login lasts a couple of hours. When the API says the token is no longer valid, tell the
    // user, clear the saved login and send them to the login page, which brings them back here.
    const nativeFetch = window.fetch.bind(window);
    let leaving = false;
    window.fetch = async function (input, init) {
        const response = await nativeFetch(input, init);
        try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const isApi = typeof API_BASE_URL !== 'undefined' && url.indexOf(API_BASE_URL) === 0;
            const hadToken = !!(init && init.headers && JSON.stringify(init.headers).indexOf('Bearer') !== -1);
            if (isApi && hadToken && !leaving && (response.status === 401 || response.status === 403)) {
                const body = await response.clone().json().catch(() => null);
                if (body && /invalid or expired token|access token is required/i.test(body.message || '')) {
                    leaving = true;
                    ['token', 'user'].forEach((k) => localStorage.removeItem(k));
                    if (window.toast) window.toast('Your session expired. Please log in again.', 'info');
                    const here = location.pathname.replace(/^\//, '') + location.search;
                    const next = /^[A-Za-z-]+\/[A-Za-z-]+\.html(\?[\w%&=.+-]*)?$/.test(here) ? '?next=' + encodeURIComponent(here) : '';
                    setTimeout(() => { location.href = '../Login/login.html' + next; }, 1600);
                }
            }
        } catch (e) { /* never break the original request */ }
        return response;
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
