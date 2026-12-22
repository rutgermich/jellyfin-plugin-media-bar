# Icon font for the TV build

`material-symbols-rounded.woff2` is Google's
[Material Symbols Rounded](https://github.com/google/material-design-icons)
with only the `FILL` axis left (filled and outlined icons), at weight 400,
grade 0 and optical size 48. About 0.6 MB, against 5 MB for the full variable
font with all four axes that NeutralFin loads from fonts.gstatic.com.
`icons.css` declares it under the theme's family name, `tv-tuning.js` takes the
theme's own `@font-face` out, and `build.mjs` puts both files in the package
under `www/mediabar/fonts/`.

What the theme asks for and what this file gives:

| Theme rule | Asks for | Gets |
|---|---|---|
| all icons | FILL 1, wght 400, opsz 48 | the same |
| detail buttons, tab icons | FILL 0, wght 400, opsz 48 | the same |
| favourite heart | FILL 1, wght 400, opsz 20 | opsz 48 (barely visible at that size) |
| watched check on cards | FILL 1, wght 700, opsz 20 | wght 400: a slightly thinner check |

Downloaded from the Google Fonts CSS API, which cuts the font to the axes
asked for:

```
https://fonts.googleapis.com/css2?family=Material+Symbols+Rounded:opsz,wght,FILL,GRAD@48,400,0..1,0
```

Open that address with a current desktop browser's user agent and download
the `.woff2` the stylesheet points to. Do it again when the theme starts using
icons that are missing here.

License: Apache License 2.0, see `LICENSE-material-symbols` (from the
google/material-design-icons repository).
