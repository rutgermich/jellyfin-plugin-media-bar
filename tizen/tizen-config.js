// Loaded in the Tizen app after slideshowpure.js. Applies the Media Bar plugin
// settings from the server (when the plugin is installed there) and the
// TV-specific overrides. Kept in ES5: this file is shipped as written.
(function () {
    'use strict';

    var NUMERIC_SETTINGS = {
        ShuffleInterval: 'shuffleInterval',
        RetryInterval: 'retryInterval',
        MinSwipeDistance: 'minSwipeDistance',
        LoadingCheckInterval: 'loadingCheckInterval',
        MaxPlotLength: 'maxPlotLength',
        MaxMovies: 'maxMovies',
        MaxTvShows: 'maxTvShows',
        MaxItems: 'maxItems',
        PreloadCount: 'preloadCount',
        FadeTransitionDuration: 'fadeTransitionDuration'
    };

    function applyTvOverrides(config) {
        // Trailer sizing relies on container query units, which the TV's
        // browser engine does not have.
        config.enableTrailers = false;
        // A TV has no mouse to move away again; a stray pointer event would
        // hold the slideshow on one title for good.
        config.pauseOnHover = false;
        // Blur-in, slow zoom and a second full-screen backdrop behind the page
        // are more than the TV can draw smoothly (see tv-overrides.css).
        config.slideAnimationEnabled = false;
        config.syncPageBackdrop = false;
        // duration of the progress line, which is a CSS animation on the TV
        document.documentElement.style.setProperty('--media-bar-interval', config.shuffleInterval + 'ms');
    }

    function applyServerConfig(config, serverConfig) {
        Object.keys(NUMERIC_SETTINGS).forEach(function (key) {
            if (serverConfig[key] >= 0) {
                config[NUMERIC_SETTINGS[key]] = serverConfig[key];
            }
        });
        if (typeof serverConfig.SyncPageBackdrop === 'boolean') {
            config.syncPageBackdrop = serverConfig.SyncPageBackdrop;
        }
        if (typeof serverConfig.SlideAnimationEnabled === 'boolean') {
            config.slideAnimationEnabled = serverConfig.SlideAnimationEnabled;
        }
    }

    // The bar gives up when nobody is signed in within its timeout, and after
    // that only looks again when the page address changes. On a TV, picking a
    // server and typing a password easily takes longer, so keep checking.
    function startWhenSignedIn(bar) {
        var state = bar.STATE.slideshow;
        var apiClient = window.ApiClient;
        if (state.hasInitialized || state.isBootstrapping || typeof bar.bootstrap !== 'function') return;
        try {
            if (apiClient && apiClient.isLoggedIn() && apiClient.accessToken() && apiClient.getCurrentUserId()) {
                // a start that a change of user cut short may have left slides
                if (document.getElementById('slides-container')) bar.reset();
                bar.bootstrap();
            }
        } catch (error) {
            // ApiClient is not ready yet
        }
    }

    // When loading the titles fails (the TV's home screen loads at the same
    // time and requests can time out), the bar stays empty for good. Ask again
    // a few times, with a pause in between.
    var MAX_RELOADS = 5;
    var RELOAD_PAUSE_MS = 10000;
    var reloads = 0;
    var idleSince = 0;

    function reloadWhenEmpty(bar) {
        var state = bar.STATE.slideshow;
        var empty = state.hasInitialized && !state.isBootstrapping && !state.isLoading && !state.totalItems;
        if (!empty) {
            idleSince = 0;
            return;
        }
        if (!idleSince) idleSince = Date.now();
        if (reloads < MAX_RELOADS && Date.now() - idleSince >= RELOAD_PAUSE_MS) {
            reloads += 1;
            idleSince = 0;
            console.log('Media Bar: no titles loaded, trying again (' + reloads + '/' + MAX_RELOADS + ')');
            bar.initSlideshowData();
        }
    }

    // When the bar moves on by itself, the remote's focus is still on a button
    // of the slide that just left, and OK would act on that title. Move it to
    // the same button of the slide now showing.
    function followSlide(container) {
        var focused = document.activeElement;
        if (!focused || !container.contains(focused)) return;
        var from = focused.closest ? focused.closest('.slide') : null;
        var active = container.querySelector('.slide.active');
        if (!from || !active || from === active) return;
        var kind = ['play-button', 'detail-button', 'favorite-button'].filter(function (name) {
            return focused.classList.contains(name);
        })[0];
        var target = active.querySelector('.' + (kind || 'play-button'));
        if (target) target.focus();
    }

    // OK on the remote activates the focused button of the bar. Left to the
    // browser, a button only reacts when the engine turns the key into a
    // click, which is not something to rely on in every TV's engine.
    window.addEventListener('keydown', function (event) {
        if (event.defaultPrevented || !(event.key === 'Enter' || event.keyCode === 13)) return;
        var target = document.activeElement;
        var container = document.getElementById('slides-container');
        if (!target || !container || target.tagName !== 'BUTTON' || !container.contains(target)) return;
        event.preventDefault();
        target.click();
    }, true);

    // The bar is rebuilt after a change of user, so watch whichever stage is
    // on the page.
    var watched = null;
    setInterval(function () {
        var container = document.getElementById('slides-container');
        if (!container || container === watched) return;
        watched = container;
        new MutationObserver(function () { followSlide(container); })
            .observe(container, { subtree: true, attributes: true, attributeFilter: ['class'] });
    }, 1000);

    // The bar only notices a sign-out through a hashchange event, which
    // jellyfin-web's router does not fire, so after switching user it kept
    // showing the previous user's titles, from libraries the new user may not
    // see. Start it again whenever the signed-in user changes.
    var seenSignedIn = false;
    function currentUser() {
        try {
            var api = window.ApiClient;
            return api && api.isLoggedIn() && api.accessToken() ? api.getCurrentUserId() || null : null;
        } catch (error) {
            return null;
        }
    }
    function restartForNewUser(bar) {
        var user = currentUser();
        if (user) seenSignedIn = true;
        // Before the first sign-in the bar may already run on the stored
        // credentials; that is not a change of user.
        if (!seenSignedIn || !bar.STATE.slideshow.hasInitialized || typeof bar.reset !== 'function') return;
        var shownFor = bar.STATE.jellyfinData && bar.STATE.jellyfinData.userId;
        if (!shownFor || shownFor === user) return;
        console.log('Media Bar: ' + (user ? 'user changed' : 'signed out') + ', starting again');
        if (window.mediaBarDropRequests) window.mediaBarDropRequests();
        bar.reset();
        reloads = 0;
    }

    setInterval(function () {
        var bar = window.slideshowPure;
        if (!bar || !bar.STATE) return;
        restartForNewUser(bar);
        startWhenSignedIn(bar);
        reloadWhenEmpty(bar);
    }, 1000);

    // Scrolled down to the rows, the bar is out of view but kept animating
    // its progress line (a new frame on every refresh) and changing title
    // every few seconds, which competes with the scrolling on a TV. Hold both
    // until it comes back into view.
    var offscreen = false;
    var scrollPending = false;
    function holdWhenOffscreen() {
        scrollPending = false;
        var bar = window.slideshowPure;
        var container = document.getElementById('slides-container');
        if (!bar || !bar.STATE || !container) return;
        var now = (window.pageYOffset || 0) >= window.innerHeight * 0.9;
        if (now === offscreen) return;
        offscreen = now;
        container.classList.toggle('mb-offscreen', now);
        var state = bar.STATE.slideshow;
        var timer = state.slideInterval;
        if (!timer) return;
        if (now) timer.pause();
        else if (!state.isPaused && !state.isVideoPlaying) timer.resume();
    }
    window.addEventListener('scroll', function () {
        if (scrollPending) return;
        scrollPending = true;
        requestAnimationFrame(holdWhenOffscreen);
    }, { passive: true });

    // When the home screen opens, jellyfin-web focuses the first tile of the
    // first row and scrolls down to it, which pushes the bar out of view.
    // Focus the active header tab ("Home") instead and stay at the top. Only
    // on that first tile and before any key was pressed, so focus that
    // jellyfin-web restores when coming back to the home screen is left alone.
    var route = null;
    var routeOpened = 0;
    var keyPressed = false;
    window.addEventListener('keydown', function () { keyPressed = true; }, true);
    function updateRoute() {
        var current = location.hash.split('?')[0];
        if (current === route) return;
        route = current;
        routeOpened = Date.now();
        keyPressed = false;
    }
    setInterval(updateRoute, 200);

    function firstTile() {
        var rows = document.querySelector('.homeSectionsContainer');
        return rows ? rows.querySelector('.card, button, [tabindex="0"]') : null;
    }

    document.addEventListener('focusin', function (event) {
        updateRoute();
        if (!/^#\/home/.test(route || '') || keyPressed || Date.now() - routeOpened > 8000) return;
        var tile = firstTile();
        if (!tile || !(event.target === tile || tile.contains(event.target))) return;
        var tab = document.querySelector('.skinHeader .emby-tab-button-active') ||
            document.querySelector('#slides-container .slide.active .play-button');
        if (!tab) return;
        tab.focus();
        window.scrollTo(0, 0);
        setTimeout(function () { window.scrollTo(0, 0); }, 50);
    });

    // The bar asks for its images without a size, so the server sends the
    // originals: newer titles have 3840x2160 backdrops and 2000x3000 posters.
    // The TV then decodes four times the pixels it can show, for every slide
    // it keeps around (up to five). Ask for what fits a 1920x1080 screen; the
    // server scales once and keeps the result in its image cache.
    var IMAGE_LIMITS = {
        Backdrop: 'maxWidth=1920',
        // the logo box is at most 26vh (about 280px) high
        Logo: 'maxWidth=1000&maxHeight=400',
        // hidden by the bar's own styles; a theme may show it
        Primary: 'maxHeight=900'
    };

    function limitImageSizes(bar) {
        var creator = bar.SlideCreator;
        if (!creator || typeof creator.buildImageUrl !== 'function' || creator.buildImageUrl.mediaBarLimited) return;
        var original = creator.buildImageUrl;
        var limited = function (item, imageType) {
            var url = original.apply(this, arguments);
            var limit = IMAGE_LIMITS[imageType];
            if (!url || !limit || /[?&]max(Width|Height)=/.test(url)) return url;
            return url + (url.indexOf('?') === -1 ? '?' : '&') + limit;
        };
        limited.mediaBarLimited = true;
        creator.buildImageUrl = limited;
    }

    // This file runs right after slideshowpure.js, before the bar has loaded
    // anything; apply the overrides now so they hold from the first slide.
    if (window.slideshowPure && window.slideshowPure.CONFIG) {
        applyTvOverrides(window.slideshowPure.CONFIG);
        limitImageSizes(window.slideshowPure);
    }

    var waiting = setInterval(function () {
        if (!window.slideshowPure || !window.slideshowPure.CONFIG) return;

        var config = window.slideshowPure.CONFIG;
        applyTvOverrides(config);
        limitImageSizes(window.slideshowPure);

        var apiClient = window.ApiClient;
        if (!apiClient || !apiClient.serverAddress || !apiClient.serverAddress()) return;
        clearInterval(waiting);

        apiClient.getJSON(apiClient.getUrl('MediaBar/WebConfig')).then(function (serverConfig) {
            applyServerConfig(config, serverConfig);
            applyTvOverrides(config);
        }, function () {
            console.log('Media Bar: no plugin settings on this server, using defaults.');
        });
    }, 100);
})();
