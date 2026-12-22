// Loaded in the Tizen app. Settings and small changes that make jellyfin-web
// lighter to run on a TV, separate from the media bar itself.
// Kept in ES5: this file is shipped as written.
(function () {
    'use strict';

    // --- Defaults for this TV, only where nobody has chosen yet -----------
    //
    // Both are in jellyfin-web's own settings, so they can be turned back on
    // there; once a value is stored this leaves it alone.
    //
    // Smooth scrolling (Settings > Controls) is on by default on Tizen. It
    // animates every move between tiles in script, 270 ms of frames drawn
    // while the TV is also loading the images that come into view, which is
    // where navigating the rows stutters. Off, the view jumps straight to the
    // focused tile.
    //
    // Blurred placeholders (Settings > Display, per user) decode a blurred
    // preview in script for every tile before its image arrives.
    function setDefault(key) {
        try {
            if (localStorage.getItem(key) === null) localStorage.setItem(key, 'false');
        } catch (error) { /* storage unavailable */ }
    }

    setDefault('enableSmoothScroll');

    var usersDone = {};
    setInterval(function () {
        var user = null;
        try { user = window.ApiClient && window.ApiClient.getCurrentUserId(); } catch (error) { /* not signed in */ }
        if (!user || usersDone[user]) return;
        usersDone[user] = true;
        setDefault(user + '-blurhash');
    }, 1000);

    // --- The theme's web fonts, from the package instead of the internet --
    //
    // A theme set under Dashboard > Branding can load fonts from Google
    // Fonts. They go over the internet on every start with an empty cache,
    // and the page is laid out again when they arrive.
    //
    // Inter: the theme @imports it; fonts/inter.css ships it, so the import
    // is taken out.
    var GOOGLE_INTER = /@import\s+url\(\s*["']?https:\/\/fonts\.googleapis\.com\/css2\?family=Inter[^)]*\)\s*;?/g;
    // The icons: NeutralFin replaces every icon with Material Symbols Rounded
    // from fonts.gstatic.com, a 5 MB variable font with four axes, which the
    // TV unpacks and checks at every start before an icon shows. The theme
    // uses one weight and size, filled and outlined, so the package ships the
    // font with only the FILL axis (0.6 MB, fonts/material-symbols-rounded.woff2).
    //
    // The theme's @font-face goes out as a whole: it says font-display: swap,
    // so until the font is ready the browser draws the icons' character codes
    // (private use, U+E000 and up) in a system font, and on a Samsung TV that
    // shows Chinese characters. fonts/icons.css declares the same family.
    var GOOGLE_ICONS = /@font-face\s*\{[^{}]*https:\/\/fonts\.gstatic\.com\/s\/materialsymbolsrounded\/[^{}]*\}/g;

    // Load the icon font right away, before the theme asks for it, and keep
    // icons invisible until it is there (fonts/icons.css): `block` alone gives
    // up after three seconds, which a starting TV can exceed.
    (function loadIcons() {
        var root = document.documentElement;
        if (!document.fonts || !document.fonts.load) return;
        root.classList.add('mb-icons-loading');
        function show() { root.classList.remove('mb-icons-loading'); }
        document.fonts.load("24px 'Material Icons Round'", '\ue88a').then(show, show);
        setTimeout(show, 15000);
    })();

    function useLocalFonts() {
        var styles = document.getElementsByTagName('style');
        for (var i = 0; i < styles.length; i++) {
            var style = styles[i];
            if (style.getAttribute('data-media-bar-checked') === style.textContent.length + '') continue;
            var original = style.textContent;
            var text = original;
            if (text.indexOf('fonts.googleapis.com/css2?family=Inter') !== -1) text = text.replace(GOOGLE_INTER, '');
            if (text.indexOf('fonts.gstatic.com/s/materialsymbolsrounded/') !== -1) text = text.replace(GOOGLE_ICONS, '');
            if (text !== original) style.textContent = text;
            style.setAttribute('data-media-bar-checked', text.length + '');
        }
    }

    // jellyfin-web puts the theme in a <style> of its own page tree. Rewrite
    // it as soon as it is added or changed: an observer runs before the next
    // frame, so the browser never starts on the font from the internet.
    function touchesStyle(record) {
        var target = record.target;
        if (target.nodeName === 'STYLE' || (target.parentNode && target.parentNode.nodeName === 'STYLE')) return true;
        for (var i = 0; i < record.addedNodes.length; i++) {
            var node = record.addedNodes[i];
            if (node.nodeType === 1 && (node.nodeName === 'STYLE' || node.getElementsByTagName('style').length)) return true;
        }
        return false;
    }

    if (window.MutationObserver) {
        new MutationObserver(function (records) {
            for (var i = 0; i < records.length; i++) {
                if (touchesStyle(records[i])) {
                    useLocalFonts();
                    return;
                }
            }
        }).observe(document.documentElement, { childList: true, characterData: true, subtree: true });
    }

    // And by looking, in case a change slips past the observer: often at
    // first, while the app starts and the theme arrives; then rarely.
    var checks = 0;
    (function check() {
        useLocalFonts();
        checks += 1;
        setTimeout(check, checks < 300 ? 100 : 2000);
    })();
})();
