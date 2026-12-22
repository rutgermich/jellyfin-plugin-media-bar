// Adds the media bar to a jellyfin-tizen package.
//
//   node build.mjs [--debug] <jellyfin-tizen.wgt> [output.wgt]
//
// --debug adds an on-screen overlay with script errors and the bar's state,
// for finding out what goes wrong on a TV.
//
// The output is signed like the jellyfin-tizen-builds packages (see sign.mjs),
// so it installs on a TV in developer mode and replaces those builds.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import AdmZip from 'adm-zip';
import * as acorn from 'acorn';
import esbuild from 'esbuild';
import { lowerCss } from './lower-css.mjs';
import { signPackage, SIGNATURE_FILES } from './sign.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

// Tizen 5.0 (2019 TVs) runs Chromium 63, Tizen 5.5 (2020) Chromium 69.
const JS_TARGET = 'chrome63';
const CSS_TARGET = 'chrome 63';
// Newest syntax Chromium 63 parses; the lowered script must fit in it.
const JS_SYNTAX_LIMIT = 2018;

const ASSET_DIR = 'www/mediabar';
const INDEX = 'www/index.html';
const MARKER = '<!-- media-bar -->';

export async function buildAssets() {
    const source = fs.readFileSync(path.join(repoRoot, 'slideshowpure.js'), 'utf8');
    // route the bar's requests through mediaBarFetch (see polyfills.src.js)
    const script = source.replace(/(^|[^.\w])fetch\(/g, '$1mediaBarFetch(');
    if (script === source) throw new Error('No fetch() calls found in slideshowpure.js to reroute.');
    const { code } = await esbuild.transform(script, { target: JS_TARGET, charset: 'utf8' });
    acorn.parse(code, { ecmaVersion: JS_SYNTAX_LIMIT, sourceType: 'script' });

    const styles = fs.readFileSync(path.join(repoRoot, 'slideshowpure.css'), 'utf8');
    const { css, report } = await lowerCss(styles, { targets: CSS_TARGET });
    // TV-only rules, kept apart so the test can compare `css` with the original
    const tvCss = ['tv-overrides.css', 'tv-focus.css']
        .map(name => fs.readFileSync(path.join(here, name), 'utf8')).join('\n');

    const config = fs.readFileSync(path.join(here, 'tizen-config.js'), 'utf8');
    acorn.parse(config, { ecmaVersion: 5, sourceType: 'script' });
    const quickLogin = fs.readFileSync(path.join(here, 'quick-login.js'), 'utf8');
    acorn.parse(quickLogin, { ecmaVersion: 5, sourceType: 'script' });
    const switchUser = fs.readFileSync(path.join(here, 'switch-user.js'), 'utf8');
    acorn.parse(switchUser, { ecmaVersion: 5, sourceType: 'script' });
    const tuning = fs.readFileSync(path.join(here, 'tv-tuning.js'), 'utf8');
    acorn.parse(tuning, { ecmaVersion: 5, sourceType: 'script' });
    const fonts = interFont();

    const bundle = await esbuild.build({
        entryPoints: [path.join(here, 'polyfills.src.js')],
        bundle: true,
        format: 'iife',
        target: JS_TARGET,
        write: false
    });
    const polyfills = bundle.outputFiles[0].text;
    acorn.parse(polyfills, { ecmaVersion: JS_SYNTAX_LIMIT, sourceType: 'script' });

    return { script: code, css, tvCss, config, quickLogin, switchUser, tuning, fonts, polyfills, report };
}

// Inter, the font that NeutralFin-based themes load from Google Fonts, from
// the @fontsource-variable/inter package: the latin and latin-ext subsets with
// the optical-size axis, as the theme asks for. tv-tuning.js removes the
// theme's import so these are used instead.
function interFont() {
    const dir = path.join(here, 'node_modules', '@fontsource-variable', 'inter');
    const files = {};
    const faces = [];
    for (const sheet of ['opsz.css', 'opsz-italic.css']) {
        const css = fs.readFileSync(path.join(dir, sheet), 'utf8');
        for (const [, name, body] of css.matchAll(/\/\* (inter-latin(?:-ext)?-opsz-(?:normal|italic)) \*\/\s*@font-face \{([^}]*)\}/g)) {
            files[`${name}.woff2`] = fs.readFileSync(path.join(dir, 'files', `${name}.woff2`));
            faces.push('@font-face {' + body
                .replace(/font-family: [^;]+;/, "font-family: 'Inter';")
                .replace(/src: [^;]+;/, `src: url(${name}.woff2) format('woff2');`) + '}');
        }
    }
    if (faces.length !== 4) throw new Error(`Expected 4 Inter font faces, found ${faces.length}.`);
    files['inter.css'] = Buffer.from(`/* Inter, SIL Open Font License 1.1 (see LICENSE) */\n${faces.join('\n')}\n`);
    files.LICENSE = fs.readFileSync(path.join(dir, 'LICENSE'));
    Object.assign(files, iconFont());
    return files;
}

