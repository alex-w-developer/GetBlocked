import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findCatalogOverlaps } from "./catalog-overlaps.mjs";
import { isHostname, validateUnsafeDomains } from "./unsafe-domains.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const catalogPath = path.join(rootDir, "shared", "tracker-catalog.json");
const trackingParamsPath = path.join(rootDir, "shared", "tracking-params.json");
const rulesPath = path.join(rootDir, "rules", "rules.json");
const configPath = path.join(rootDir, "shared", "config.js");
const unsafeDomainsPath = path.join(rootDir, "shared", "unsafe-domains.json");
const unsafeRulesPath = path.join(rootDir, "rules", "unsafe.json");
const firefoxRulesPath = path.join(rootDir, "rules", "firefox-rules.json");
const firefoxUnsafeRulesPath = path.join(rootDir, "rules", "firefox-unsafe.json");

const BLOCK_RULE_ID = 1;
const CLEAN_URL_RULE_ID = 1000;
const UNSAFE_DOMAIN_RULE_ID = 2000;
const BLOCK_RESOURCE_TYPES = [
  "csp_report",
  "font",
  "image",
  "media",
  "object",
  "other",
  "ping",
  "script",
  "stylesheet",
  "sub_frame",
  "websocket",
  "webtransport",
  "xmlhttprequest"
];
// Firefox rejects a whole rule containing an unsupported resource type.
// It also distinguishes beacons and responsive images from ping and image.
const FIREFOX_BLOCK_RESOURCE_TYPES = [
  ...BLOCK_RESOURCE_TYPES.filter(type => type !== "webtransport"),
  "beacon",
  "imageset",
  "web_manifest",
  "xml_dtd",
  "xslt"
];
const CATEGORY_ORDER = [
  "Analytics",
  "Ad tracking",
  "Social pixel",
  "Session replay",
  "Affiliate / attribution",
  "Email marketing"
];
const DISALLOWED_BROAD_DOMAINS = new Set([
  "ads.google.com",
  "amazon.com",
  "business-api.tiktok.com",
  "cloudflare.com",
  "facebook.com",
  "github.com",
  "google.com",
  "hubspot.com",
  "mailchimp.com",
  "microsoft.com",
  "paypal.com",
  "platform.twitter.com",
  "stripe.com",
  "youtube.com"
]);

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function normalizeDomain(domain) {
  return String(domain || "").trim().toLowerCase();
}

function assertValidCatalog(catalog) {
  const seen = new Set();

  for (const tracker of catalog.trackers || []) {
    const domain = normalizeDomain(tracker.domain);

    if (typeof tracker.domain !== "string" || !isHostname(domain) || !tracker.category || !tracker.label) {
      throw new Error(`Invalid tracker catalog entry: ${JSON.stringify(tracker)}`);
    }

    if (DISALLOWED_BROAD_DOMAINS.has(domain)) {
      throw new Error(`Refusing broad high-breakage domain: ${domain}`);
    }

    if (tracker.site !== undefined && (
      !isHostname(tracker.site) || !domain.endsWith("." + tracker.site)
    )) {
      throw new Error("Invalid registrable site for " + domain + ": " + tracker.site);
    }

    if (seen.has(domain)) {
      throw new Error(`Duplicate tracker domain in catalog: ${domain}`);
    }

    seen.add(domain);
  }
}

