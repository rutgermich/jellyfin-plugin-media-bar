// Renders the media bar twice in headless Chromium at the TV's resolution,
// once with the original assets and once with the lowered ones, against a
// mock Jellyfin server, and compares where every element ends up.
//
// It cannot prove the lowered build works on Chromium 63; it proves that the
// rewrites (static math, gap -> margins, dropped selectors) did not move
// anything on an engine that supports both versions.

import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import doiuse from 'doiuse';
import { chromium } from 'playwright';
import postcss from 'postcss';
import { buildAssets } from '../build.mjs';
import { TV } from '../lower-css.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const TOLERANCE_PX = 1;
const KNOWN_DIFFERENCES = [
    // `.ss-set-value` keeps its own `margin-left: auto` instead of the row gap,
    // which moves the number in a slider row by 2px.
    { key: /span\.ss-set-value\[\d+\]$/, props: ['x'] },
    // Wrapping rows carry the gap between their lines as a margin under every
    // item, so their own box is one gap taller. A negative margin keeps
    // everything after them in place, and they have no background or border.
    { key: /div\.(spec-line|misc-info|genre)\[\d+\]$/, props: ['height'] }
];

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAYAAADl5PURAAAAOklEQVR42u3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAH8GkrQAAfrUu6IAAAAASUVORK5CYII=', 'base64');

const ITEMS = [1, 2, 3, 4].map(n => ({
    Id: `item${n}`,
    Name: `Test Movie ${n}`,
    Type: n % 2 ? 'Movie' : 'Series',
    Overview: 'A long synopsis that should wrap over several lines so the plot container is exercised. '.repeat(4),
    Taglines: [`Tagline number ${n}`],
    Genres: ['Action', 'Adventure', 'Science Fiction'],
    CommunityRating: 7.4,
    CriticRating: 88,
    OfficialRating: 'PG-13',
    ProductionYear: 2020 + n,
    PremiereDate: `${2020 + n}-05-01T00:00:00Z`,
    RunTimeTicks: 72000000000,
    ChildCount: 3,
    ImageTags: { Logo: 'logo', Primary: 'primary' },
    BackdropImageTags: ['backdrop'],
    UserData: { IsFavorite: false, Played: false }
}));

function page({ css, scripts, themeCss = '' }) {
    return `<!doctype html>
<html class="layout-tv" style="font-size:${TV.rootFontSize}px"><head><meta charset="utf-8">
<style>body{margin:0;background:#101010;color:#fff;font-family:sans-serif}.hide{display:none!important}
.verticalSection{height:15rem;border-top:1px solid #333}</style>
<style>${css}</style>
<script>
window.ApiClient = {
    isLoggedIn: function () { return !window.signedOut; },
    accessToken: function () { return window.testToken || 'token'; },
    getCurrentUserId: function () { return window.testUserId || 'user1'; },
    serverAddress: function () { return location.origin; },
    serverId: function () { return 'server1'; },
    appName: function () { return 'Test'; },
    appVersion: function () { return '1'; },
    deviceName: function () { return 'Test'; },
    deviceId: function () { return 'device1'; },
    getUrl: function (name) { return location.origin + '/' + name; },
    getJSON: function () { return Promise.reject(new Error('no plugin')); }
};
var seed = 7;
Math.random = function () { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
</script>
${scripts.map(src => `<script defer src="${src}"></script>`).join('\n')}
</head><body>
<div class="skinHeader" style="position:fixed;top:0;left:0;right:0;height:4rem"><button class="emby-tab-button emby-tab-button-active" data-index="0">Home</button></div>
<div class="mainAnimatedPages skinBody"><div class="page hide"></div></div>
<div class="skinBody"><div id="indexPage" class="page homePage" style="padding-top:4rem">
<div class="tabContent pageTabContent is-active" data-index="0"><div class="sections homeSectionsContainer">
<div class="verticalSection"><button class="card" id="firstTile">Tile</button></div>
${'<div class="verticalSection"></div>'.repeat(4)}
</div></div></div></div>
<style>${themeCss}</style>
</body></html>`;
}

let flakySeen = false;

// A page with a signed-in user, for tv-tuning.js.
const TUNING_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<script>window.ApiClient = { getCurrentUserId: function () { return 'userA'; } };</script>
<link rel="stylesheet" href="mediabar/fonts/icons.css"><script src="tv-tuning.js"></script></head><body><div id="probe">probe</div></body></html>`;

// jellyfin-web's header as libraryMenu builds it, with the user button hidden
// until someone is signed in.
const HEADER_PAGE = `<!doctype html><html lang="nl" class="layout-tv"><head><meta charset="utf-8">
<style>.hide{display:none!important}</style>
<script>
window.signedOut = 0; window.shown = [];
window.ApiClient = { serverId: function () { return 'server1'; } };
window.NativeShell = {};
window.Emby = { Page: { showLocalLogin: function (id) { window.shown.push('login ' + id); } } };
// like jellyfin-web: sign out, then ask the shell to choose a server
window.Dashboard = { logout: function () {
    window.signedOut += 1;
    if (typeof window.NativeShell.selectServer === 'function') window.NativeShell.selectServer(); else window.shown.push('selectserver');
} };
</script>
<script defer src="switch-user.js"></script></head><body>
<div class="skinHeader"><div class="headerTop"><div class="headerRight">
<button class="headerSyncButton headerButton headerButtonRight hide"></button>
<button type="button" class="headerButton headerButtonRight headerSearchButton"></button>
<button class="headerButton headerButtonRight headerUserButton hide"></button>
<div class="currentTimeText hide"></div>
</div></div></div></body></html>`;
const authAttempts = [];

// The parts of jellyfin-web's sign-in page that quick-login.js works with:
// user cards that show the password form when picked, and the manual form.
const LOGIN_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<script>
window.ApiClient = {
    serverAddress: function () { return location.origin; }, serverId: function () { return 'server1'; },
    appName: function () { return 'Test'; }, appVersion: function () { return '1'; },
    deviceName: function () { return 'Test'; }, deviceId: function () { return 'device1'; }
};
window.events = [];
</script>
<script defer src="quick-login.js"></script>
<script>
document.addEventListener('DOMContentLoaded', function () {
    document.querySelector('#divUsers').addEventListener('click', function (event) {
        var content = event.target.closest('.card').querySelector('.cardContent');
        events.push('password form for ' + content.getAttribute('data-username'));
    });
    document.querySelector('.manualLoginForm').addEventListener('submit', function (event) {
        event.preventDefault();
        events.push('sign in ' + document.querySelector('#txtManualName').value + ' with "' + document.querySelector('#txtManualPassword').value + '"');
    });
});
</script></head><body><div class="page">
<div id="divUsers">
<button type="button" class="card" id="nine"><div class="cardContent" data-haspw="true" data-username="Nine" data-userid="nine"></div></button>
<button type="button" class="card" id="rutger"><div class="cardContent" data-haspw="true" data-username="Rutger" data-userid="rutger"></div></button>
</div>
<form class="manualLoginForm"><input id="txtManualName"><input id="txtManualPassword" type="password"></form>
</div></body></html>`;

