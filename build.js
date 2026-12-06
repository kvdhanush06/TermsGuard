/**
 * TermsGuard build script.
 *
 * Feature K: produces per-browser bundles from one shared source tree.
 *
 *   node build.js              # build every target
 *   node build.js chrome       # build only chrome/edge/brave
 *   node build.js firefox
 *
 * Chromium (Chrome, Edge, Brave) and Gecko (Firefox) differ in how the
 * background script is declared and in a handful of manifest keys, so each
 * target gets a small manifest patch rather than a duplicated codebase.
 *
 * The build also enforces release safety checks: no server-side API key may
 * ever be embedded in a distributed bundle.
 */

const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

const ROOT = __dirname;
const SRC_DIR = path.join(ROOT, 'extension');

/** Files that exist only for Node tooling and must not ship. */
const EXCLUDED_FROM_BUILD = new Set(['package.json']);

/** Forbidden patterns in a distributed bundle (Feature J / security gate). */
const FORBIDDEN_PATTERNS = [
  /process\.env\.GROQ_API_KEY/,
  /process\.env\.[A-Z_]*API_KEY/,
  /sk-[A-Za-z0-9]{20,}/,
  /gsk_[A-Za-z0-9]{20,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
];

const TEXT_FILE_EXTENSIONS = new Set([
  '.css', '.html', '.js', '.json', '.mjs', '.svg', '.txt', '.xml',
]);

function getFileStats(filePath) {
  const stats = fs.lstatSync(filePath);
  if (stats.isSymbolicLink()) {
    throw new Error(`Refusing to build: symbolic links are not allowed (${path.relative(ROOT, filePath)}).`);
  }
  if (!stats.isDirectory() && !stats.isFile()) {
    throw new Error(`Refusing to build: unsupported file type (${path.relative(ROOT, filePath)}).`);
  }
  return stats;
}

function copyRecursiveSync(src, dest) {
  const stats = getFileStats(src);
  if (stats.isFile()) {
    fs.copyFileSync(src, dest);
    return;
  }
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if (EXCLUDED_FROM_BUILD.has(name)) continue;
    copyRecursiveSync(path.join(src, name), path.join(dest, name));
  }
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stats = getFileStats(full);
    if (stats.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

/** Applies the manifest differences each engine needs. */
function patchManifest(manifest, target) {
  const out = { ...manifest };

  if (target === 'firefox') {
    // Firefox MV3 uses an event page, not a service worker, and rejects
    // service_worker. `type: module` is supported from 115.
    out.background = { scripts: ['background.js'], type: 'module' };
    delete out.minimum_chrome_version;
    out.browser_specific_settings = {
      ...(out.browser_specific_settings ?? {}),
      gecko: {
        id: 'termsguard@allkvd.dev',
        strict_min_version: '115.0',
      },
    };
  } else {
    // Chromium does not use browser_specific_settings; drop it to avoid a
    // manifest warning in the Chrome Web Store review.
    delete out.browser_specific_settings;
  }

  return out;
}

/** Fails the build if a secret made it into the bundle. */
function assertNoSecrets(distDir, target) {
  for (const relative of listFiles(distDir)) {
    if (!TEXT_FILE_EXTENSIONS.has(path.extname(relative).toLowerCase())) continue;
    const contents = fs.readFileSync(path.join(distDir, relative), 'utf8');
    for (const pattern of FORBIDDEN_PATTERNS) {
      if (pattern.test(contents)) {
        throw new Error(
          `Refusing to publish ${target} bundle: ${relative} matches a forbidden secret pattern (${pattern}).`,
        );
      }
    }
  }
}

/**
 * Fails the build if a file the manifest references does not exist.
 *
 * Chrome refuses to load an extension whose manifest points at a missing
 * icon, so catching this here turns a confusing browser error into a clear
 * build failure.
 */
function assertManifestReferencesExist(manifest, distDir, target) {
  const referenced = [
    ...Object.values(manifest.icons ?? {}),
    manifest.action?.default_popup,
    manifest.action?.default_icon,
    manifest.options_ui?.page,
    manifest.background?.service_worker,
    ...(manifest.background?.scripts ?? []),
  ].filter(Boolean);

  for (const relative of referenced) {
    const full = path.join(distDir, relative);
    if (!fs.existsSync(full)) {
      throw new Error(
        `Refusing to publish ${target} bundle: the manifest references "${relative}", which was not built.`,
      );
    }
  }

  // Content scripts and web-accessible resources are loaded by the browser at
  // runtime rather than at install time, so they need checking separately.
  const runtime = [
    // This file is injected by popup.js after a user clicks the analyze button.
    'content/injected.js',
    ...(manifest.content_scripts ?? []).flatMap((entry) => entry.js ?? []),
    ...(manifest.web_accessible_resources ?? []).flatMap((entry) => entry.resources ?? []),
  ];
  for (const relative of runtime) {
    if (!fs.existsSync(path.join(distDir, relative))) {
      throw new Error(
        `Refusing to publish ${target} bundle: "${relative}" is declared in the manifest but was not built.`,
      );
    }
  }
}

function buildTarget(target) {
  const distDir = path.join(ROOT, `dist-${target}`);
  if (fs.existsSync(distDir)) fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  copyRecursiveSync(SRC_DIR, distDir);

  const manifestPath = path.join(distDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const patched = patchManifest(manifest, target);
  fs.writeFileSync(manifestPath, `${JSON.stringify(patched, null, 2)}\n`);

  assertManifestReferencesExist(patched, distDir, target);
  assertNoSecrets(distDir, target);

  const version = patched.version || '0.0.0';
  const zipName = `termsguard-${target}-v${version}.zip`;
  const zipPath = path.join(ROOT, zipName);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  const zip = new AdmZip();
  zip.addLocalFolder(distDir, '');
  zip.writeZip(zipPath);

  console.log(`  ${target.padEnd(8)} -> dist-${target}/ and ${zipName}`);
  return { target, version, zipName, files: listFiles(distDir).length };
}

const TARGETS = {
  chrome: 'Chromium (Chrome, Edge, Brave)',
  firefox: 'Gecko (Firefox)',
};

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
const targets = requested.length > 0 ? requested : Object.keys(TARGETS);

for (const target of targets) {
  if (!Object.hasOwn(TARGETS, target)) {
    console.error(`Unknown target "${target}". Available: ${Object.keys(TARGETS).join(', ')}`);
    process.exit(1);
  }
}

console.log(`Building TermsGuard for: ${targets.map((t) => TARGETS[t]).join(', ')}`);
const results = targets.map(buildTarget);
console.log(`\nBuild completed. ${results.length} bundle(s) created.`);
