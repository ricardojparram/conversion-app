import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import vercel from "@astrojs/vercel";
import tailwindcss from "@tailwindcss/vite";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const envCandidates = [
  path.join(webDir, ".env.local"),
  path.join(webDir, ".env"),
  path.resolve(webDir, "..", ".env.local"),
  path.resolve(webDir, "..", ".env"),
];

for (const envPath of envCandidates) {
  if (!fs.existsSync(envPath)) continue;
  const content = fs.readFileSync(envPath, "utf-8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let val = trimmed.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key] && val.length > 0) {
      process.env[key] = val;
    }
  }
}

function normalizeSiteOrigin(raw) {
  const trimmed = (raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

const siteUrl =
  normalizeSiteOrigin(process.env.PUBLIC_SITE_URL) ||
  normalizeSiteOrigin(process.env.VERCEL_PROJECT_PRODUCTION_URL) ||
  normalizeSiteOrigin(process.env.VERCEL_URL) ||
  "https://cambiorapido.app";

function precacheManifestIntegration() {
  return {
    name: "cr-precache-manifest",
    hooks: {
      "astro:build:done"({ dir }) {
        const clientDir = fileURLToPath(dir);
        const astroDir = path.join(clientDir, "_astro");
        const assets = [];
        if (fs.existsSync(astroDir)) {
          for (const entry of fs.readdirSync(astroDir).sort()) {
            if (
              entry.endsWith(".js") ||
              entry.endsWith(".css") ||
              (/^poppins-latin(?:-ext)?-.*\.woff2$/i.test(entry))
            ) {
              assets.push(`/_astro/${entry}`);
            }
          }
        }
        fs.writeFileSync(
          path.join(clientDir, "precache-manifest.json"),
          JSON.stringify({ assets }, null, 2),
          "utf-8",
        );
      },
    },
  };
}

export default defineConfig({
  site: siteUrl,
  output: "static",
  trailingSlash: "never",
  integrations: [precacheManifestIntegration()],
  build: {
    // Emit every stylesheet as an external /_astro/*.css asset so CSP
    // style-src-elem 'self' never blocks auto-inlined small page styles.
    inlineStylesheets: "never",
  },
  adapter: vercel({
    includeFiles: [
      "src/assets/fonts/Poppins_400Regular.ttf",
      "src/assets/fonts/Poppins_600SemiBold.ttf",
      "src/assets/fonts/Poppins_700Bold.ttf",
      "node_modules/@resvg/resvg-wasm/index_bg.wasm",
    ],
    isr: {
      expiration: 120,
      exclude: [/^\/api\//, /^\/og\//],
    },
  }),
  vite: {
    // Pin Vite/Rolldown to web/tsconfig.json so monorepo SSR builds on Vercel
    // never walk up into the root Expo tsconfig.json (which extends expo/tsconfig.base).
    tsconfig: path.join(webDir, "tsconfig.json"),
    plugins: [tailwindcss()],
    build: {
      // Keep bundled component scripts external (/ _astro/*.js) so strict
      // hash-based CSP never fails on small compiled module chunks.
      assetsInlineLimit(filePath) {
        if (/\.(?:mjs|js)(?:\?|$)/i.test(filePath)) return false;
        return undefined;
      },
    },
    optimizeDeps: {
      exclude: ["@resvg/resvg-wasm"],
    },
  },
});
