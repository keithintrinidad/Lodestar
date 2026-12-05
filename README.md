# Lodestar 3.4

**Write true.**

A green-screen word processor for the web, in the spirit of WordStar, AppleWorks and the other DOS-era word processors. It has a phosphor screen, a column ruler, WordStar's one-letter menus and control keys, a function key line, and a directory of documents. Everything is saved as plain Markdown.

It runs as an installable, offline-capable PWA from GitHub Pages, and opens full screen once installed.

## Features

- Green (P1), amber (P3) or white (P4) phosphor, with optional glow and scanlines
- A ruler, `L---!----1----!----2 … R`, that numbers every tenth column and marks the cursor's column as you type
- A status line in WordStar's style: `A:CHAPTER1.MD  PAGE 1  LINE 12  COL 34  INSERT ON`, plus character and word counts
- A right margin you set by column (65, 72, 80 or any column from 20 to 132), with a `<` flag at each hard return, as WordStar showed
- Menus for block and save, quick moves, print styles and on-screen settings. Esc opens the main menu and each command takes one letter, so Esc K S saves.
- Optional WordStar control keys: the ^E ^S ^D ^X cursor diamond, ^K ^Q ^P ^O menus, ^Y, ^T, ^G, ^L and more. ^C and ^X still copy and cut when text is selected, and ^V always pastes.
- WordStar blocks: mark with ^KB and ^KK (or Shift+arrows), then copy, move, delete or write them to a file
- WordStar-style find and replace, with options for ignoring case, whole words, going backwards, whole document and not asking
- Insert and overtype modes
- An opening menu with a directory of drive A:. Your documents live in the browser, are saved as you type, and can be imported, exported, shared, renamed, copied and deleted.
- A function key line in the style of WordStar 4 that can be tapped on touch screens

## Markdown it writes

| Style       | Markdown          | On screen                 |
|-------------|-------------------|---------------------------|
| Bold        | `**text**`        | Bright                    |
| Italic      | `_text_`          | Slanted                   |
| Underline   | `<u>text</u>`     | Underlined                |
| Strikeout   | `~~text~~`        | Struck through            |
| Heading 1   | `# `              | Bright capitals           |
| Heading 2   | `## `             | Bright, double-underlined |
| Heading 3   | `### `            | Bright                    |
| Quotation   | `> `              | Dim                       |
| List item   | `- `              | Bullet                    |

^OD (Esc O D) shows the Markdown codes, as WordStar's ^OD showed its print controls.

## Where documents are kept

Documents are stored in the browser on the device you use. That keeps the app quick and offline, but browser storage can be cleared, so export documents you care about (F10 for the directory, then X).

| Where                        | Files                                                                                               |
|------------------------------|-----------------------------------------------------------------------------------------------------|
| Chrome or Edge on a computer | Imported and exported documents stay linked to their files, so saving also writes the file on disk. |
| Android, Safari, Firefox     | Import with the file picker. Export downloads a `.md` file. Share sends it to other apps.            |

## Publish on GitHub Pages

1. Push this repository to GitHub.
2. In **Settings → Pages**, set the source to **Deploy from a branch**, branch `main`, folder `/docs`.
3. Visit `https://<username>.github.io/<repository>/`.

The `docs` folder is the whole app. It needs no build step to publish.

## Change the code

The source is `src/main.js`; `docs/app.js` is the built bundle.

```sh
npm install
npm run build    # or: npm run watch
npm run serve    # http://localhost:8000
```

When you publish a change, also bump `CACHE` in `docs/sw.js` so installed copies update.

## Credits

- [CodeMirror 6](https://codemirror.net/) for the editor (MIT)
- [marked](https://marked.js.org/) for printing (MIT)
- [IBM 3270 font](https://github.com/rbanffy/3270font) by Ricardo Banffy and others (BSD-style licence)

Lodestar is an independent tribute and is not affiliated with the owners of WordStar or AppleWorks.

## Licence

MIT