function startServer(variants) {
    const server = http.createServer((request, response) => {
        const url = new URL(request.url, 'http://localhost');
        const send = (type, body, status = 200) => {
            response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
            response.end(body);
        };

        if (url.pathname === '/Users/AuthenticateByName' && request.method === 'POST') {
            let body = '';
            request.on('data', chunk => { body += chunk; });
            request.on('end', () => {
                const { Username, Pw } = JSON.parse(body || '{}');
                authAttempts.push(Username);
                // "Nine" has no password, "Rutger" has one
                if (Username === 'Nine' && Pw === '') return send('application/json', JSON.stringify({ AccessToken: 't', User: { Id: 'nine' } }));
                return send('application/json', '{}', 401);
            });
            return undefined;
        }
        if (url.pathname === '/login/') return send('text/html', LOGIN_PAGE);
        if (url.pathname === '/header/') return send('text/html', HEADER_PAGE);
        if (url.pathname === '/tuning/') return send('text/html', TUNING_PAGE);
        if (url.pathname === '/tuning/tv-tuning.js') return send('text/javascript', assets.tuning);
        if (url.pathname === '/tuning/mediabar/fonts/icons.css') return send('text/css', assets.fonts['icons.css']);
        if (url.pathname === '/tuning/mediabar/fonts/material-symbols-rounded.woff2') return send('font/woff2', assets.fonts['material-symbols-rounded.woff2']);
        if (url.pathname === '/header/switch-user.js') return send('text/javascript', assets.switchUser);
        if (url.pathname === '/login/quick-login.js') return send('text/javascript', assets.quickLogin);
        for (const [name, variant] of Object.entries(variants)) {
            if (url.pathname === `/${name}/`) return send('text/html', page(variant.page));
            for (const [file, body] of Object.entries(variant.files)) {
                if (url.pathname === `/${name}/${file}`) return send('text/javascript', body);
            }
        }
        if (/\/Images\//.test(url.pathname)) return send('image/png', PIXEL);
        if (/\/web\/avatars\/list\.txt$/.test(url.pathname)) {
            if (url.searchParams.get('userId') === 'hang') return undefined; // never answers
            return send('text/plain', '', 404);
        }
        if (/\/Views$/.test(url.pathname)) return send('application/json', JSON.stringify({ Items: [] }));
        if (/^\/Items\/?$/.test(url.pathname)) {
            // the first request of a "flaky" client is never answered
            if (/Token="dead"/.test(request.headers.authorization || '')) return undefined; // never answers
            if (/Token="flaky"/.test(request.headers.authorization || '') && !flakySeen) {
                flakySeen = true;
                return undefined;
            }
            // users with libraries of their own; "slow" answers after 3 seconds
            const own = /Token="(adult|kid|slow)"/.exec(request.headers.authorization || '');
            if (own) {
                const items = ITEMS.map(item => ({ ...item, Id: `${own[1]}-${item.Id}` }));
                setTimeout(() => send('application/json', JSON.stringify({ Items: items })), own[1] === 'slow' ? 3000 : 0);
                return undefined;
            }
            return send('application/json', JSON.stringify({ Items: ITEMS }));
        }
        return send('application/json', '{}', 404);
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Position of every element of the bar, keyed by its place in the tree.
function snapshot() {
    const key = element => {
        const parts = [];
        for (let node = element; node && node !== document.body && node.id !== 'slides-container'; node = node.parentElement) {
            const index = Array.prototype.indexOf.call(node.parentElement.children, node);
            parts.unshift(`${node.tagName.toLowerCase()}.${String(node.className.baseVal ?? node.className).split(' ')[0]}[${index}]`);
        }
        return parts.join(' > ') || '#slides-container';
    };
    const container = document.getElementById('slides-container');
    const rows = document.querySelector('.homeSectionsContainer');
    const result = { '(home rows)': rows.getBoundingClientRect().toJSON() };
    const inBar = '.slide.active, .slide.active *, .dots-container, .dots-container *, .arrow';
    const elements = [container, ...container.querySelectorAll(inBar), ...document.querySelectorAll('.ss-settings, .ss-settings *')];
    for (const element of new Set(elements)) {
        if (element.closest('svg') && element.tagName.toLowerCase() !== 'svg') continue;
        // mid-animation (slow zoom, slide timer), so their size depends on timing
        if (element.classList.contains('backdrop') || element.classList.contains('spec-progress')) continue;
        const style = getComputedStyle(element);
        result[key(element)] = Object.assign(element.getBoundingClientRect().toJSON(), {
            fontSize: parseFloat(style.fontSize),
            hidden: style.display === 'none' ? 1 : 0
        });
    }
    return result;
}

async function capture(browser, url, errors) {
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    tab.on('pageerror', error => errors.push(`${url}: ${error.message}`));
    tab.on('console', message => {
        if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) {
            errors.push(`${url}: ${message.text()}`);
        }
    });
    await tab.goto(`${url}#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.waitForTimeout(2500);
    // open the settings panel so its layout is compared too; a browser that
    // reports a mouse (hover: hover) shows the controls on hover only
    await tab.hover('#slides-container .slide.active');
    await tab.click('.ss-settings-toggle');
    await tab.waitForSelector('.ss-settings.is-open');
    await tab.waitForTimeout(700);
    const result = await tab.evaluate(snapshot);
    const screenshot = await tab.screenshot();
    await context.close();
    return { result, screenshot };
}

// Features the support data flags for Chromium 63 that the build may keep.
const ACCEPTED_CSS_FEATURES = {
    'css-overflow': 'false positive: only `overflow: hidden/auto` is used',
    'css-masks': 'works with the -webkit- prefix that Lightning CSS adds',
    'css-appearance': 'works with the -webkit- prefix that Lightning CSS adds',
    'css-backdrop-filter': 'cosmetic: panels lose their blur',
    'css-container-query-units': 'trailer sizing only; tizen-config.js turns trailers off',
    'prefers-reduced-motion': 'the media query is simply ignored',
    'extended-system-fonts': 'falls back to the next font in the stack'
};

async function unsupportedCssFeatures(css) {
    const found = new Map();
    const plugin = doiuse({
        browsers: ['chrome 63'],
        onFeatureUsage: usage => found.set(usage.feature, (found.get(usage.feature) || 0) + 1)
    });
    await postcss([plugin]).process(css, { from: undefined });
    return found;
}

const assets = await buildAssets();
const unexpected = [...await unsupportedCssFeatures(assets.css)]
    .filter(([feature]) => !(feature in ACCEPTED_CSS_FEATURES));
console.log(`css: ${unexpected.length} features Chromium 63 lacks`);
for (const [feature, count] of unexpected) console.log(`  ${feature} (${count}x)`);

const original = {
    script: fs.readFileSync(path.join(repoRoot, 'slideshowpure.js'), 'utf8'),
    css: fs.readFileSync(path.join(repoRoot, 'slideshowpure.css'), 'utf8')
};

// What a server theme does to the bar, after the rules in a real one
// (NeutralFin): the stage is stretched under the header, the round buttons get
// the system button colour and lose their margins, the page gets more padding.
const THEME_CSS = `
:root { --appBarHeight: 5rem; }
#slides-container { margin-top: calc(var(--appBarHeight) * -1); height: calc(100% + var(--appBarHeight)); top: calc(-.5 * var(--appBarHeight)); }
.detailButton.detail-button, .detailButton.detail-button:not(.btnPlay), .favorite-button { margin: 0 !important; background: buttonface !important; color: inherit !important; }
.detailButton { padding: .5em !important; }
.detailButton:not(.btnPlay) { margin: .5em !important; border-radius: 50%; padding: .6em !important; }
.btnPlay.detailButton { height: 3em; min-width: 10em; margin-right: .5em !important; }
.skinHeader { height: 5rem !important; }
#indexPage { padding-top: 6rem !important; }
` + (process.env.THEME_CSS ? fs.readFileSync(process.env.THEME_CSS, 'utf8') : '');

const server = await startServer({
    original: {
        page: { css: original.css, scripts: ['slideshowpure.js', 'tizen-config.js'] },
        files: { 'slideshowpure.js': original.script, 'tizen-config.js': assets.config }
    },
    lowered: {
        page: { css: assets.css, scripts: ['polyfills.js', 'slideshowpure.js', 'tizen-config.js'] },
        files: { 'polyfills.js': assets.polyfills, 'slideshowpure.js': assets.script, 'tizen-config.js': assets.config }
    },
    // what the TV gets: the lowered assets plus the TV-only rules, under a theme
    tv: {
        page: { css: `${assets.css}\n${assets.tvCss}`, themeCss: THEME_CSS, scripts: ['polyfills.js', 'slideshowpure.js', 'tizen-config.js'] },
        files: { 'polyfills.js': assets.polyfills, 'slideshowpure.js': assets.script, 'tizen-config.js': assets.config }
    }
});
const base = `http://127.0.0.1:${server.address().port}`;

// CHROMIUM_PATH runs the tests with another Chromium than Playwright's own.
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const errors = [];
let failures = unexpected.length;

for (const layout of ['plate', 'marquee', 'classic']) {
    const query = `?ss_layout=${layout}`;
    const before = await capture(browser, `${base}/original/${query}`, errors);
    const after = await capture(browser, `${base}/lowered/${query}`, errors);

    if (process.env.SCREENSHOT_DIR) {
        fs.writeFileSync(path.join(process.env.SCREENSHOT_DIR, `${layout}-original.png`), before.screenshot);
        fs.writeFileSync(path.join(process.env.SCREENSHOT_DIR, `${layout}-lowered.png`), after.screenshot);
    }

    const keys = new Set([...Object.keys(before.result), ...Object.keys(after.result)]);
    const differences = [];
    for (const key of keys) {
        const a = before.result[key];
        const b = after.result[key];
        if (!a || !b) {
            differences.push(`${key}: only in ${a ? 'original' : 'lowered'}`);
            continue;
        }
        if (a.hidden && b.hidden) continue;
        const moved = ['x', 'y', 'width', 'height', 'fontSize', 'hidden']
            .filter(prop => Math.abs(a[prop] - b[prop]) > TOLERANCE_PX)
            .filter(prop => !KNOWN_DIFFERENCES.some(known => known.key.test(key) && known.props.includes(prop)))
            .map(prop => `${prop} ${Math.round(a[prop] * 10) / 10} -> ${Math.round(b[prop] * 10) / 10}`);
        if (moved.length) differences.push(`${key}: ${moved.join(', ')}`);
    }

    console.log(`${layout}: ${keys.size} elements compared, ${differences.length} differ`);
    for (const difference of differences) console.log(`  ${difference}`);
    failures += differences.length;
}

// Signing in after the bar's own timeout has passed must still start it.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.addInitScript(() => { window.signedOut = true; });
    await tab.goto(`${base}/lowered/?ss_authWaitTimeoutMs=1000#/home.html`);
    await tab.waitForTimeout(2500);
    const before = await tab.evaluate(() => Boolean(document.querySelector('#slides-container .slide')));
    await tab.evaluate(() => { window.signedOut = false; });
    const started = await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 15000 })
        .then(() => true, () => false);
    console.log(`late sign-in: bar ${before ? 'started too early' : started ? 'starts after sign-in' : 'never starts'}`);
    if (before || !started) failures += 1;
    await context.close();
}

// A request the server never answers must not leave the bar loading forever.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.addInitScript(() => { window.testUserId = 'hang'; window.mediaBarRequestTimeoutMs = 1500; });
    await tab.goto(`${base}/lowered/#/home.html`);
    const started = await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 15000 })
        .then(() => true, () => false);
    console.log(`unanswered request: bar ${started ? 'starts after the timeout' : 'never starts'}`);
    if (!started) failures += 1;
    await context.close();
}

