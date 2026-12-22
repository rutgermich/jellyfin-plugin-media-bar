// Browser APIs the media bar uses that Chromium 63/69 lacks. Bundled by
// build.mjs and loaded before slideshowpure.js.

// ResizeObserver (Chromium 64+). The common polyfill watches every change to
// the page and measures the observed elements after each one; on the home
// screen, where images load into the rows while scrolling, that meant forced
// layouts during the scroll. The bar only needs to hear about size changes
// eventually, so this one looks every 400 ms, and not while scrolling.
var lastScroll = 0;
window.addEventListener('scroll', function () { lastScroll = Date.now(); }, { passive: true });

function PollingResizeObserver(callback) {
    this.callback = callback;
    this.targets = [];
    this.timer = null;
}

PollingResizeObserver.prototype.observe = function (element) {
    for (var i = 0; i < this.targets.length; i++) {
        if (this.targets[i].element === element) return;
    }
    // -1 so the first look reports the element, as a native observer does
    this.targets.push({ element: element, width: -1, height: -1 });
    this.start();
};

PollingResizeObserver.prototype.unobserve = function (element) {
    this.targets = this.targets.filter(function (target) { return target.element !== element; });
    if (!this.targets.length) this.stop();
};

PollingResizeObserver.prototype.disconnect = function () {
    this.targets = [];
    this.stop();
};

PollingResizeObserver.prototype.start = function () {
    var observer = this;
    if (observer.timer) return;
    observer.timer = setInterval(function () { observer.check(); }, 400);
    setTimeout(function () { observer.check(); }, 0);
};

PollingResizeObserver.prototype.stop = function () {
    clearInterval(this.timer);
    this.timer = null;
};

PollingResizeObserver.prototype.check = function () {
    if (document.hidden || Date.now() - lastScroll < 250) return;
    var entries = [];
    this.targets.forEach(function (target) {
        var width = target.element.offsetWidth;
        var height = target.element.offsetHeight;
        if (width === target.width && height === target.height) return;
        target.width = width;
        target.height = height;
        entries.push({ target: target.element, contentRect: { width: width, height: height } });
    });
    if (entries.length) this.callback(entries, this);
};

if (typeof window.ResizeObserver === 'undefined' || window.mediaBarForcePolyfills) {
    window.ResizeObserver = PollingResizeObserver;
}

function replaceChildren() {
    while (this.lastChild) {
        this.removeChild(this.lastChild);
    }
    this.append.apply(this, arguments);
}

[Element, Document, DocumentFragment].forEach(function (owner) {
    if (!owner.prototype.replaceChildren) {
        owner.prototype.replaceChildren = replaceChildren;
    }
});

// The bar's requests go through this instead of fetch (build.mjs rewrites the
// calls). A request that never settles would otherwise leave the bar loading
// forever; the bar already falls back when a request fails. The short history
// is what the debug overlay shows.
var REQUEST_TIMEOUT_MS = 45000;
var requests = window.mediaBarRequests = [];

function track(url, label) {
    var entry = { url: (label || '') + String(url).replace(/^https?:\/\/[^/]+/, '').slice(0, 70), status: 'pending', started: Date.now() };
    requests.push(entry);
    if (requests.length > 8) requests.shift();
    return entry;
}

function network(url, options, entry) {
    var settle = function (status) {
        if (entry.status === 'pending') {
            entry.status = status;
            entry.ms = Date.now() - entry.started;
        }
    };

    // Without `no-store` a retry of the same address waits behind the request
    // that is still hanging, because the browser cache serialises them.
    var settings = Object.assign({ cache: 'no-store' }, options);
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) settings.signal = controller.signal;

    return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
            settle('timeout');
            if (controller) controller.abort();
            reject(new Error('Request timed out: ' + entry.url));
        }, window.mediaBarRequestTimeoutMs || REQUEST_TIMEOUT_MS);

        window.fetch(url, settings).then(function (response) {
            clearTimeout(timer);
            settle(response.status);
            resolve(response);
        }, function (error) {
            clearTimeout(timer);
            settle('failed: ' + (error && error.message));
            reject(error);
        });
    });
}

