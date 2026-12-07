import fs from "node:fs";
import path from "node:path";

const PROD_ORIGIN = "https://rahathomeophysioclinic.com";
const modeArg = process.argv.find((a) => a.startsWith("--mode="))?.slice("--mode=".length);
const isStaging = modeArg === "staging" || process.env.npm_lifecycle_event?.includes("staging");

function isValidHttpOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    if (url.pathname !== "/" || url.search || url.hash) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

const configured = (process.env.VITE_SITE_URL || process.env.SITE_URL || "").trim();
const configuredOrigin = configured ? isValidHttpOrigin(configured) : undefined;

if (configured && !configuredOrigin) {
  console.error(
    "generate-seo-files: VITE_SITE_URL/SITE_URL must be a valid absolute http(s) origin with no path/query/hash.",
  );
  process.exit(1);
}

let origin = configuredOrigin;
if (!origin) {
  if (isStaging) {
    console.error(
      "generate-seo-files: refusing to generate staging SEO files without VITE_SITE_URL/SITE_URL.",
    );
    process.exit(1);
  }
  origin = PROD_ORIGIN;
}

const routes = [
  { path: "/", changefreq: "monthly", priority: "1.0" },
  { path: "/about", changefreq: "monthly", priority: "0.8" },
  { path: "/booking", changefreq: "monthly", priority: "0.9" },
  { path: "/conditions", changefreq: "monthly", priority: "0.7" },
  { path: "/faq", changefreq: "monthly", priority: "0.6" },
  { path: "/shop", changefreq: "weekly", priority: "0.7" },
  { path: "/appointment-status", changefreq: "monthly", priority: "0.5" },
  { path: "/support", changefreq: "monthly", priority: "0.5" },
];

const today = new Date().toISOString().slice(0, 10);
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${routes
  .map(
    (r) =>
      `  <url>\n    <loc>${origin}${r.path}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>${r.changefreq}</changefreq>\n    <priority>${r.priority}</priority>\n  </url>`,
  )
  .join("\n")}\n</urlset>\n`;

const robots = `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`;

const publicDir = path.resolve("public");
fs.mkdirSync(publicDir, { recursive: true });
fs.writeFileSync(path.join(publicDir, "sitemap.xml"), sitemap, "utf8");
fs.writeFileSync(path.join(publicDir, "robots.txt"), robots, "utf8");
console.log(`generate-seo-files: wrote robots.txt and sitemap.xml for ${origin}`);