// When loading the titles times out, the bar must try again by itself.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.addInitScript(() => { window.testToken = 'flaky'; window.mediaBarRequestTimeoutMs = 1500; });
    await tab.goto(`${base}/lowered/#/home.html`);
    const started = await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 30000 })
        .then(() => true, () => false);
    const chrome = await tab.evaluate(() => document.querySelectorAll('#slides-container .arrow').length);
    console.log(`titles time out once: bar ${started ? 'loads on the retry' : 'stays empty'}, ${chrome} arrows`);
    if (!started || chrome !== 2) failures += 1;
    await context.close();
}

// Under a server theme the text must stay below the header and above the
// rows, and the buttons must stay apart and readable.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.goto(`${base}/tv/?ss_layout=marquee#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.waitForTimeout(2500);
    await tab.focus('#slides-container .slide.active .play-button');
    await tab.waitForTimeout(300);
    const found = await tab.evaluate(() => {
        const slide = document.querySelector('#slides-container .slide.active');
        const box = selector => (selector.nodeType ? selector : slide.querySelector(selector)).getBoundingClientRect();
        const content = slide.querySelector('.slide-content');
        const style = getComputedStyle(content);
        const detail = getComputedStyle(slide.querySelector('.detail-button'));
        const light = /rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?/.exec(detail.backgroundColor);
        return {
            header: box(document.querySelector('.skinHeader')).bottom,
            rows: box(document.querySelector('.homeSectionsContainer')).top,
            stageTop: box(document.getElementById('slides-container')).top,
            logoTop: box('.logo-container').top,
            buttonsBottom: box('.button-container').bottom,
            dotsBottom: box(document.querySelector('.dots-container')).bottom,
            playRight: box('.play-button').right,
            detailLeft: box('.detail-button').left,
            detailRight: box('.detail-button').right,
            favoriteLeft: box('.favorite-button').left,
            ringRoom: Math.min(parseFloat(style.paddingLeft), parseFloat(style.paddingBottom)),
            detailIsLight: Number(light[1]) + Number(light[2]) + Number(light[3]) > 380 && light[4] !== '0'
        };
    });
    if (process.env.SCREENSHOT_DIR) await tab.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, 'tv-themed.png') });
    const problems = [];
    if (Math.abs(found.stageTop) > 1) problems.push(`stage starts at ${found.stageTop}`);
    if (found.logoTop < found.header) problems.push(`logo starts at ${found.logoTop}, header ends at ${found.header}`);
    if (found.buttonsBottom > found.rows || found.dotsBottom > found.rows) problems.push(`buttons end at ${found.buttonsBottom}, dots at ${found.dotsBottom}, rows start at ${found.rows}`);
    if (found.detailLeft - found.playRight < 10 || found.favoriteLeft - found.detailRight < 10) problems.push('buttons touch');
    if (found.ringRoom < 19) problems.push(`only ${found.ringRoom}px around the buttons for the focus ring`);
    if (found.detailIsLight) problems.push('round buttons have a light background');
    console.log(`server theme: ${problems.length ? problems.join('; ') : `text between header (${Math.round(found.header)}) and rows (${Math.round(found.rows)}): ${Math.round(found.logoTop)}-${Math.round(found.buttonsBottom)}`}`);
    failures += problems.length;
    await context.close();
}