// While the TV's home screen loads, the bar's requests take 15-20 seconds
// (the same ones take under two on a desktop). So the answers to the requests
// that decide which titles the bar shows are kept on the TV: the next start
// uses them at once and asks the server again once the home screen has
// settled, for the start after that.
var CACHE_PREFIX = 'mediaBarCache2:';
// Up to build 11 answers could be stored without a user (see cacheKey).
var OLD_CACHE_PREFIX = 'mediaBarCache:';
var CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
var REFRESH_DELAY_MS = 30000;
var servedFromCache = {};

function barUser() {
    try { return window.slideshowPure.STATE.jellyfinData.userId || null; } catch (error) { return null; }
}

function cacheKey(url, options) {
    if (options && options.method && String(options.method).toUpperCase() !== 'GET') return null;
    if (!/\/Items\?|\/web\/avatars\/list\.txt/.test(String(url))) return null;
    // The user this request is made for. Not ApiClient's: the bar often starts
    // on the stored credentials before ApiClient has a user, and answers stored
    // without one were shown to whoever started the app next.
    var user = barUser();
    if (!user) return null;
    return CACHE_PREFIX + user + ':' + url;
}

function readCache(key) {
    try {
        var stored = JSON.parse(localStorage.getItem(key) || 'null');
        if (stored && Date.now() - stored.saved < CACHE_MAX_AGE_MS) return stored;
    } catch (error) { /* unreadable: treat as absent */ }
    return null;
}

function clearCache(prefix) {
    for (var i = localStorage.length - 1; i >= 0; i--) {
        var name = localStorage.key(i);
        if (name && name.indexOf(prefix) === 0) localStorage.removeItem(name);
    }
}

try { clearCache(OLD_CACHE_PREFIX); } catch (error) { /* no storage */ }

function writeCache(key, response) {
    var isList = /list\.txt/.test(key);
    // an answer the bar can start from: titles, or "there is no list.txt"
    if (response.status !== 200 && !(isList && response.status === 404)) return;
    response.clone().text().then(function (body) {
        if (!isList && !/"Items"\s*:\s*\[\s*\{/.test(body)) return;
        var value = JSON.stringify({
            saved: Date.now(),
            status: response.status,
            type: response.headers.get('content-type') || '',
            body: response.status === 200 ? body : ''
        });
        try {
            localStorage.setItem(key, value);
        } catch (error) {
            // storage full: drop the bar's older answers and try once more
            try { clearCache(CACHE_PREFIX); localStorage.setItem(key, value); } catch (again) { /* go without */ }
        }
    }).then(null, function () { /* body unreadable: go without */ });
}

// tizen-config.js calls this when the signed-in user changes: titles still on
// their way were asked for by the previous user and must not reach the bar.
var generation = 0;
window.mediaBarDropRequests = function () { generation += 1; };

window.mediaBarFetch = function (url, options) {
    var startedIn = generation;
    var key = cacheKey(url, options);
    // Only the first request of a start is answered from storage. Retries and
    // later visits to the home screen get fresh titles from the server.
    var stored = key && !servedFromCache[key] ? readCache(key) : null;

    if (stored) {
        servedFromCache[key] = true;
        var hit = track(url, 'stored ');
        hit.status = stored.status;
        hit.ms = 0;
        setTimeout(function () {
            network(url, options, track(url, 'refresh ')).then(function (response) {
                writeCache(key, response);
            }, function () { /* keep what is stored */ });
        }, window.mediaBarRefreshDelayMs || REFRESH_DELAY_MS);
        return Promise.resolve(new Response(stored.body, {
            status: stored.status,
            headers: { 'Content-Type': stored.type || 'application/json' }
        }));
    }

    return network(url, options, track(url)).then(function (response) {
        if (key) {
            servedFromCache[key] = true;
            writeCache(key, response);
        }
        if (startedIn !== generation) throw new Error('Request of the previous user dropped');
        return response;
    });
};
