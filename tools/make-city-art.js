// Generates the destination illustrations used on the landing page route cards.
//   node tools/make-city-art.js   -> writes img/<iata>.svg
// To use a real photo instead, drop img/<iata>.jpg next to these files: the
// landing page prefers the .jpg when it exists.
const fs = require('fs');
const path = require('path');

const W = 640, H = 400;
const out = path.join(__dirname, '..', 'img');
fs.mkdirSync(out, { recursive: true });

// small deterministic random so the art is identical on every run
function rng(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }

function sky(id, top, mid, bottom) {
    return `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${top}"/><stop offset="0.6" stop-color="${mid}"/><stop offset="1" stop-color="${bottom}"/>
    </linearGradient></defs><rect width="${W}" height="${H}" fill="url(#${id})"/>`;
}
function stars(seed, n, maxY) {
    const r = rng(seed); let s = '';
    for (let i = 0; i < n; i++) s += `<circle cx="${(r() * W).toFixed(0)}" cy="${(r() * maxY).toFixed(0)}" r="${(r() * 1.4 + 0.4).toFixed(1)}" fill="#fff" opacity="${(r() * 0.6 + 0.3).toFixed(2)}"/>`;
    return s;
}
function windows(x, y, w, h, color, seed, density = 0.35) {
    const r = rng(seed); let s = '';
    for (let yy = y + 8; yy < y + h - 6; yy += 11)
        for (let xx = x + 5; xx < x + w - 5; xx += 9)
            if (r() < density) s += `<rect x="${xx}" y="${yy}" width="4" height="6" fill="${color}" opacity="0.85"/>`;
    return s;
}
function sun(cx, cy, r, color) {
    return `<circle cx="${cx}" cy="${cy}" r="${r * 2.2}" fill="${color}" opacity="0.18"/><circle cx="${cx}" cy="${cy}" r="${r * 1.5}" fill="${color}" opacity="0.28"/><circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>`;
}