// Without trailers the bar must move on by itself, and the remote's focus
// must move along to the title that is showing.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.goto(`${base}/tv/?ss_layout=marquee&ss_shuffleInterval=2000#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.focus('#slides-container .slide.active .detail-button');
    const shown = () => tab.evaluate(() => {
        const active = document.querySelector('#slides-container .slide.active');
        const focused = document.activeElement;
        return { title: active.dataset.itemId, focusOnIt: active.contains(focused), button: focused.className };
    });
    const first = await shown();
    const moved = await tab.waitForFunction(
        title => document.querySelector('#slides-container .slide.active').dataset.itemId !== title,
        first.title, { timeout: 8000 }
    ).then(() => true, () => false);
    await tab.waitForTimeout(300);
    const second = await shown();
    // the progress line must run as a transform, not as a changing width
    const progress = await tab.evaluate(() => {
        const bar = document.querySelector('#slides-container .slide.active .spec-progress');
        const style = getComputedStyle(bar);
        const backdrop = getComputedStyle(document.querySelector('#slides-container .slide.active .backdrop'));
        return { animation: style.animationName, duration: style.animationDuration, effects: backdrop.animationName + ' ' + backdrop.filter };
    });
    if (progress.animation !== 'media-bar-progress' || progress.duration !== '2s' || progress.effects !== 'none none') {
        console.log(`  progress line: ${JSON.stringify(progress)}`);
        failures += 1;
    }
    const follows = second.focusOnIt && /detail-button/.test(second.button);
    console.log(`slideshow: ${moved ? 'moves to the next title by itself' : 'stays on the first title'}, focus ${follows ? 'follows' : 'stays behind'}`);
    if (!moved || !follows) failures += 1;
    await context.close();
}

