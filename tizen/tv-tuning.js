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

    // --- The theme's web font, from the package instead of the internet ---
    //
    // A theme set under Dashboard > Branding can @import a font from Google
    // Fonts. That import goes over the internet on every start, the browser
    // can hold the stylesheet back until it has loaded, and it lays the page
    // out again when the font arrives. Inter is shipped in the package
    // (fonts/inter.css), so the import is taken out.
    var GOOGLE_INTER = /@import\s+url\(\s*["']?https:\/\/fonts\.googleapis\.com\/css2\?family=Inter[^)]*\)\s*;?/g;

    function stripFontImports() {
        var styles = document.getElementsByTagName('style');
        for (var i = 0; i < styles.length; i++) {
            var style = styles[i];
            if (style.getAttribute('data-media-bar-checked') === style.textContent.length + '') continue;
            var text = style.textContent;
            if (text.indexOf('fonts.googleapis.com/css2?family=Inter') !== -1) {
                text = text.replace(GOOGLE_INTER, '');
                style.textContent = text;
            }
            style.setAttribute('data-media-bar-checked', text.length + '');
        }
    }

    // Often at first, while the app starts and the theme arrives; then
    // rarely, for a theme that is loaded again after signing in.
    var checks = 0;
    (function check() {
        stripFontImports();
        checks += 1;
        setTimeout(check, checks < 300 ? 100 : 2000);
    })();
})();