const cities = {
    // Cairo: pyramids at sunset
    cai() {
        return sky('g', '#7c2d12', '#f97316', '#fde68a') + sun(470, 220, 34, '#fff7d6') +
            `<polygon points="120,330 250,150 380,330" fill="#c2792b"/><polygon points="250,150 380,330 300,330" fill="#9a5a1a"/>
             <polygon points="300,330 410,190 520,330" fill="#d18a35"/><polygon points="410,190 520,330 460,330" fill="#a8671f"/>
             <polygon points="70,330 140,250 210,330" fill="#b86f26"/>
             <path d="M0 330 Q160 300 320 326 T640 316 V400 H0Z" fill="#e8b45e"/>
             <path d="M0 360 Q200 335 400 362 T640 350 V400 H0Z" fill="#d49a43"/>`;
    },
    // Dubai: Burj Khalifa and towers at dusk
    dxb() {
        return sky('g', '#1e1b4b', '#7c3aed', '#fb923c') + stars(7, 40, 150) +
            `<g fill="#0f172a">
               <rect x="90" y="250" width="38" height="150"/><rect x="140" y="215" width="44" height="185"/>
               <rect x="440" y="235" width="40" height="165"/><rect x="492" y="200" width="46" height="200"/><rect x="552" y="260" width="60" height="140"/>
               <polygon points="300,400 306,230 310,170 314,120 318,60 320,22 322,60 326,120 330,170 334,230 340,400"/>
               <rect x="284" y="300" width="72" height="100"/>
             </g>
             <g fill="#fbbf24" opacity="0.8">${windows(90, 250, 38, 150, '#fde68a', 3)}${windows(140, 215, 44, 185, '#fde68a', 4)}${windows(492, 200, 46, 200, '#fde68a', 5)}${windows(440, 235, 40, 165, '#fde68a', 6)}</g>
             <rect y="372" width="${W}" height="28" fill="#0b1020"/>`;
    },
    // Jeddah: King Fahd fountain over the Red Sea
    jed() {
        let jets = '';
        for (let i = -4; i <= 4; i++) jets += `<path d="M320 340 Q ${320 + i * 14} ${130 - Math.abs(i) * 8} ${320 + i * 26} 340" fill="none" stroke="#e0f2fe" stroke-width="${3 - Math.abs(i) * 0.25}" opacity="0.85"/>`;
        return sky('g', '#0c4a6e', '#0ea5e9', '#bae6fd') + sun(130, 110, 26, '#fffbeb') +
            `<path d="M0 320 Q160 308 320 322 T640 316 V400 H0Z" fill="#0369a1"/>
             <path d="M0 350 Q200 336 400 352 T640 344 V400 H0Z" fill="#075985"/>
             <path d="M0 378 Q220 366 440 380 T640 372 V400 H0Z" fill="#0c4a6e"/>` + jets +
            `<g fill="#f1f5f9"><rect x="60" y="292" width="40" height="30"/><rect x="108" y="278" width="30" height="44"/><rect x="520" y="284" width="46" height="38"/><rect x="574" y="270" width="34" height="52"/></g>`;
    },
    // London: Elizabeth Tower and the Thames
    lhr() {
        return sky('g', '#1f2937', '#64748b', '#fbcfe8') +
            `<rect x="360" y="270" width="230" height="70" fill="#374151"/>
             <g fill="#4b5563"><rect x="378" y="250" width="12" height="20"/><rect x="420" y="246" width="12" height="24"/><rect x="480" y="252" width="12" height="18"/><rect x="540" y="248" width="12" height="22"/></g>
             <g fill="#fcd34d" opacity="0.7">${windows(360, 270, 230, 70, '#fde68a', 11, 0.5)}</g>
             <rect x="215" y="120" width="70" height="220" fill="#374151"/>
             <rect x="224" y="100" width="52" height="30" fill="#4b5563"/>
             <polygon points="224,100 250,28 276,100" fill="#1f2937"/><rect x="248" y="12" width="4" height="18" fill="#1f2937"/>
             <circle cx="250" cy="152" r="21" fill="#fef3c7"/><circle cx="250" cy="152" r="21" fill="none" stroke="#1f2937" stroke-width="3"/>
             <path d="M250 152 V138 M250 152 L261 158" stroke="#1f2937" stroke-width="2.4" stroke-linecap="round"/>
             <g fill="#fcd34d" opacity="0.75"><rect x="232" y="210" width="8" height="16"/><rect x="260" y="210" width="8" height="16"/><rect x="232" y="250" width="8" height="16"/><rect x="260" y="250" width="8" height="16"/></g>
             <path d="M0 340 H640 V400 H0Z" fill="#334155"/>
             <path d="M0 360 Q80 352 160 360 T320 360 T480 360 T640 360" fill="none" stroke="#94a3b8" stroke-width="2" opacity="0.6"/>
             <path d="M0 382 Q80 374 160 382 T320 382 T480 382 T640 382" fill="none" stroke="#94a3b8" stroke-width="2" opacity="0.4"/>`;
    },
    // New York: skyline with an Empire State style spire
    jfk() {
        const r = rng(21); let b = '', w = '';
        let x = 0;
        while (x < W) {
            const bw = 34 + Math.floor(r() * 36), bh = 90 + Math.floor(r() * 140), y = 360 - bh;
            b += `<rect x="${x}" y="${y}" width="${bw}" height="${bh + 40}" fill="${r() > 0.5 ? '#111827' : '#1f2937'}"/>`;
            w += windows(x, y, bw, bh, '#fde68a', 30 + x, 0.3);
            x += bw + 3;
        }
        return sky('g', '#0f172a', '#3730a3', '#f472b6') + stars(9, 36, 140) + b + `<g>${w}</g>
             <rect x="296" y="120" width="48" height="250" fill="#0b1220"/><rect x="306" y="90" width="28" height="40" fill="#0b1220"/>
             <rect x="313" y="60" width="14" height="34" fill="#0b1220"/><rect x="318" y="24" width="4" height="40" fill="#0b1220"/>
             <g>${windows(296, 120, 48, 250, '#fde68a', 77, 0.4)}</g>
             <rect y="366" width="${W}" height="34" fill="#0b1020"/>`;
    },
    // Paris: Eiffel Tower at dusk
    cdg() {
        return sky('g', '#312e81', '#be185d', '#fdba74') + stars(5, 30, 130) + sun(520, 120, 22, '#fff1f2') +
            `<g fill="#1f1d2b">
               <polygon points="320,30 332,120 308,120"/>
               <polygon points="308,120 332,120 342,200 298,200"/>
               <rect x="290" y="196" width="60" height="9"/>
               <polygon points="298,205 342,205 372,330 268,330"/>
               <rect x="262" y="326" width="116" height="10"/>
               <polygon points="262,336 378,336 400,372 240,372"/>
             </g>
             <path d="M300 330 Q320 262 340 330Z" fill="#c0568a"/>
             <path d="M296 372 Q320 296 344 372Z" fill="#d9718d" opacity="0.9"/>
             <g stroke="#3b3550" stroke-width="2" opacity="0.8"><path d="M308 120 L332 200 M332 120 L308 200 M298 205 L342 330 M342 205 L298 330"/></g>
             <rect y="372" width="${W}" height="28" fill="#1a1625"/>
             <g fill="#2b2639"><rect x="40" y="340" width="60" height="32"/><rect x="110" y="330" width="50" height="42"/><rect x="480" y="336" width="70" height="36"/><rect x="560" y="326" width="60" height="46"/></g>`;
    },
    // Alexandria: Qaitbay citadel lighthouse by the sea
    hbe() {
        return sky('g', '#0369a1', '#38bdf8', '#e0f2fe') + sun(520, 100, 28, '#fffbeb') +
            `<path d="M0 300 Q160 290 320 302 T640 296 V400 H0Z" fill="#0ea5e9"/>
             <path d="M0 336 Q200 324 400 338 T640 330 V400 H0Z" fill="#0284c7"/>
             <path d="M0 370 Q220 360 440 372 T640 366 V400 H0Z" fill="#075985"/>
             <rect x="170" y="268" width="310" height="52" fill="#e7d3a7"/>
             <g fill="#d6bd8a"><rect x="170" y="258" width="22" height="14"/><rect x="214" y="258" width="22" height="14"/><rect x="258" y="258" width="22" height="14"/><rect x="402" y="258" width="22" height="14"/><rect x="446" y="258" width="22" height="14"/></g>
             <rect x="296" y="176" width="64" height="96" fill="#efdeb8"/>
             <rect x="306" y="124" width="44" height="56" fill="#e7d3a7"/>
             <rect x="314" y="86" width="28" height="42" fill="#efdeb8"/>
             <polygon points="310,86 328,50 346,86" fill="#c9ae78"/>
             <rect x="324" y="100" width="8" height="14" fill="#7c5e2f"/><rect x="322" y="146" width="12" height="18" fill="#7c5e2f"/>
             <path d="M328 40 L560 20 M328 40 L560 70" stroke="#fffbeb" stroke-width="2" opacity="0.35"/>
             <circle cx="328" cy="42" r="6" fill="#fff7d6"/>
             <path d="M170 320 Q320 330 480 320" fill="none" stroke="#fff" stroke-width="3" opacity="0.5"/>`;
    }
};

for (const [code, draw] of Object.entries(cities)) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice">${draw()}</svg>\n`;
    fs.writeFileSync(path.join(out, code + '.svg'), svg);
    console.log('wrote img/' + code + '.svg');
}
