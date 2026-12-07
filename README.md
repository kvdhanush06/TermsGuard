# TermsGuard

## Short Description

TermsGuard is a browser extension and local URL scanner for reviewing terms of service, privacy policies, cookie notices, and related legal pages.

## Main Features

- Analyze a page when the user chooses to run an analysis.
- Use a built-in heuristic analyzer locally to produce plain-language summaries, clause categories, evidence quotes, and extraction-limit details.
- Compare changes across saved policy versions.
- Optionally connect a hosted AI provider; sharing policy text requires configuration, consent, and confirmation for the individual run.
- Scan public URLs with the optional local scanner, which does not execute page scripts and reports static page signals.
- Store extension settings, keys, and reports in the current browser profile.

## Project Layout

~~~
extension/               Browser extension UI, extraction, analysis and storage
scanner/                 Optional loopback-first URL scanner
docs/                    Product website and browser-local analyzer
tools/                   Icon generation utilities
build.js                 Extension build and packaging
package.json             Build scripts
LICENSE                  MIT license
~~~

## Local Development

Requirements: Node.js and npm.

From the repository root:

~~~sh
npm ci
npm run build
~~~

Load dist-chrome/ as an unpacked extension in Chrome. For Firefox, load dist-firefox/manifest.json as a temporary add-on. To run the optional scanner, open another terminal at the repository root and run:

~~~sh
node scanner/index.mjs
~~~

The scanner listens on http://127.0.0.1:8787 by default. To serve the website locally, run:

~~~sh
python -m http.server 8000 --directory docs
~~~

## Production Builds

Build the browser packages and ZIP archives from the repository root:

~~~sh
npm ci
npm run build
~~~

The build produces dist-chrome/, dist-firefox/, and browser-specific ZIP files. The website files are served from docs/.

## License

MIT. See the LICENSE file.

## Live Links

- Hosted app and website: [termsguard.allkvd.dev](https://termsguard.allkvd.dev/)

## Creator

- GitHub: [kvdhanush06](https://github.com/kvdhanush06)
- Personal portfolio: [portfolio.allkvd.dev](https://portfolio.allkvd.dev/)
- AllKVD landing page: [allkvd.dev](https://allkvd.dev/)
