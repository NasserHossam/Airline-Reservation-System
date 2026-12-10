// Login/auth.js – small helpers shared by the login, sign-up, forgot / reset
// password pages: show / hide password buttons, a password strength hint, and
// the pause button for the brand-panel video.

(function () {
    'use strict';

    var EYE = '<svg class="icon-eye" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>' +
        '<svg class="icon-eye-off" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.9 17.9A10.5 10.5 0 0 1 12 19c-6.4 0-10-7-10-7a18 18 0 0 1 4.1-5M9.9 5.2A9.7 9.7 0 0 1 12 5c6.4 0 10 7 10 7a18 18 0 0 1-2.2 3.2M3 3l18 18M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

    // ----- Show / hide password -----
    function addPasswordToggles() {
        document.querySelectorAll('input[type="password"]').forEach(function (input) {
            var wrap = document.createElement('div');
            wrap.className = 'password-field';
            input.parentNode.insertBefore(wrap, input);
            wrap.appendChild(input);

            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'password-toggle';
            btn.setAttribute('aria-label', 'Show password');
            btn.innerHTML = EYE;
            btn.addEventListener('click', function () {
                var show = input.type === 'password';
                input.type = show ? 'text' : 'password';
                btn.classList.toggle('shown', show);
                btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
            });
            wrap.appendChild(btn);
        });
    }

    // ----- Password strength (only where an element asks for it) -----
    function scorePassword(pw) {
        var score = 0;
        if (pw.length >= 8) score++;
        if (pw.length >= 12) score++;
        if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
        if (/\d/.test(pw)) score++;
        if (/[^A-Za-z0-9]/.test(pw)) score++;
        return Math.min(score, 4);
    }

    function addStrengthMeters() {
        document.querySelectorAll('input[data-strength]').forEach(function (input) {
            var holder = input.closest('.input-group') || input.parentNode;
            var meter = document.createElement('div');
            meter.className = 'strength';
            meter.innerHTML = '<div class="strength-bar"><div class="strength-fill"></div></div><div class="strength-text">At least 8 characters</div>';
            holder.appendChild(meter);

            var fill = meter.querySelector('.strength-fill');
            var text = meter.querySelector('.strength-text');
            var levels = [
                { w: '10%', c: '#ef4444', t: 'Too short: use at least 8 characters' },
                { w: '35%', c: '#f97316', t: 'Weak' },
                { w: '60%', c: '#eab308', t: 'Fair' },
                { w: '80%', c: '#22c55e', t: 'Good' },
                { w: '100%', c: '#16a34a', t: 'Strong' }
            ];

            input.addEventListener('input', function () {
                if (!input.value) {
                    fill.style.width = '0';
                    text.textContent = 'At least 8 characters';
                    return;
                }
                var lvl = input.value.length < 8 ? levels[0] : levels[Math.max(1, scorePassword(input.value))];
                fill.style.width = lvl.w;
                fill.style.background = lvl.c;
                text.textContent = lvl.t;
            });
        });
    }

    // ----- Brand panel video: respects reduced motion, has a pause button -----
    function setupVideo() {
        var video = document.querySelector('.auth-video');
        var toggle = document.getElementById('videoToggle');
        if (!video) return;

        function setPlaying(playing) {
            if (!toggle) return;
            toggle.classList.toggle('paused', !playing);
            toggle.setAttribute('aria-label', playing ? 'Pause background video' : 'Play background video');
        }

        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            setPlaying(false);
        } else {
            var p = video.play();
            if (p && p.then) p.then(function () { setPlaying(true); }).catch(function () { setPlaying(false); });
        }

        if (toggle) {
            toggle.addEventListener('click', function () {
                if (video.paused) { video.play(); setPlaying(true); }
                else { video.pause(); setPlaying(false); }
            });
        }
    }

    function init() {
        addPasswordToggles();
        addStrengthMeters();
        setupVideo();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
