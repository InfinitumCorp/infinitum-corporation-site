// Append ?v=<content hash> to same-origin asset URLs so the long-lived
// Cache-Control on /assets, /brand, /logos and /i18n can be immutable.
// HTML stays uncached; the next deploy points it at new hashes.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL("..", import.meta.url)));
const assetRoots = ["assets", "i18n", "brand", "logos"];
const rewriteExt = new Set([".html", ".css", ".js", ".webmanifest"]);

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, acc);
    else acc.push(path);
  }
  return acc;
}

function relUrl(path) {
  return "/" + relative(root, path).split("\\").join("/");
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 8);
}

const assetFiles = assetRoots.flatMap((dir) => walk(join(root, dir)));
const hashes = new Map(assetFiles.map((path) => [relUrl(path), hashFile(path)]));
const paths = [...hashes.keys()].sort((a, b) => b.length - a.length);

function version(text) {
  let next = text;
  for (const path of paths) {
    const hash = hashes.get(path);
    const body = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(body + "(?:\\?v=[a-f0-9]{8})?(?![\\w./-])", "g");
    next = next.replace(re, path + "?v=" + hash);
  }
  return next;
}

// JS and CSS can name other assets. Rewrite those first, then rehash, then
// rewrite HTML against the final bytes. Nothing versioned references itself.
let guard = 0;
let changedAssets = true;
while (changedAssets && guard++ < 4) {
  changedAssets = false;
  for (const path of assetFiles) {
    const ext = path.slice(path.lastIndexOf("."));
    if (!rewriteExt.has(ext)) continue;
    const before = readFileSync(path, "utf8");
    const after = version(before);
    if (after === before) continue;
    writeFileSync(path, after);
    hashes.set(relUrl(path), hashFile(path));
    changedAssets = true;
  }
}

let pages = 0;
let links = 0;
for (const path of walk(root)) {
  const ext = path.slice(path.lastIndexOf("."));
  if (ext !== ".html" && ext !== ".webmanifest") continue;
  if (assetFiles.includes(path)) continue;
  const before = readFileSync(path, "utf8");
  const after = version(before);
  if (after === before) continue;
  if (ext === ".html" && !after.includes('rel="stylesheet"')) {
    // Stylesheets may be absent on a fragment. Still require versioned local
    // asset URLs when a stylesheet link remains.
  }
  const bare = after.match(/(?:src|href)="(\/(?:assets|i18n|brand|logos)\/[^"?#]+)"/g);
  if (bare) {
    throw new Error(`unversioned asset URL left in ${relative(root, path)}: ${bare[0]}`);
  }
  writeFileSync(path, after);
  pages++;
  links += (after.match(/\?v=[a-f0-9]{8}/g) || []).length;
}

console.log(`Fingerprinted assets in ${pages} files (${links} versioned URLs).`);
