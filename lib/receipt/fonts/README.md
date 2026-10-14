# Embedded fonts

`NotoSans_400Regular.ttf` and `NotoSans_700Bold.ttf` are **Noto Sans** (Regular, Bold), embedded into
every Einreichungsnachweis PDF so that applicant names in any Latin, Greek or Cyrillic script are drawn
correctly (the PDF standard fonts cover Latin-1 only).

* Copyright 2022 The Noto Project Authors (https://github.com/notofonts/latin-greek-cyrillic)
* License: **SIL Open Font License 1.1** - see `OFL.txt` in this directory. The OFL permits using,
  embedding and redistributing the font (also commercially, also embedded in documents); the font may
  not be sold on its own, and its reserved font name must not be used for modified versions. The files
  here are unmodified.
* Source: the `@expo-google-fonts/noto-sans` npm package, version 0.4.2 (MIT, packaging only; the font
  files are the Google Fonts distribution of Noto Sans).

The fonts are read from this directory at runtime by `lib/receipt/render.ts`. Changing a font changes
the PDF bytes and therefore requires a new `RECEIPT_GENERATOR_VERSION`.