// OK on the remote must activate the focused button.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.addInitScript(() => {
        window.activated = [];
        window.Emby = { Page: { show: url => window.activated.push('details ' + url) } };
    });
    await tab.goto(`${base}/tv/?ss_layout=marquee#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.evaluate(() => {
        window.slideshowPure.ApiUtils.playItem = id => { window.activated.push('play ' + id); return Promise.resolve(true); };
        window.slideshowPure.ApiUtils.toggleFavorite = id => { window.activated.push('favorite ' + id); return Promise.resolve(true); };
    });
    for (const name of ['play-button', 'detail-button', 'favorite-button']) {
        await tab.focus(`#slides-container .slide.active .${name}`);
        await tab.keyboard.press('Enter');
        await tab.waitForTimeout(200);
    }
    const activated = await tab.evaluate(() => window.activated);
    console.log(`OK on the buttons: ${activated.length}/3 activated ${JSON.stringify(activated)}`);
    if (activated.length !== 3) failures += 1;
    await context.close();
}

// Picking a user without a password signs in at once; a user with one gets
// the password form, and is not tried with an empty password a second time.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.goto(`${base}/login/`);
    const pick = async id => {
        await tab.click(`#${id}`);
        await tab.waitForTimeout(400);
    };
    await pick('nine');
    await pick('rutger');
    await pick('rutger');
    const events = await tab.evaluate(() => window.events);
    const expected = ['sign in Nine with ""', 'password form for Rutger', 'password form for Rutger'];
    const triedRutger = authAttempts.filter(name => name === 'Rutger').length;
    const ok = JSON.stringify(events) === JSON.stringify(expected) && triedRutger === 1;
    console.log(`quick sign-in: ${ok ? 'user without password signs in at once, others get the password form' : JSON.stringify({ events, triedRutger })}`);
    if (!ok) failures += 1;
    await context.close();
}

// The switch-user button sits before the user button, shows up with it, and
// signs out through jellyfin-web.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.goto(`${base}/header/`);
    await tab.waitForSelector('.headerSwitchUserButton', { state: 'attached', timeout: 5000 });
    const hiddenBefore = await tab.evaluate(() => document.querySelector('.headerSwitchUserButton').classList.contains('hide'));
    await tab.evaluate(() => document.querySelector('.headerUserButton').classList.remove('hide'));
    await tab.waitForSelector('.headerSwitchUserButton', { state: 'visible', timeout: 2000 });
    const found = await tab.evaluate(() => {
        const button = document.querySelector('.headerSwitchUserButton');
        return { next: button.nextElementSibling.className, label: button.title };
    });
    await tab.click('.headerSwitchUserButton');
    // a later sign-out from the user menu must reach the server choice again
    await tab.evaluate(() => window.Dashboard.logout());
    const result = await tab.evaluate(() => ({
        signedOut: window.signedOut, shown: window.shown,
        focusStyle: document.querySelector('.headerSwitchUserButton').classList.contains('show-focus')
    }));
    const ok = hiddenBefore && /headerUserButton/.test(found.next) && found.label === 'Wissel gebruiker' && result.signedOut === 2 &&
        JSON.stringify(result.shown) === JSON.stringify(['login server1', 'selectserver']) && result.focusStyle;
    console.log(`switch user: ${ok ? 'signs out straight to the sign-in page, with the header focus style' : JSON.stringify({ hiddenBefore, found, result })}`);
    if (!ok) failures += 1;
    await context.close();
}

// When the signed-in user changes, the bar starts again for the new user.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.goto(`${base}/tv/?ss_layout=marquee#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.waitForTimeout(1500);
    await tab.evaluate(() => { window.signedOut = true; });
    await tab.waitForTimeout(2500);
    const cleared = await tab.evaluate(() => !document.querySelector('#slides-container .slide'));
    await tab.evaluate(() => { window.testUserId = 'user2'; window.signedOut = false; });
    const restarted = await tab.waitForFunction(
        () => window.slideshowPure.STATE.jellyfinData.userId === 'user2' && document.querySelector('#slides-container .slide.active'),
        null, { timeout: 15000 }
    ).then(() => true, () => false);
    console.log(`user change: bar ${cleared ? 'cleared on sign-out' : 'kept after sign-out'}, ${restarted ? 'restarted for the new user' : 'not restarted'}`);
    if (!cleared || !restarted) failures += 1;
    await context.close();
}

