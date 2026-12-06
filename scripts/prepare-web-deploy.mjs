import { cp, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

const distDirectory = path.resolve("dist");
const sourceDirectory = path.join(
    distDirectory,
    "assets",
    "node_modules",
    "@expo",
    "vector-icons",
    "build",
    "vendor",
    "react-native-vector-icons",
    "Fonts",
);
const targetDirectory = path.join(distDirectory, "assets", "fonts");
const bundledNodeModulesDirectory = path.join(distDirectory, "assets", "node_modules");
const deployNodeModulesDirectory = path.join(distDirectory, "assets", "_node_modules");

await mkdir(targetDirectory, { recursive: true });

for (const fileName of await readdir(sourceDirectory)) {
    if (!fileName.endsWith(".ttf")) continue;

    await cp(path.join(sourceDirectory, fileName), path.join(targetDirectory, fileName));
}

const sourcePrefix = "/assets/node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons/Fonts/";
const bundleDirectory = path.join(distDirectory, "_expo", "static", "js", "web");

for (const fileName of await readdir(bundleDirectory)) {
    if (!fileName.endsWith(".js")) continue;

    const bundlePath = path.join(bundleDirectory, fileName);
    const content = await readFile(bundlePath, "utf8");
    const updatedContent = content.replaceAll(sourcePrefix, "/assets/fonts/");

    if (updatedContent !== content) {
        await writeFile(bundlePath, updatedContent);
    }
}

await rename(bundledNodeModulesDirectory, deployNodeModulesDirectory);

for (const fileName of await readdir(bundleDirectory)) {
    if (!fileName.endsWith(".js")) continue;

    const bundlePath = path.join(bundleDirectory, fileName);
    const content = await readFile(bundlePath, "utf8");
    const updatedContent = content.replaceAll("/assets/node_modules/", "/assets/_node_modules/");

    if (updatedContent !== content) {
        await writeFile(bundlePath, updatedContent);
    }
}

// Cache the complete static export so the app shell and its bundled content
// remain available after the first visit, even when the browser is offline.
async function collectFiles(directory, relativeTo = distDirectory) {
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const absolutePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            files.push(...await collectFiles(absolutePath, relativeTo));
        } else if (entry.name !== "sw.js") {
            files.push(`/${path.relative(relativeTo, absolutePath).split(path.sep).join("/")}`);
        }
    }
    return files;
}

const precacheFiles = await collectFiles(distDirectory);
const cacheVersion = createHash("sha256").update(precacheFiles.join("\n")).digest("hex").slice(0, 12);
const serviceWorker = `const CACHE_NAME = "durood-time-${cacheVersion}";
const PRECACHE_URLS = ${JSON.stringify(precacheFiles)};
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) =>
    Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url)))
  ).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((key) => key.startsWith("durood-time-") && key !== CACHE_NAME).map((key) => caches.delete(key)))
  ).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).then((response) => {
      if (response.ok) caches.open(CACHE_NAME).then((cache) => cache.put(request, response.clone()));
      return response;
    }).catch(async () => (await caches.match(request)) || (await caches.match("/index.html")) || Response.error()));
    return;
  }
  event.respondWith(caches.match(request).then((cached) => cached || fetch(request).then((response) => {
    if (response.ok) caches.open(CACHE_NAME).then((cache) => cache.put(request, response.clone()));
    return response;
  })));
});
`;
await writeFile(path.join(distDirectory, "sw.js"), serviceWorker);

// Register from every statically generated route, including its direct URL.
async function registerWorkerInHtml(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const filePath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            await registerWorkerInHtml(filePath);
        } else if (entry.name.endsWith(".html")) {
            const html = await readFile(filePath, "utf8");
            const bootstrap = '<script>if("serviceWorker" in navigator){window.addEventListener("load",()=>navigator.serviceWorker.register("/sw.js").catch(()=>{}));}</script>';
            if (!html.includes("navigator.serviceWorker.register")) {
                await writeFile(filePath, html.replace("</body>", `${bootstrap}</body>`));
            }
        }
    }
}
await registerWorkerInHtml(distDirectory);

console.log("Prepared offline-capable web export and static assets under dist");
