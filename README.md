# TermsGuard

TermsGuard is a free browser extension and local URL scanner that helps people inspect privacy policies, terms of service, cookie notices, and related legal pages. It shows plain-language summaries, clause categories, evidence quotes, extraction limits, and changes across saved versions. Its results are informational and are not legal advice or a legal compliance verdict.

## How analysis works

- The extension reads a page only after you choose to analyze it. Its built-in heuristic analyzer runs locally.
- If you configure and consent to a hosted AI provider, then confirm sharing for a run, the provider receives the extracted policy text, page title, document type, and any detected version/effective date. The page URL stays in the browser. Provider retention and training settings are controlled by that provider.
- Extension settings, keys, and reports are stored in this browser profile. TermsGuard does not encrypt API keys or sync reports to a TermsGuard server. The profile owner or software with access to that profile can access local storage.
- The optional web analyzer submits a public URL to the scan service you configure. The included scanner binds to `127.0.0.1` by default, does not execute page scripts, and reports only static page signals. Do not expose it on a public or shared network without adding an authentication boundary.
- Tracker observations in the extension are a partial browser resource-timing snapshot. They do not reveal every request, cookie, storage item, or vendor.

## Development setup

Run these commands from the repository root:

```sh
npm ci
npm run build
```

The build creates `dist-chrome/`, `dist-firefox/`, and one ZIP for each browser. Load `dist-chrome/` as an unpacked extension from `chrome://extensions` with Developer Mode enabled. For Firefox, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `dist-firefox/manifest.json`.

To run the optional scanner locally, open a second terminal at the repository root and run:

```sh
node scanner/index.mjs
```

It listens on `http://127.0.0.1:8787` by default. When serving the website locally on another port, set its exact origin before starting the scanner, for example in PowerShell:

```powershell
$env:SCANNER_ALLOWED_ORIGINS = 'http://127.0.0.1:8000'
node scanner/index.mjs
```

The scanner refuses to bind to a non-loopback address unless `SCANNER_AUTH_TOKEN` is set to a random value of at least 32 bytes. Configure the same token in the analyzer's remote scanner field for each scan; it is sent in an Authorization header and cleared after the request. Use HTTPS for a remote scanner. CORS only limits browser origins and is not authentication. The scanner has no separate package installation; its implementation uses Node.js built-ins and the local TermsGuard analyzer modules.

To serve the public website locally, run from the repository root:

```sh
python -m http.server 8000 --directory docs
```

Then open `http://127.0.0.1:8000/`. The static site and analyzer assets are in `docs/`.

## Project layout

```text
build.js                 Browser bundle and release checks
extension/               Manifest, UI, extraction, analysis, storage, providers
scanner/index.mjs        Loopback-first static URL scanner
docs/                    Public website and browser-local URL analyzer
tools/generate-icons.js  Icon asset generator
```

The root npm package contains build tooling only. There is no server account system or TermsGuard report database. `npm run build` verifies packaging and manifest references; it does not verify browser runtime compatibility, accessibility with assistive technology, or deployment configuration.

## License

See [LICENSE](LICENSE).

## Links

- [TermsGuard website](https://termsguard.allkvd.dev/)
- [GitHub repository](https://github.com/kvdhanush06/TermsGuard)