// When the home screen focuses its first tile on opening, focus goes to the
// header tab instead and the page stays at the top.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.goto(`${base}/tv/?ss_layout=marquee#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.evaluate(() => { const tile = document.getElementById('firstTile'); tile.scrollIntoView(); tile.focus(); });
    await tab.waitForTimeout(300);
    const found = await tab.evaluate(() => ({ focused: document.activeElement.className, scroll: window.scrollY }));
    const ok = /emby-tab-button-active/.test(found.focused) && found.scroll === 0;
    console.log(`home focus: ${ok ? 'header tab focused, page at the top' : JSON.stringify(found)}`);
    if (!ok) failures += 1;
    await context.close();
}

// The bar asks for images sized for the TV's screen, not the originals.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    const imageUrls = [];
    tab.on('request', request => { if (/\/Images\//.test(request.url())) imageUrls.push(request.url()); });
    await tab.goto(`${base}/tv/?ss_layout=marquee#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.waitForTimeout(500);
    const of = type => imageUrls.filter(url => new RegExp(`/Images/${type}\\b`).test(url));
    const sized = (type, param) => of(type).length > 0 && of(type).every(url => url.includes(param));
    const ok = sized('Backdrop', 'maxWidth=1920') && sized('Logo', 'maxHeight=400') && sized('Primary', 'maxHeight=900') &&
        imageUrls.every(url => (url.match(/max(Width|Height)=/g) || []).length <= 2);
    console.log(`image sizes: ${ok ? 'backdrops, logos and posters requested at TV size' : JSON.stringify(imageUrls.slice(0, 6))}`);
    if (!ok) failures += 1;
    await context.close();
}

// With the TV's own ResizeObserver stand-in (Chromium 63 has none), the dots
// still end up under the text, and scrolled away the bar holds its timer.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.addInitScript(() => { window.mediaBarForcePolyfills = true; });
    await tab.goto(`${base}/tv/?ss_layout=marquee&ss_shuffleInterval=2000#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.waitForTimeout(1500);
    const layout = await tab.evaluate(() => {
        const box = el => el.getBoundingClientRect();
        const content = document.querySelector('#slides-container .slide.active .slide-content');
        const dots = document.querySelector('#slides-container .dots-container');
        return { polyfill: window.ResizeObserver.name, dotsBelow: box(dots).top >= box(content).bottom - 1, rows: box(document.querySelector('.homeSectionsContainer')).top, dotsBottom: box(dots).bottom };
    });
    await tab.evaluate(() => window.scrollTo(0, 2000));
    await tab.waitForTimeout(400);
    const held = await tab.evaluate(() => {
        const timer = window.slideshowPure.STATE.slideshow.slideInterval;
        return { cls: document.getElementById('slides-container').classList.contains('mb-offscreen'), running: Boolean(timer.timerId || timer.resumeId), title: document.querySelector('#slides-container .slide.active').dataset.itemId };
    });
    await tab.waitForTimeout(3000);
    const after = await tab.evaluate(() => document.querySelector('#slides-container .slide.active').dataset.itemId);
    await tab.evaluate(() => window.scrollTo(0, 0));
    await tab.waitForTimeout(400);
    const resumed = await tab.evaluate(() => { const t = window.slideshowPure.STATE.slideshow.slideInterval; return Boolean(t.timerId || t.resumeId); });
    const ok = layout.polyfill === 'PollingResizeObserver' && layout.dotsBelow && layout.dotsBottom <= layout.rows &&
        held.cls && !held.running && after === held.title && resumed;
    console.log(`resize stand-in and hold: ${ok ? 'dots placed, bar holds while scrolled away and resumes' : JSON.stringify({ layout, held, after, resumed })}`);
    if (!ok) failures += 1;
    await context.close();
}

// TV defaults: smooth scrolling and blurred placeholders off unless chosen
// already, and the theme's Google Fonts import taken out while its own rules
// still apply. The theme's icon font from fonts.gstatic.com is swapped for the
// packaged one before the browser asks for it, and the packaged one loads.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const google = [];
    await context.route(/fonts\.(gstatic|googleapis)\.com/, route => { google.push(route.request().url()); return route.abort(); });
    const tab = await context.newPage();
    await tab.goto(`${base}/tuning/`);
    await tab.waitForTimeout(1500);
    // the way jellyfin-web adds it: a <style> inside a part of its page tree
    const swappedAtOnce = await tab.evaluate(async () => {
        const wrapper = document.createElement('div');
        const style = document.createElement('style');
        style.id = 'theme';
        style.textContent = "@import url(https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&display=swap);#probe{color:rgb(255, 0, 0)}" +
            "@font-face{font-family:'Material Icons Round';font-style:normal;font-weight:100 700;font-display:swap;src:url(https://fonts.gstatic.com/s/materialsymbolsrounded/v267/sykg-zNym6YjUruM-QrEh7-nyTnjDwKNJ_190Fjzag.woff2) format('woff2')}" +
            ".material-icons{font-family:'Material Icons Round'}";
        wrapper.appendChild(style);
        const icon = document.createElement('span');
        icon.className = 'material-icons';
        icon.textContent = 'home';
        wrapper.appendChild(icon);
        document.body.appendChild(wrapper);
        await Promise.resolve();
        return style.textContent.indexOf('fonts.gstatic.com') === -1;
    });
    await tab.waitForTimeout(400);
    const fresh = await tab.evaluate(async () => {
        const loaded = await document.fonts.load("24px 'Material Icons Round'", 'home').then(faces => faces.length, () => 0);
        return {
            smooth: localStorage.getItem('enableSmoothScroll'),
            blurhash: localStorage.getItem('userA-blurhash'),
            imported: document.getElementById('theme').textContent.indexOf('@import') !== -1,
            color: getComputedStyle(document.getElementById('probe')).color,
            iconFont: document.getElementById('theme').textContent.indexOf('@font-face') === -1,
            iconFontLoaded: loaded > 0
        };
    });
    await context.close();

    const chosen = await browser.newContext();
    const again = await chosen.newPage();
    await again.addInitScript(() => {
        localStorage.setItem('enableSmoothScroll', 'true');
        localStorage.setItem('userA-blurhash', 'true');
    });
    await again.goto(`${base}/tuning/`);
    await again.waitForTimeout(1500);
    const kept = await again.evaluate(() => [localStorage.getItem('enableSmoothScroll'), localStorage.getItem('userA-blurhash')]);
    await chosen.close();

    const iconsOk = swappedAtOnce && fresh.iconFont && fresh.iconFontLoaded && !google.some(url => /gstatic/.test(url));
    const ok = fresh.smooth === 'false' && fresh.blurhash === 'false' && !fresh.imported && fresh.color === 'rgb(255, 0, 0)' && iconsOk &&
        kept.join() === 'true,true' && ['inter.css', 'LICENSE', 'material-symbols-rounded.woff2', 'LICENSE-material-symbols'].every(name => assets.fonts[name]);
    console.log(`tv tuning: ${ok ? 'smooth scroll and blurhash off by default, choices kept, font import removed, icon font packaged' : JSON.stringify({ fresh, kept, swappedAtOnce, google })}`);
    if (!ok) failures += 1;
}

// While the icon font loads, icons must stay blank: drawn in a system font
// their character codes come out as Chinese characters on a Samsung TV. The
// theme's own rule (without tv-tuning.js) is the control that does draw them.
// The X stands in for such a character, as not every machine has a system font
// with something at U+E88A.
{
    const THEME = ".emby-tab-button::before{font-family:'Material Icons Round';content:'X\\e88a';font-size:80px;color:#000}" +
        "@font-face{font-family:'Material Icons Round';font-weight:100 700;font-display:swap;src:url(https://fonts.gstatic.com/s/materialsymbolsrounded/v267/x.woff2) format('woff2')}";
    const inked = async tuned => {
        const context = await browser.newContext({ viewport: { width: 300, height: 200 } });
        const tab = await context.newPage();
        let release;
        const held = new Promise(resolve => { release = resolve; });
        await context.route(/\.woff2/, async route => {
            await held;
            await route.fulfill({ contentType: 'font/woff2', headers: { 'access-control-allow-origin': '*' }, body: assets.fonts['material-symbols-rounded.woff2'] });
        });
        if (!tuned) await context.route(/tv-tuning\.js|icons\.css/, route => route.fulfill({ body: '' }));
        await tab.goto(`${base}/tuning/`, { waitUntil: 'commit' });
        await tab.waitForSelector('#probe', { state: 'attached' });
        await tab.evaluate(theme => {
            document.body.innerHTML = '<button class="emby-tab-button" style="background:#fff;border:0;outline:0;width:200px;height:120px"></button>';
            const style = document.createElement('style');
            style.textContent = theme;
            document.body.appendChild(style);
        }, THEME);
        // Compared on pixels with the same button without an icon. Through CDP,
        // because Playwright's own screenshot waits for fonts to load.
        const cdp = await context.newCDPSession(tab);
        const shot = async () => (await cdp.send('Page.captureScreenshot', { format: 'png' })).data;
        await tab.waitForTimeout(4000); // past the 3 s that font-display: block waits
        const during = await shot();
        release();
        await tab.waitForTimeout(1000);
        const after = await shot();
        await tab.evaluate(() => { document.querySelector('.emby-tab-button').className = 'blank'; });
        const blank = await shot();
        await context.close();
        return { during: during !== blank, after: after !== blank };
    };
    const control = await inked(false);
    const tuned = await inked(true);
    const ok = control.during && !tuned.during && tuned.after;
    console.log(`icons while the font loads: ${ok ? 'blank, then drawn (the theme alone draws system characters)' : JSON.stringify({ control, tuned })}`);
    if (!ok) failures += 1;
}

// Focus looks the same everywhere, white with black, against a theme that
// uses grey with !important; and the open tab has no fill of its own.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.goto(`${base}/tv/?ss_layout=marquee#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.evaluate(() => {
        const theme = document.createElement('style');
        theme.textContent = '.raised,.button-flat{background-color:#e50914!important;color:#fff!important}' +
            '.emby-button.show-focus:focus,.emby-tabs .emby-button.show-focus:focus,.paper-icon-button-light.show-focus:focus{background-color:rgb(110,110,110)!important;color:#fff!important}' +
            '.headerTabs.sectionTabs .emby-tab-button-active{color:#000;background-color:rgb(209,213,219)}';
        document.body.appendChild(theme);
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;top:0;left:0;z-index:9999';
        box.innerHTML = '<div class="headerTabs sectionTabs"><div class="emby-tabs"><button id="f-tab" class="emby-tab-button emby-button show-focus emby-tab-button-active">a</button></div></div>' +
            '<button id="f-icon" class="paper-icon-button-light show-focus">b</button><button id="f-raised" class="raised emby-button show-focus">c</button>' +
            '<button id="f-item" class="listItem emby-button show-focus">d</button>';
        document.body.appendChild(box);
    });
    const colours = await tab.evaluate(() => {
        const look = element => { const style = getComputedStyle(element); return `${style.backgroundColor} ${style.color}`; };
        const slide = document.querySelector('#slides-container .slide.active');
        const found = { openTab: getComputedStyle(document.getElementById('f-tab')).backgroundColor };
        const targets = ['f-tab', 'f-icon', 'f-raised', 'f-item'].map(id => document.getElementById(id))
            .concat(['play-button', 'detail-button', 'favorite-button'].map(name => slide.querySelector('.' + name)));
        found.focused = targets.map(element => {
            element.style.transition = 'none';
            element.focus();
            return look(element);
        });
        return found;
    });
    const wrong = colours.focused.filter(look => look !== 'rgb(255, 255, 255) rgb(0, 0, 0)');
    const ok = colours.openTab === 'rgba(0, 0, 0, 0)' && colours.focused.length === 7 && !wrong.length;
    console.log(`focus look: ${ok ? 'white with black on tabs, buttons, menu items and the bar' : JSON.stringify(colours)}`);
    if (!ok) failures += 1;
    await context.close();
}