// Material Symbols Rounded with only the FILL axis (weight 400, optical size
// 48), for the theme's icons; see fonts/README.md. icons.css declares it under
// the theme's family name; tv-tuning.js takes out the theme's own @font-face.
function iconFont() {
    const dir = path.join(here, 'fonts');
    const files = {};
    for (const name of ['icons.css', 'material-symbols-rounded.woff2', 'LICENSE-material-symbols']) {
        const file = path.join(dir, name);
        if (!fs.existsSync(file)) throw new Error(`Missing ${path.relative(here, file)}; see fonts/README.md.`);
        files[name] = fs.readFileSync(file);
    }
    return files;
}

export function injectIntoIndex(html, { debug = false } = {}) {
    if (html.includes(MARKER)) throw new Error('This package already contains the media bar.');
    if (!html.includes('</head>')) throw new Error(`${INDEX} has no </head> to inject before.`);

    const tags = MARKER +
        (debug ? '<script src="mediabar/debug.js"></script>' : '') +
        '<link rel="stylesheet" href="mediabar/fonts/inter.css">' +
        '<link rel="stylesheet" href="mediabar/fonts/icons.css">' +
        '<link rel="stylesheet" href="mediabar/slideshowpure.css">' +
        '<script src="mediabar/tv-tuning.js"></script>' +
        '<script defer src="mediabar/polyfills.js"></script>' +
        '<script defer src="mediabar/slideshowpure.js"></script>' +
        '<script defer src="mediabar/tizen-config.js"></script>' +
        '<script defer src="mediabar/quick-login.js"></script>' +
        '<script defer src="mediabar/switch-user.js"></script>';

    return html.replace('</head>', `${tags}</head>`);
}

async function main() {
    const args = process.argv.slice(2);
    const debug = args.includes('--debug');
    const suffix = debug ? '-mediabar-debug.wgt' : '-mediabar.wgt';
    const [input, output = input?.replace(/\.wgt$/i, '') + suffix] = args.filter(arg => arg !== '--debug');
    if (!input) {
        console.error('Usage: node build.mjs [--debug] <jellyfin-tizen.wgt> [output.wgt]');
        process.exit(1);
    }

    const assets = await buildAssets();
    const zip = new AdmZip(input);

    const index = zip.getEntry(INDEX);
    if (!index) throw new Error(`${input} has no ${INDEX}; is this a jellyfin-tizen package?`);
    zip.updateFile(index, Buffer.from(injectIntoIndex(index.getData().toString('utf8'), { debug })));
    if (debug) {
        const overlay = fs.readFileSync(path.join(here, 'debug.js'), 'utf8');
        acorn.parse(overlay, { ecmaVersion: 5, sourceType: 'script' });
        zip.addFile(`${ASSET_DIR}/debug.js`, Buffer.from(overlay));
    }

    zip.addFile(`${ASSET_DIR}/polyfills.js`, Buffer.from(assets.polyfills));
    zip.addFile(`${ASSET_DIR}/slideshowpure.js`, Buffer.from(assets.script));
    zip.addFile(`${ASSET_DIR}/slideshowpure.css`, Buffer.from(`${assets.css}\n${assets.tvCss}`));
    zip.addFile(`${ASSET_DIR}/tizen-config.js`, Buffer.from(assets.config));
    zip.addFile(`${ASSET_DIR}/quick-login.js`, Buffer.from(assets.quickLogin));
    zip.addFile(`${ASSET_DIR}/switch-user.js`, Buffer.from(assets.switchUser));
    zip.addFile(`${ASSET_DIR}/tv-tuning.js`, Buffer.from(assets.tuning));
    for (const [name, data] of Object.entries(assets.fonts)) zip.addFile(`${ASSET_DIR}/fonts/${name}`, data);

    // The original signatures no longer match the contents: sign again, with
    // the same public test certificates (see sign.mjs).
    for (const name of SIGNATURE_FILES) {
        if (zip.getEntry(name)) zip.deleteFile(name);
    }
    const files = zip.getEntries().filter(entry => !entry.isDirectory).map(entry => [entry.entryName, entry.getData()]);
    const signatures = signPackage(files);
    for (const name of SIGNATURE_FILES) zip.addFile(name, Buffer.from(signatures[name]));

    zip.writeZip(output);

    console.log(`Wrote ${output} (signed${debug ? ', with debug overlay' : ''})`);
    for (const selector of assets.report.droppedHas) console.log(`  dropped :has() rule  ${selector}`);
    for (const line of assets.report.unresolvedMath) console.log(`  unresolved math      ${line}`);
    for (const line of assets.report.unknownGap) console.log(`  gap left as is       ${line}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error(error.message);
        process.exit(1);
    });
}
