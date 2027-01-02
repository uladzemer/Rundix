const fs = require("node:fs");
const path = require("node:path");
const icons = {};
const iconDirectory = path.join(__dirname, "resources/icons");
for (const file of fs
  .readdirSync(iconDirectory)
  .filter((name) => name.endsWith(".svg"))) {
  const svg = fs
    .readFileSync(path.join(iconDirectory, file), "utf8")
    .replace(/#0D0D0D/gi, "currentColor");
  const attributes = (value) =>
    Object.fromEntries(
      [...value.matchAll(/([\w-]+)="([^"]*)"/g)].map((match) => [
        match[1],
        match[2],
      ]),
    );
  icons[path.basename(file, ".svg")] = {
    root: attributes(svg.match(/<svg\b([^>]*)>/)[1]),
    paths: [...svg.matchAll(/<path\b([^>]*)\/?\s*>/g)].map((match) =>
      attributes(match[1]),
    ),
  };
}
fs.writeFileSync(
  path.join(__dirname, "ui/icons.js"),
  "// SVG geometry from local icon sources. See resources/icons/NOTICE.md.\nglobalThis.WorkbenchIcons=" +
    JSON.stringify(icons) +
    ";\n",
);
require("esbuild").buildSync({
  entryPoints: [path.join(__dirname, "runtime/markdown-source.cjs")],
  outfile: path.join(__dirname, "ui/markdown.js"),
  bundle: true,
  minify: true,
  platform: "browser",
  format: "iife",
  globalName: "WorkbenchMarkdown",
  legalComments: "eof",
  footer: {
    js: "if(typeof module!=='undefined'&&module.exports)module.exports=WorkbenchMarkdown;",
  },
});
require('esbuild').buildSync({
  entryPoints:[path.join(__dirname,'runtime/archive-source.cjs')],
  outfile:path.join(__dirname,'runtime/archive.cjs'),bundle:true,minify:true,
  platform:'node',format:'cjs',legalComments:'eof',
});
let notices = "Third-party libraries included in ui/markdown.js and runtime/archive.cjs\n\n";
for (const name of [
  "markdown-it",
  "highlight.js",
  "argparse",
  "entities",
  "linkify-it",
  "mdurl",
  "punycode.js",
  "uc.micro",
  "tar", "@isaacs/fs-minipass", "minipass", "minizlib", "chownr", "yallist",
]) {
  const dir = path.join(__dirname, "node_modules", name);
  const license = fs
    .readdirSync(dir)
    .find((file) => /^LICENSE(?:[.-]|$)/i.test(file));
  notices +=
    "\n" +
    name +
    "\n" +
    fs.readFileSync(path.join(dir, license), "utf8") +
    "\n";
}
notices += `
Local voice dictation

PvRecorder 1.2.9, Picovoice Inc. — Apache License 2.0 (vendor/pvrecorder/LICENSE).
TinyASR WebAssembly, dkaraush/tinyasr — Apache License 2.0 (vendor/tinyasr/LICENSE).
Recognition and gap recovery adapted for Node from Caplayer (Apache License 2.0).
TelegramMessenger/TinyASR models (en-ru-uk bundled, kk-ky optional) — Apache License 2.0.
Upstream states that models were trained primarily on YODAS v3 (ESPnet, CC BY 3.0).

Silero VAD (snakers4/silero-vad)
MIT License

Copyright (c) 2020-present Silero Team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
fs.writeFileSync(path.join(__dirname, "THIRD_PARTY_NOTICES.txt"), notices);