// The second start must show the stored titles without waiting for the
// server, and ask the server again afterwards.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.addInitScript(() => {
        window.testToken = localStorage.getItem('testToken') || 'token';
        window.mediaBarRefreshDelayMs = 500;
    });
    await tab.goto(`${base}/lowered/#/home.html`);
    await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await tab.waitForTimeout(500);
    const stored = await tab.evaluate(() => Object.keys(localStorage).filter(name => name.indexOf('mediaBarCache2:') === 0).length);
    // from here on the server no longer answers requests for titles
    await tab.evaluate(() => localStorage.setItem('testToken', 'dead'));
    await tab.reload();
    const started = await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 4000 })
        .then(() => true, () => false);
    await tab.waitForTimeout(1000);
    const refreshed = await tab.evaluate(() => window.mediaBarRequests.some(request => /^refresh .*Items/.test(request.url)));
    console.log(`stored titles: ${stored} answers kept, second start ${started ? 'shows the bar without the server' : 'waits for the server'}, ${refreshed ? 'refresh requested' : 'no refresh'}`);
    if (stored < 2 || !started || !refreshed) failures += 1;
    await context.close();
}

// Titles of one user never show for another: not from the stored answers when
// the app starts on stored credentials (ApiClient has no user yet), and not
// when the user changes while the titles are still on their way.
{
    const shownIds = tab => tab.evaluate(() => [...document.querySelectorAll('#slides-container .slide')].map(slide => slide.dataset.itemId));
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.addInitScript(() => {
        window.mediaBarRefreshDelayMs = 60000;
        const user = localStorage.getItem('testUser') || 'adult';
        window.testUserId = user;
        window.testToken = user;
        localStorage.setItem('jellyfin_credentials', JSON.stringify({ Servers: [{ Id: 'server1', UserId: user, AccessToken: user, ManualAddress: location.origin }] }));
        // ApiClient is there only later, as on the TV
        let client;
        let ready = false;
        Object.defineProperty(window, 'ApiClient', { get: () => (ready ? client : undefined), set: value => { client = value; } });
        setTimeout(() => { ready = true; }, 2500);
    });
    const start = async () => {
        await tab.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
        await tab.waitForTimeout(500);
        return shownIds(tab);
    };
    await tab.goto(`${base}/tv/?ss_layout=marquee#/home.html`);
    const adult = await start();
    await tab.evaluate(() => localStorage.setItem('testUser', 'kid'));
    await tab.reload();
    const kid = await start();
    await context.close();

    const second = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const racing = await second.newPage();
    await racing.addInitScript(() => { window.testUserId = 'slow'; window.testToken = 'slow'; });
    await racing.goto(`${base}/tv/?ss_layout=marquee#/home.html`);
    await racing.waitForTimeout(1500);
    await racing.evaluate(() => { window.signedOut = true; });
    await racing.waitForTimeout(1200);
    await racing.evaluate(() => { window.testUserId = 'kid'; window.testToken = 'kid'; window.signedOut = false; });
    await racing.waitForSelector('#slides-container .slide.active .button-container', { timeout: 20000 });
    await racing.waitForTimeout(3000);
    const raced = await shownIds(racing);
    await second.close();

    const only = (ids, user) => ids.length > 0 && ids.every(id => id.startsWith(`${user}-`));
    const ok = only(adult, 'adult') && only(kid, 'kid') && only(raced, 'kid');
    console.log(`titles per user: ${ok ? 'never those of another user' : JSON.stringify({ adult, kid, raced })}`);
    if (!ok) failures += 1;
}