function uniqueSorted(values) {
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildRules(domains, trackingParams, resourceTypes) {
  return [
    {
      id: BLOCK_RULE_ID,
      priority: 1,
      action: {
        type: "block"
      },
      condition: {
        requestDomains: domains,
        domainType: "thirdParty",
        resourceTypes
      }
    },
    {
      id: CLEAN_URL_RULE_ID,
      priority: 2,
      action: {
        type: "redirect",
        redirect: {
          transform: {
            queryTransform: {
              removeParams: trackingParams
            }
          }
        }
      },
      condition: {
        regexFilter: `[?&](${trackingParams.map(escapeRegex).join("|")})=`,
        resourceTypes: [
          "main_frame"
        ]
      }
    }
  ];
}

function buildUnsafeRules(unsafeDomains, resourceTypes) {
  return unsafeDomains.length ? [{
    id: UNSAFE_DOMAIN_RULE_ID,
    // Blocking takes precedence over URL cleanup, including on navigation.
    priority: 3,
    action: { type: "block" },
    condition: {
      requestDomains: unsafeDomains,
      resourceTypes: ["main_frame", ...resourceTypes]
    }
  }] : [];
}

function buildCategories(trackers) {
  const categories = {};

  for (const category of CATEGORY_ORDER) {
    categories[category] = [];
  }

  for (const tracker of trackers) {
    const category = tracker.category;
    if (!categories[category]) {
      categories[category] = [];
    }

    categories[category].push(normalizeDomain(tracker.domain));
  }

  for (const [category, domains] of Object.entries(categories)) {
    categories[category] = uniqueSorted(domains);
  }

  return categories;
}

function buildConfig({ trackerSites, categories, trackingParams }) {
  return `// Generated by scripts/generate-rules.mjs. Edit shared/tracker-catalog.json or shared/tracking-params.json instead.
(function exposeGetBlockedConfig(globalScope) {
  const TRACKING_PARAMS = ${JSON.stringify(trackingParams, null, 2)};

  const TRACKER_SITES = ${JSON.stringify(trackerSites, null, 2)};

  const TRACKER_CATEGORIES = ${JSON.stringify(categories, null, 2)};

  globalScope.GetBlockedConfig = Object.freeze({
    BLOCK_RULE_ID: ${BLOCK_RULE_ID},
    CLEAN_URL_RULE_ID: ${CLEAN_URL_RULE_ID},
    TRACKING_PARAMS,
    TRACKER_DOMAINS: Object.keys(TRACKER_SITES),
    TRACKER_SITES,
    TRACKER_CATEGORIES
  });
})(globalThis);
`;
}

const catalog = readJson(catalogPath);
const trackingParams = readJson(trackingParamsPath);
assertValidCatalog(catalog);
const unsafeDomains = validateUnsafeDomains(readJson(unsafeDomainsPath));
const overlaps = findCatalogOverlaps(catalog.trackers);
for (const { domain, parent, reason } of overlaps) {
  if (reason) {
    console.log(`Retained ${domain} (covered by ${parent}): ${reason}`);
  } else {
    console.error(`Redundant tracker domain ${domain}: already covered by ${parent}. Remove the child or add a redundancyReason explaining its distinct metadata.`);
  }
}
if (overlaps.some((overlap) => !overlap.reason)) {
  throw new Error("Resolve redundant catalog domains before generating rules.");
}

const trackers = catalog.trackers.map((tracker) => ({
  ...tracker,
  domain: normalizeDomain(tracker.domain)
}));
const domains = uniqueSorted(trackers.map((tracker) => tracker.domain));
const siteByDomain = new Map(trackers.map(tracker => [tracker.domain, tracker.site || tracker.domain]));
const trackerSites = Object.fromEntries(domains.map(domain => [domain, siteByDomain.get(domain)]));
const categories = buildCategories(trackers);
writeJson(rulesPath, buildRules(domains, trackingParams, BLOCK_RESOURCE_TYPES));
fs.writeFileSync(configPath, buildConfig({ trackerSites, categories, trackingParams }));
writeJson(unsafeRulesPath, buildUnsafeRules(unsafeDomains, BLOCK_RESOURCE_TYPES));
writeJson(firefoxRulesPath, buildRules(domains, trackingParams, FIREFOX_BLOCK_RESOURCE_TYPES));
writeJson(firefoxUnsafeRulesPath, buildUnsafeRules(unsafeDomains, FIREFOX_BLOCK_RESOURCE_TYPES));

console.log(`Generated ${rulesPath}`);
console.log(`Generated ${configPath}`);
console.log(`Tracker domains: ${domains.length}`);
console.log(`Generated ${unsafeRulesPath} (${unsafeDomains.length} optional community domains)`);
console.log(`Generated ${firefoxRulesPath} and ${firefoxUnsafeRulesPath}`);