// Space between the buttons above a list, and no scrollbar on the sign-in page.
{
    const context = await browser.newContext({ viewport: { width: TV.width, height: TV.height } });
    const tab = await context.newPage();
    await tab.goto(`${base}/tv/?ss_layout=marquee#/home.html`);
    const found = await tab.evaluate(() => {
        const box = document.createElement('div');
        box.innerHTML = '<style>.itemsViewSettingsContainer{display:flex}.itemsViewSettingsContainer>.button-flat{margin:0}#loginPage{height:200px;overflow-y:auto}</style>' +
            '<div class="itemsViewSettingsContainer"><button class="button-flat">A</button><button class="button-flat">B</button></div>' +
            '<div id="loginPage"><div style="height:900px"></div></div>';
        document.body.appendChild(box);
        const [first, next] = [...box.querySelectorAll('button')].map(button => button.getBoundingClientRect());
        const login = box.querySelector('#loginPage');
        return { gap: next.left - first.right, scrollbar: getComputedStyle(login, '::-webkit-scrollbar').display };
    });
    const ok = found.gap >= 10 && found.scrollbar === 'none';
    console.log(`list buttons and sign-in page: ${ok ? 'buttons apart, no scrollbar' : JSON.stringify(found)}`);
    if (!ok) failures += 1;
    await context.close();
}

await browser.close();
server.closeAllConnections();
server.close();

for (const error of errors) console.log(`page error: ${error}`);
if (failures || errors.length) process.exit(1);
