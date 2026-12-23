import { openCdpSession } from "./browser-cdp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { findCatalogOverlaps } from "./catalog-overlaps.mjs";
import { selectExtensionTarget } from "./browser-targets.mjs";
import { validateUnsafeDomains } from "./unsafe-domains.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const entry = (domain, extra = {}) => ({ domain, category: "Analytics", label: domain, ...extra });
const generatedOutputs = [
  "rules/rules.json", "rules/unsafe.json",
  "rules/firefox-rules.json", "rules/firefox-unsafe.json", "shared/config.js"
];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getblocked-tooling-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(script, args = []) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  assert.ifError(result.error);
  return { ...result, output: result.stdout + result.stderr };
}

function generatorFixture(t, trackers) {
  const dir = tempDir(t);
  for (const folder of ["scripts", "shared", "rules"]) fs.mkdirSync(path.join(dir, folder));
  for (const file of ["generate-rules.mjs", "catalog-overlaps.mjs", "unsafe-domains.mjs"]) {
    fs.copyFileSync(path.join(root, "scripts", file), path.join(dir, "scripts", file));
  }
  fs.writeFileSync(path.join(dir, "shared/tracking-params.json"), '["utm_source"]');
  fs.writeFileSync(path.join(dir, "shared/unsafe-domains.json"), '{"domains":[]}');
  fs.writeFileSync(path.join(dir, "shared/tracker-catalog.json"), JSON.stringify({ trackers }));
  return dir;
}

test("generator rejects duplicate domains before creating outputs", (t) => {
  for (const duplicate of ["tracker.example.test", " TRACKER.EXAMPLE.TEST "]) {
    const dir = generatorFixture(t, [entry("tracker.example.test"), entry(duplicate)]);
    const result = run(path.join(dir, "scripts/generate-rules.mjs"));
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Duplicate tracker domain in catalog: tracker\.example\.test/);
    for (const file of generatedOutputs) {
      assert.equal(fs.existsSync(path.join(dir, file)), false);
    }
  }
});

test("generator guards preserve existing outputs and reject broad domains", (t) => {
  for (const trackers of [
    [entry("tracker.example.test"), entry(" TRACKER.EXAMPLE.TEST ")],
    [entry("google.com")]
  ]) {
    for (const existingOutputs of [false, true]) {
      const dir = generatorFixture(t, trackers);
      const outputs = generatedOutputs;
      if (existingOutputs) for (const output of outputs) fs.writeFileSync(path.join(dir, output), "sentinel\n");
      const result = run(path.join(dir, "scripts/generate-rules.mjs"));
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, trackers.length === 1
        ? /Refusing broad high-breakage domain: google\.com/
        : /Duplicate tracker domain in catalog: tracker\.example\.test/);
      for (const output of outputs) {
        if (existingOutputs) assert.equal(fs.readFileSync(path.join(dir, output), "utf8"), "sentinel\n");
        else assert.equal(fs.existsSync(path.join(dir, output)), false);
      }
    }
  }
});

test("catalog site metadata must name an ancestor of a valid tracker hostname", (t) => {
  for (const tracker of [
    entry("a.example.test/collect"), entry("127.0.0.1"), entry("a.example.test", { site: "unrelated.test" }),
    entry("a.example.test", { site: "test" }), entry("a.example.test", { site: null })
  ]) {
    const dir = generatorFixture(t, [tracker]);
    const result = run(path.join(dir, "scripts/generate-rules.mjs"));
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Invalid (tracker catalog entry|registrable site)/);
    assert.equal(fs.existsSync(path.join(dir, "rules/rules.json")), false);
  }
});

test("catalog site boundaries support multi-label public and private suffixes", (t) => {
  const dir = generatorFixture(t, [
    entry("api.vendor.co.uk", { site: "vendor.co.uk" }), entry("tracker.github.io")
  ]);
  assert.equal(run(path.join(dir, "scripts/generate-rules.mjs")).status, 0);
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(dir, "shared/config.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(root, "shared/tracker-scope.js"), "utf8"), context);
  const { isThirdPartyTrackerHost } = context.GetBlockedTrackerScope;
  for (const [target, frame, expected] of [
    ["v2.api.vendor.co.uk", "shop.vendor.co.uk", false],
    ["api.vendor.co.uk", "other.co.uk", true],
    ["tracker.github.io", "other.github.io", true],
    ["child.tracker.github.io", "tracker.github.io", false],
    ["other.github.io", "unrelated.example", false]
  ]) {
    assert.equal(isThirdPartyTrackerHost(target, frame), expected);
  }
});

test("evidence CLI rejects missed trackers and false positives, reporting every failure", (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, "evidence.json");
  const trackerDomain = readJson("rules/rules.json").find(r => r.action.type === "block").condition.requestDomains[0];
  for (const kinds of [[true], [false], [true, false]]) {
    const requests = kinds.map(tracker => ({
      url: tracker ? "https://unlisted.example.test/collect" : `https://${trackerDomain}/collect`,
      type: "xmlhttprequest", tracker
    }));
    fs.writeFileSync(fixturePath, JSON.stringify({ name: "Mutation", landingUrls: [], pages: [
      { name: "Regression fixture", topUrl: "https://site.example.test/", requests }
    ] }));
    const result = run(path.join(root, "scripts/evaluate-test-set.mjs"), [fixturePath]);
    assert.equal(result.status, 1, result.output);
    for (const request of requests) {
      assert.ok(result.output.includes(request.url), result.output);
      assert.ok(result.output.includes(`expected ${request.tracker ? "blocked" : "unblocked"}`), result.output);
    }
    assert.equal((result.output.match(/FAIL: Regression fixture/g) || []).length, requests.length);
  }
});

test("evidence CLI keeps successful coverage output", () => {
  const result = run(path.join(root, "scripts/evaluate-test-set.mjs"));
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Category coverage:/);
  assert.match(result.output, /Reduction: 100.0%/);
  assert.match(result.output, /PASS:/);
});

test("evidence CLI enforces exact landing URL expectations", (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, "landing.json");
  const url = "https://app.example.test/invite?ref=invite42&utm_source=mail";
  for (const [expectedUrl, status] of [
    ["https://app.example.test/invite?ref=invite42", 0],
    ["https://app.example.test/invite", 1],
    [url, 1]
  ]) {
    fs.writeFileSync(fixturePath, JSON.stringify({ name: "Landing regression", pages: [], landingUrls: [],
      landingUrlChecks: [{ url, expectedUrl }] }));
    const result = run(path.join(root, "scripts/evaluate-test-set.mjs"), [fixturePath]);
    assert.equal(result.status, status, result.output);
    if (status) assert.match(result.output, /FAIL: landing URL.*expected.*got/);
  }
});

test("browser CLI skips locally and fails in required mode when Chrome is missing", (t) => {
  const dir = tempDir(t);
  for (const required of [false, true]) {
    const result = spawnSync(process.execPath,
      [path.join(root, "scripts/browser-test.mjs"), ...(required ? ["--required"] : [])], {
        encoding: "utf8", timeout: 10000,
        env: { ...process.env, CHROME_PATH: path.join(dir, "missing-chrome") }
      });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, required ? 1 : 0, output);
    assert.match(output, required ? /FAIL.*Required browser/ : /SKIP:/);
    assert.doesNotMatch(output, /All checks passed/);
  }
});

test("browser target selection ignores unrelated and stale background workers", async () => {
  const manifest = { name: "GetBlocked!", version: "0.2.0", background: { service_worker: "background.js" } };
  const worker = id => ({ type: "service_worker", url: `chrome-extension://${id}/background.js`, webSocketDebuggerUrl: `ws://${id}` });
  const targets = [worker("unrelated"), worker("stale"), worker("wrong-version"), worker("wrong-id"), worker("getblocked")];
  const probe = async target => {
    const id = new URL(target.url).hostname;
    if (id === "stale") throw new Error("Worker closed");
    return { id: id === "wrong-id" ? "other" : id,
      name: id === "unrelated" ? "Other extension" : manifest.name,
      version: id === "wrong-version" ? "0.1.0" : manifest.version };
  };
  assert.equal(await selectExtensionTarget(targets, manifest, probe), targets[4]);
  assert.equal(await selectExtensionTarget(targets.slice(0, 4), manifest, probe), null);
  assert.equal(await selectExtensionTarget([{ ...worker("getblocked"), type: "page" }], manifest, probe), null);
});

test("CDP reports handshake failure, stalled commands and disconnected sessions", async () => {
  let socket;
  class TestSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); socket = this; }
    close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
    send() {}
  }
  const connect = () => openCdpSession("ws://localhost", { Socket: TestSocket, timeoutMs: 100 });
  const first = connect();
  socket.close();
  await assert.rejects(first, /connection closed/);
  const second = connect();
  socket.dispatchEvent(new Event("open"));
  const session = await second;
  await assert.rejects(session.send("Page.enable"), /timed out: Page.enable/);
  const pending = session.send("Page.navigate");
  socket.close();
  await assert.rejects(pending, /connection closed/);
  await assert.rejects(session.send("Page.enable"), /connection closed/);
});

function writeJsonFixture(dir, manifestVersion = "0.2.0", packageVersion = "0.2.0") {
  const files = [
    "manifest.json",
    "rules/rules.json",
    "rules/unsafe.json",
    "rules/firefox-rules.json",
    "rules/firefox-unsafe.json",
    "shared/unsafe-domains.json",
    "shared/tracker-catalog.json",
    "shared/tracking-params.json",
    "test/tracker-test-set.json",
    "package.json"
  ];
  for (const file of files) {
    const filePath = path.join(dir, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const version = file === "manifest.json" ? manifestVersion : packageVersion;
    const value = ["manifest.json", "package.json"].includes(file) && version !== null ? { version } : {};
    fs.writeFileSync(filePath, JSON.stringify(value));
  }
}

test("JSON checker identifies malformed and missing files and preserves valid output", (t) => {
  const dir = tempDir(t);
  writeJsonFixture(dir);
  const checker = path.join(root, "scripts/check-json.mjs");
  const valid = run(checker, [dir]);
  assert.equal(valid.status, 0, valid.output);
  assert.match(valid.output, /JSON OK \(10 files\)/);

  fs.writeFileSync(path.join(dir, "manifest.json"), "{ invalid JSON }\n");
  const malformed = run(checker, [dir]);
  assert.equal(malformed.status, 1, malformed.output);
  assert.match(malformed.output, /manifest\.json: .*JSON|manifest\.json: .*position/i);

  fs.rmSync(path.join(dir, "manifest.json"));
  const missing = run(checker, [dir]);
  assert.equal(missing.status, 1, missing.output);
  assert.match(missing.output, /manifest\.json: .*ENOENT/);
});

test("JSON checker enforces matching manifest and package versions", (t) => {
  const dir = tempDir(t);
  const checker = path.join(root, "scripts/check-json.mjs");

  writeJsonFixture(dir, "0.2.0", "0.2.0");
  const matching = run(checker, [dir]);
  assert.equal(matching.status, 0, matching.output);
  assert.match(matching.output, /JSON OK \(10 files\)/);

  writeJsonFixture(dir, "0.2.0", "0.2.1");
  const mismatched = run(checker, [dir]);
  assert.equal(mismatched.status, 1, mismatched.output);
  assert.match(mismatched.output, /manifest\.json/);
  assert.match(mismatched.output, /package\.json/);
  assert.match(mismatched.output, /0\.2\.0/);
  assert.match(mismatched.output, /0\.2\.1/);
  for (const invalidVersion of [null, 2, "1", "0.0.0", "1.00.2", "1.2.65536"]) {
    writeJsonFixture(dir, invalidVersion, invalidVersion);
    const invalid = run(checker, [dir]);
    assert.equal(invalid.status, 1);
    assert.match(invalid.output, /Invalid version in manifest\.json/);
    assert.match(invalid.output, /Invalid version in package\.json/);
  }
});

test("content scan resolves relative resources against the document base URI", () => {
  const config = readJson("shared/tracker-catalog.json");
  const trackerDomain = config.trackers[0].domain;
  const source = fs.readFileSync(path.join(root, "content-script.js"), "utf8");

  function scan({ pageUrl, baseURI, elements }) {
    const messages = [];
    const context = vm.createContext({
      chrome: {
        runtime: {
          id: "test-extension",
          sendMessage: message => {
            messages.push(message);
            return Promise.resolve();
          }
        }
      },
      window: {
        location: new URL(pageUrl),
        addEventListener() {},
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" })
      },
      document: { baseURI, querySelectorAll: () => elements },
      HTMLElement: class HTMLElement {},
      URL
    });
    vm.runInContext(fs.readFileSync(path.join(root, "shared/config.js"), "utf8"), context);

    vm.runInContext(fs.readFileSync(path.join(root, "shared/tracker-scope.js"), "utf8"), context);

    for (const element of elements) {
      element.getBoundingClientRect = () => ({ width: 10, height: 10 });
      element.matches = selector => selector === "script,link" ? false : selector.includes("img[src]");
      Object.setPrototypeOf(element, context.HTMLElement.prototype);
    }
    vm.runInContext(source, context);
    return messages[0]?.payload;
  }

  const resource = (src, elementBaseURI) => ({
    baseURI: elementBaseURI,
    hasAttribute: name => name === "src",
    getAttribute: name => name === "src" ? src : null
  });

  const based = scan({
    pageUrl: "https://site.example.test/page",
    baseURI: "https://site.example.test/page",
    elements: [resource("collect", `https://${trackerDomain}/assets/`)]
  });
  assert.equal(based.estimatedTrackerRequests, 1);
  assert.equal(based.trackerElementsDetected, 1);

  const ordinaryPage = scan({
    pageUrl: "https://site.example.test/page",
    baseURI: "https://site.example.test/page",
    elements: [resource("collect")]
  });
  assert.equal(ordinaryPage.estimatedTrackerRequests, 0);
  assert.equal(ordinaryPage.trackerElementsDetected, 0);

  const absolute = scan({
    pageUrl: "https://site.example.test/page",
    baseURI: "https://other.example.test/base/",
    elements: [resource(`https://${trackerDomain}/collect`, "https://other.example.test/base/")]
  });
  assert.equal(absolute.estimatedTrackerRequests, 1);
  assert.equal(absolute.trackerElementsDetected, 1);

  const sameSite = scan({
    pageUrl: "https://app.segment.io/page",
    elements: [resource("https://api.segment.io/collect")]
  });
  assert.equal(sameSite.estimatedTrackerRequests, 0);
  assert.equal(sameSite.trackerElementsDetected, 0);
});

test("overlap detection handles normalization, ancestors, siblings and suffix boundaries", () => {
  assert.deepEqual(findCatalogOverlaps([
    entry(" Example.com "), entry("A.EXAMPLE.COM"), entry("b.a.example.com"),
    entry("otherexample.com"), entry("example.com.test"), entry("sibling.test")
  ]).map(({ domain, parent }) => [domain, parent]), [
    ["a.example.com", "example.com"],
    ["b.a.example.com", "a.example.com"],
    ["b.a.example.com", "example.com"]
  ]);
  assert.deepEqual(findCatalogOverlaps([entry("a.example.com"), entry("b.example.com")]), []);
});

test("intentional overlaps require a nonempty reason tied to an existing parent", () => {
  const reason = "Preserves a distinct category";
  assert.equal(findCatalogOverlaps([entry("example.com"), entry("a.example.com", { redundancyReason: reason })])[0].reason, reason);
  for (const redundancyReason of ["", "  ", true, null]) {
    assert.throws(() => findCatalogOverlaps([entry("example.com"), entry("a.example.com", { redundancyReason })]), /Invalid or stale/);
  }
  assert.throws(() => findCatalogOverlaps([entry("a.example.com", { redundancyReason: reason })]), /stale/);
});

test("generator rejects unexplained overlaps before writing and retains documented entries deterministically", (t) => {
  const dir = generatorFixture(t, []);
  const catalogPath = path.join(dir, "shared/tracker-catalog.json");
  const trackers = [entry("example.com"), entry("a.example.com")];
  fs.writeFileSync(catalogPath, JSON.stringify({ trackers }));
  const script = path.join(dir, "scripts/generate-rules.mjs");
  const failed = run(script);
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, /a.example.com: already covered by example.com/);
  assert.equal(fs.existsSync(path.join(dir, "rules/rules.json")), false);
  trackers[1].redundancyReason = "Keep endpoint category";
  trackers[1].category = "Social pixel";
  fs.writeFileSync(catalogPath, JSON.stringify({ trackers }));
  const passed = run(script);
  assert.equal(passed.status, 0, passed.output);
  assert.match(passed.output, /Retained a.example.com/);
  const outputs = generatedOutputs;
  const first = outputs.map(file => fs.readFileSync(path.join(dir, file), "utf8"));
  assert.match(first[outputs.indexOf("shared/config.js")], /"Social pixel": \[\s*"a.example.com"/);
  assert.equal(run(script).status, 0);
  assert.deepEqual(outputs.map(file => fs.readFileSync(path.join(dir, file), "utf8")), first);
});

test("catalog audit retains only explained overlaps and their category mappings", () => {
  const catalog = readJson("shared/tracker-catalog.json");
  const overlaps = findCatalogOverlaps(catalog.trackers);
  for (const overlap of overlaps) assert.ok(overlap.reason);
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root, "shared/config.js"), "utf8"), context);
  const categories = context.GetBlockedConfig.TRACKER_CATEGORIES;
  for (const [host, expected] of [
    ["stats.g.doubleclick.net", ["Ad tracking", "Analytics"]],
    ["static.ads-twitter.com", ["Ad tracking", "Social pixel"]]
  ]) {
    const actual = Object.entries(categories).filter(([, domains]) =>
      domains.some(domain => host === domain || host.endsWith(`.${domain}`))
    ).map(([category]) => category).sort();
    assert.deepEqual(actual, expected);
  }
});
test("Decoy switch waits for a saved setting and stays unavailable on report failure", async () => {
  const markup = fs.readFileSync(path.join(root, "popup/popup.html"), "utf8");
  const source = fs.readFileSync(path.join(root, "popup/popup.js"), "utf8");
  assert.match(markup, /<input id="decoy-mode-toggle"[^>]+\bdisabled\b/);
  assert.match(markup, /id="decoy-mode-description">\s*Loading/);
  const elements = new Map();
  function select(selector) {
    if (!elements.has(selector)) {
      elements.set(selector, {
        disabled: true, checked: false, classList: { toggle() {} }, addEventListener() {},
        replaceChildren(first) { this.firstElementChild = first; }
      });
    }
    return elements.get(selector);
  }
  let load;
  let reply;
  const document = {
    querySelector: select, createElement: () => ({}),
    addEventListener: (_, callback) => { load = callback; }
  };
  const chrome = {
    tabs: { query: (_, callback) => callback([{ id: 0 }]) },
    runtime: { sendMessage: (_, callback) => { reply = callback; } }
  };
  vm.runInNewContext(source, { document, chrome });
  const toggle = select("#decoy-mode-toggle");
  const loading = load();
  await Promise.resolve();
  assert.equal(toggle.disabled, true);
  reply({ ok: false });
  await loading;
  assert.equal(toggle.disabled, true);
  assert.match(select("#decoy-mode-description").textContent, /unavailable/);

  const retry = load();
  await Promise.resolve();
  reply({ ok: true, report: { page: {}, decoyMode: true } });
  await retry;
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.checked, true);
  assert.match(select("#decoy-mode-description").textContent, /all websites/);
});

function startBackground(localData = {}, dynamicRules = []) {
    const listeners = {};
    const event = name => ({ addListener: listener => { listeners[name] = listener; } });
    const area = data => ({
      get: (keys, callback) => callback(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, data[key]]))),
      set: (items, callback) => { Object.assign(data, items); callback(); },
      remove: (keys, callback) => { for (const key of keys) delete data[key]; callback(); }
    });
    const disabledRules = new Set();
    const enabledRulesets = new Set(["getblocked_static_rules"]);
    const warnings = [];
    let rejectRuleUpdate = false;
    let rejectStorage = false;
    const context = vm.createContext({
      console: { ...console, warn: (...args) => warnings.push(args) }, URL, crypto: globalThis.crypto,
      chrome: {
        runtime: { id: "test-extension", getURL: file => `chrome-extension://test-extension/${file}`,
          onInstalled: event("installed"), onStartup: event("startup"), onMessage: event("message") },
        storage: { local: area(localData), session: area({}) },
        action: { setBadgeBackgroundColor: () => {}, setBadgeText: (_, callback) => callback(), setTitle: (_, callback) => callback() },
        declarativeNetRequest: {
          setExtensionActionOptions: (_, callback) => callback(),
          getEnabledRulesets: async () => [...enabledRulesets],
          getDynamicRules: async () => [...dynamicRules],
          updateDynamicRules: async ({ removeRuleIds = [], addRules = [] }) => {
            if (rejectRuleUpdate) throw new Error("Simulated rule failure");
            const retained = dynamicRules.filter(rule => !removeRuleIds.includes(rule.id));
            dynamicRules.splice(0, dynamicRules.length, ...retained, ...addRules);
          },
          updateEnabledRulesets: async ({ enableRulesetIds, disableRulesetIds }) => {
            if (rejectRuleUpdate) throw new Error("Simulated rule failure");
            for (const id of enableRulesetIds) enabledRulesets.add(id);
            for (const id of disableRulesetIds) enabledRulesets.delete(id);
          },
          updateStaticRules: async ({ disableRuleIds, enableRuleIds }) => {
            if (rejectRuleUpdate) throw new Error("Simulated rule failure");
            for (const id of disableRuleIds) disabledRules.add(id);
            for (const id of enableRuleIds) disabledRules.delete(id);
          }
        },
        webNavigation: { onBeforeNavigate: event("before"), onCommitted: event("committed") },
        tabs: { onRemoved: event("removed"),
          get: async id => ({ id, active: true, url: "https://shop.example.test/cart" }) }
      }
    });
    const normalSet = context.chrome.storage.local.set;
    context.chrome.storage.local.set = (items, callback) => {
      if (rejectStorage && Object.hasOwn(items, "getblockedUnsafeDomains")) {
        context.chrome.runtime.lastError = { message: "Simulated storage failure" };
        callback();
        delete context.chrome.runtime.lastError;
      } else normalSet(items, callback);
    };
    context.importScripts = file => vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
    vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), context);
    return { context, disabledRules, enabledRulesets, warnings,
      rejectRules: () => { rejectRuleUpdate = true; },
      rejectStorage: () => { rejectStorage = true; },
      message: (message, sender) => new Promise(resolve => listeners.message(message, sender, resolve)),
      trigger: async name => { listeners[name](); await vm.runInContext("updateQueue", context); } };
}

test("global Decoy preference reapplies catalog rules on startup and extension update", async () => {
  const localData = {};
  const first = startBackground(localData);
  await vm.runInContext("setDecoyMode(true)", first.context);
  assert.equal(localData.getblockedDecoyMode, true);
  assert.deepEqual([...first.disabledRules], [1]);
  for (const eventName of ["startup", "installed"]) {
    const restarted = startBackground(localData);
    await restarted.trigger(eventName);
    assert.equal(localData.getblockedDecoyMode, true);
    assert.deepEqual([...restarted.disabledRules], [1]);
    await vm.runInContext("setDecoyMode(false)", restarted.context);
    assert.equal(localData.getblockedDecoyMode, false);
    assert.equal(restarted.disabledRules.size, 0);
    const normalRestart = startBackground(localData);
    normalRestart.disabledRules.add(1);
    await normalRestart.trigger(eventName);
    assert.equal(normalRestart.disabledRules.size, 0);
    normalRestart.rejectRules();
    await assert.rejects(vm.runInContext("setDecoyMode(true)", normalRestart.context), /Simulated rule failure/);
    assert.equal(localData.getblockedDecoyMode, false);
    assert.equal(normalRestart.disabledRules.size, 0);
    await vm.runInContext("setDecoyMode(true)", restarted.context);
  }
});

test("site exceptions stay exact, persist across workers, and require an active site and popup", async () => {
  const localData = { getblockedDecoyMode: true };
  const rules = [];
  const worker = startBackground(localData, rules);
  const popup = { id: "test-extension", url: "chrome-extension://test-extension/popup/popup.html" };
  const message = { type: "SET_GETBLOCKED_SITE_PROTECTION", tabId: 1, hostname: "shop.example.test", enabled: false };
  const site = async background => (await vm.runInContext("getReport(1)", background.context)).site;
  assert.equal((await site(worker)).enabled, true);
  for (const [request, sender] of [
    [message, { ...popup, url: "https://shop.example.test/" }],
    [{ ...message, hostname: "example.test" }, popup],
    [{ ...message, enabled: "false" }, popup],
    [{ ...message, tabId: -1 }, popup]
  ]) {
    assert.equal((await worker.message(request, sender)).ok, false);
  }
  assert.equal(rules.length, 0);
  assert.equal((await worker.message(message, popup)).ok, true);
  assert.equal((await worker.message(message, popup)).ok, true);
  assert.equal(rules.length, 1);
  const [rule] = rules;
  assert.equal(rule.action.type, "allowAllRequests");
  assert.deepEqual([...rule.condition.resourceTypes], ["main_frame"]);
  assert.ok(rule.priority >= Math.max(...readJson("rules/rules.json").map(item => item.priority)));
  assert.ok(rule.priority < readJson("rules/unsafe.json")[0].priority);
  const filter = new RegExp(rule.condition.regexFilter);
  assert.ok(filter.test("http://shop.example.test:8080/cart"));
  assert.ok(filter.test("https://visitor@shop.example.test/cart"));
  for (const url of ["https://sub.shop.example.test/", "https://shop.example.test.evil.test/",
    "https://shop.example.test@evil.test/", "https://elsewhere.test/shop.example.test/"]) {
    assert.equal(filter.test(url), false);
  }
  const restarted = startBackground(localData, rules);
  assert.equal((await site(restarted)).enabled, false);
  for (const [hostname, expected] of [["shop.example.test", false], ["sub.shop.example.test", true]]) {
    const { configuration: config } = await restarted.message({ type: "GETBLOCKED_DECOY_CONFIG" },
      { id: "test-extension", tab: { id: 1 }, frameId: 0, url: `https://${hostname}/` });
    assert.equal(config.enabled, expected);
    if (!expected) assert.equal(config.profile, null);
  }
  // Site changes apply to fresh top-level navigations. Embeds created while a
  // reload is pending still receive their existing document's configuration.
  for (const sitePaused of [true, false]) {
    localData.getblockedTabStats = { 1: { sitePaused } };
    const { configuration } = await restarted.message({ type: "GETBLOCKED_DECOY_CONFIG" },
      { id: "test-extension", tab: { id: 1, url: "https://shop.example.test/" }, frameId: 2 });
    assert.equal(configuration.enabled, !sitePaused);
  }
  worker.rejectRules();
  assert.equal((await worker.message({ ...message, enabled: true }, popup)).ok, false);
  assert.equal((await site(worker)).enabled, false);
  assert.equal((await restarted.message({ ...message, enabled: true }, popup)).ok, true);
  assert.equal((await site(restarted)).enabled, true);
  assert.equal(rules.length, 0);
  assert.equal(await vm.runInContext("getSiteProtection('chrome://settings/')", restarted.context), null);
});

test("concurrent frames share one session profile and failed initialization can retry", async () => {
  const { context, disabledRules } = startBackground();
  const area = context.chrome.storage.session;
  const save = area.set;
  area.set = (_, callback) => {
    context.chrome.runtime.lastError = { message: "Profile storage unavailable" };
    callback();
    delete context.chrome.runtime.lastError;
  };
  await assert.rejects(vm.runInContext("setDecoyMode(true)", context),
    error => error.message === "Profile storage unavailable");
  assert.equal(disabledRules.size, 0);
  let writes = 0;
  area.set = (...args) => { writes++; save(...args); };
  const profiles = await vm.runInContext("Promise.all(Array.from({ length: 8 }, ensureDecoySessionProfile))", context);
  assert.equal(new Set(profiles.map(profile => profile.userId)).size, 1);
  assert.equal(writes, 1);
});

test("Decoy save failures restore enforcement and mode changes preserve page estimates", async () => {
  const data = { getblockedTabStats: { 4: { estimatedTrackerRequests: 3 } } };
  const { context, disabledRules } = startBackground(data);
  const area = context.chrome.storage.local;
  const save = area.set;
  for (const previous of [false, true]) {
    await vm.runInContext("setDecoyMode(" + previous + ")", context);
    area.set = (_, callback) => {
      context.chrome.runtime.lastError = { message: "Setting storage unavailable" };
      callback();
      delete context.chrome.runtime.lastError;
    };
    await assert.rejects(vm.runInContext("setDecoyMode(" + !previous + ")", context),
      error => error.message === "Setting storage unavailable");
    assert.equal(disabledRules.has(1), previous);
    assert.equal(data.getblockedDecoyMode, previous);
    const report = await vm.runInContext("getReport(4)", context);
    assert.equal(report.page.blockedOnPage, previous ? 0 : 3);
    area.set = save;
  }
  await vm.runInContext("setDecoyMode(false)", context);
  assert.equal((await vm.runInContext("getReport(4)", context)).page.blockedOnPage, 3);
});

test("community list rejects malformed, duplicate and broad shared-service domains", () => {
  assert.deepEqual(validateUnsafeDomains({ domains: ["b.example.test", "a.example.test"] }),
    ["a.example.test", "b.example.test"]);
  for (const domain of ["https://example.test/path", "*.example.test", "Example.test", " example.test",
    "example.test:443", "localhost", "127.0.0.1", "bad..test", "-bad.test"]) {
    assert.throws(() => validateUnsafeDomains({ domains: [domain] }), /Invalid unsafe domain/);
  }
  for (const domain of ["google.com", "paypal.com", "github.io", "vercel.app", "pages.dev", "replit.app"]) {
    assert.throws(() => validateUnsafeDomains({ domains: [domain] }), /broad high-breakage/);
  }
  assert.throws(() => validateUnsafeDomains({ domains: ["a.example.test", "a.example.test"] }), /Duplicate/);
  assert.throws(() => validateUnsafeDomains({}), /domains array/);
});

test("invalid community input preserves all generated files", (t) => {
  const dir = generatorFixture(t, [entry("tracker.example.test")]);
  fs.writeFileSync(path.join(dir, "shared/unsafe-domains.json"), '{"domains":["vercel.app"]}');
  const outputs = generatedOutputs;
  for (const output of outputs) fs.writeFileSync(path.join(dir, output), "sentinel\n");
  const result = run(path.join(dir, "scripts/generate-rules.mjs"));
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /broad high-breakage unsafe domain: vercel\.app/);
  for (const output of outputs) assert.equal(fs.readFileSync(path.join(dir, output), "utf8"), "sentinel\n");
});

test("community source generates an opt-in ruleset outside tracker and Decoy scope", () => {
  const source = readJson("shared/unsafe-domains.json");
  const domains = validateUnsafeDomains(source);
  assert.ok(domains.length > 0);
  const resource = readJson("manifest.json").declarative_net_request.rule_resources
    .find(r => r.id === "getblocked_unsafe_domains");
  assert.equal(resource.enabled, false);
  const [rule] = readJson(resource.path);
  assert.deepEqual(rule.condition.requestDomains, domains);
  assert.equal(rule.action.type, "block");
  assert.ok(rule.priority > readJson("rules/rules.json").find(r => r.id === 1000).priority);
  assert.ok(rule.condition.resourceTypes.includes("main_frame"));
  assert.ok(rule.condition.resourceTypes.includes("xmlhttprequest"));
  assert.equal(rule.condition.domainType, undefined);
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root, "shared/config.js"), "utf8"), context);
  for (const domain of domains) assert.ok(!context.GetBlockedConfig.TRACKER_DOMAINS.includes(domain));
});

test("Firefox uses compatible tracker and community blocking rules", () => {
  const manifest = readJson("manifest.json");
  const chromiumResources = manifest.declarative_net_request.rule_resources;
  const firefoxResources = manifest["firefox:declarative_net_request"].rule_resources;
  assert.deepEqual(
    firefoxResources.map(({ id, enabled }) => ({ id, enabled })),
    chromiumResources.map(({ id, enabled }) => ({ id, enabled }))
  );
  for (const chromiumResource of chromiumResources) {
    const firefoxResource = firefoxResources.find(resource => resource.id === chromiumResource.id);
    const expectedRules = readJson(chromiumResource.path);
    for (const rule of expectedRules) {
      if (rule.action.type !== "block") continue;
      assert.ok(rule.condition.resourceTypes.includes("webtransport"));
      rule.condition.resourceTypes = rule.condition.resourceTypes
        .filter(type => type !== "webtransport")
        .concat("beacon", "imageset", "web_manifest", "xml_dtd", "xslt");
    }
    assert.deepEqual(readJson(firefoxResource.path), expectedRules);
  }
});

test("community preference survives startup/update and stays independent of Decoy Mode", async () => {
  const localData = {};
  const initial = startBackground(localData);
  await initial.trigger("installed");
  assert.equal((await vm.runInContext("getReport(1)", initial.context)).unsafeDomainBlocking, false);
  await vm.runInContext("setUnsafeDomainBlocking(true)", initial.context);
  assert.equal(localData.getblockedUnsafeDomains, true);
  for (const eventName of ["startup", "installed"]) {
    const restarted = startBackground(localData);
    await restarted.trigger(eventName);
    assert.ok(restarted.enabledRulesets.has("getblocked_unsafe_domains"));
    await vm.runInContext("setDecoyMode(true)", restarted.context);
    assert.ok(restarted.enabledRulesets.has("getblocked_unsafe_domains"));
    assert.deepEqual([...restarted.disabledRules], [1]);
    await vm.runInContext("setUnsafeDomainBlocking(false)", restarted.context);
    assert.ok(restarted.enabledRulesets.has("getblocked_static_rules"));
    assert.equal(restarted.enabledRulesets.has("getblocked_unsafe_domains"), false);
    assert.deepEqual([...restarted.disabledRules], [1]);
    const disabledRestart = startBackground(localData);
    await disabledRestart.trigger(eventName);
    assert.equal(disabledRestart.enabledRulesets.has("getblocked_unsafe_domains"), false);
    await vm.runInContext("(async () => { await setDecoyMode(false); await setUnsafeDomainBlocking(true); })()", restarted.context);
  }
});

test("community setting rejects page senders and malformed values and handles update failures", async () => {
  const popupSender = { id: "test-extension", url: "chrome-extension://test-extension/popup/popup.html" };
  const localData = {};
  const background = startBackground(localData);
  for (const sender of [{}, { id: "other", url: popupSender.url },
    { id: "test-extension", url: "https://site.example.test/" }]) {
    const response = await background.message({ type: "SET_GETBLOCKED_UNSAFE_DOMAINS", enabled: true }, sender);
    assert.equal(response.ok, false);
  }
  for (const enabled of ["true", 1, null, undefined]) {
    const response = await background.message({ type: "SET_GETBLOCKED_UNSAFE_DOMAINS", enabled }, popupSender);
    assert.equal(response.ok, false);
  }
  assert.equal(localData.getblockedUnsafeDomains, undefined);
  const enabledResponse = await background.message({ type: "SET_GETBLOCKED_UNSAFE_DOMAINS", enabled: true }, popupSender);
  assert.equal(enabledResponse.ok, true);
  assert.equal(enabledResponse.configuration.enabled, true);
  background.rejectRules();
  const failed = await background.message({ type: "SET_GETBLOCKED_UNSAFE_DOMAINS", enabled: false }, popupSender);
  assert.equal(failed.ok, false);
  assert.equal(localData.getblockedUnsafeDomains, true);
  assert.ok(background.enabledRulesets.has("getblocked_unsafe_domains"));
  assert.equal(background.warnings.length, 1);
  const storageFailure = startBackground({});
  storageFailure.rejectStorage();
  await assert.rejects(vm.runInContext("setUnsafeDomainBlocking(true)", storageFailure.context),
    error => error.message === "Simulated storage failure");
  assert.equal(storageFailure.enabledRulesets.has("getblocked_unsafe_domains"), false);
});

function createReportWorker() {
  const data = { getblockedDecoyMode: true };
  const { context, message: send } = startBackground(data);
  let writes = 0, now = 1000;
  context.performance = { now: () => now };
  const originalSet = context.chrome.storage.local.set;
  context.chrome.storage.local.set = (items, callback) => {
    writes++;
    originalSet(items, callback);
  };
  return { data, send, context, writes: () => writes, advance(ms) { now += ms; },
    settled: () => vm.runInContext("updateQueue", context) };
}

const frame = { id: "test-extension", tab: { id: 3 }, url: "https://page.example/", documentLifecycle: "active" };
const popup = { id: "test-extension", url: `chrome-extension://test-extension/popup/popup.html` };
const batch = { type: "GETBLOCKED_DECOYED_REQUESTS", count: 3, domains: ["api.segment.io"] };

test("worker reserves settings and tab report access for the popup", async () => {
  const worker = createReportWorker();
  for (const [message, sender] of [
    [{ type: "SET_GETBLOCKED_DECOY_MODE", enabled: true }, frame],
    [{ type: "SET_GETBLOCKED_DECOY_MODE", enabled: "true" }, popup],
    [{ type: "SET_GETBLOCKED_DECOY_MODE", enabled: true }, { ...popup, id: "another-extension" }],
    [{ type: "GETBLOCKED_REPORT", tabId: 3 }, frame],
    [{ type: "GETBLOCKED_REPORT", tabId: -1 }, popup]
  ]) assert.equal((await worker.send(message, sender)).ok, false);
  assert.equal(worker.writes(), 0);
});

test("worker only counts bounded catalog batches from active extension frames", async () => {
  const worker = createReportWorker();
  for (const [message, sender] of [
    [batch, popup], [batch, { ...frame, documentLifecycle: "cached" }],
    [batch, { ...frame, frameId: 0, documentLifecycle: undefined }],
    [batch, { ...frame, id: "foreign" }], [{ ...batch, domains: ["unknown.example"] }, frame],
    [{ ...batch, count: 65 }, frame], [{ ...batch, count: 0 }, frame], [{ ...batch, count: "1" }, frame],
    [{ ...batch, domains: [] }, frame]
  ]) assert.equal((await worker.send(message, sender)).ok, false);
  await worker.settled();
  assert.equal(worker.writes(), 0);
  await Promise.all(Array.from({ length: 6 }, () => worker.send(batch, frame)));
  await worker.settled();
  assert.equal(worker.data.getblockedTabStats[3].decoyedRequests, 12);
  assert.equal(worker.writes(), 4);
  worker.advance(1000);
  await worker.send(batch, frame);
  await worker.settled();
  assert.equal(worker.data.getblockedTabStats[3].decoyedRequests, 15);
  worker.data.getblockedDecoyMode = false;
  await worker.send(batch, frame);
  await worker.settled();
  assert.equal(worker.writes(), 5);
});

test("Firefox Decoy reports require a matching current frame", async () => {
  const worker = createReportWorker();
  worker.context.chrome.runtime.getURL = file => `moz-extension://test-extension/${file}`;
  const sender = { ...frame, frameId: 0, documentLifecycle: undefined, documentId: "current-document" };
  const currentFrame = { url: sender.url, documentId: sender.documentId, errorOccurred: false };
  let foundFrame = currentFrame;
  let lookups = 0;
  worker.context.chrome.webNavigation.getFrame = async ({ tabId, frameId }) => {
    assert.equal(tabId, sender.tab.id);
    assert.equal(frameId, sender.frameId);
    lookups++;
    if (foundFrame instanceof Error) throw foundFrame;
    return foundFrame;
  };

  for (const invalidSender of [
    { ...sender, id: "foreign" },
    { ...sender, frameId: -1 },
    { ...sender, url: undefined },
    { ...sender, documentLifecycle: "cached" }
  ]) {
    assert.equal((await worker.send(batch, invalidSender)).ok, false);
  }
  assert.equal(lookups, 0);

  assert.equal((await worker.send(batch, sender)).ok, true);
  await worker.settled();
  assert.equal(worker.data.getblockedTabStats[3].decoyedRequests, 3);

  // Firefox versions before documentId support can still verify the current URL.
  foundFrame = { url: sender.url, errorOccurred: false };
  worker.advance(1000);
  assert.equal((await worker.send(batch, { ...sender, documentId: undefined })).ok, true);
  await worker.settled();
  assert.equal(worker.data.getblockedTabStats[3].decoyedRequests, 6);

  for (const staleFrame of [
    { ...currentFrame, url: "https://other.example/" },
    { ...currentFrame, documentId: "different-document" },
    { ...currentFrame, errorOccurred: true },
    null,
    new Error("Frame no longer exists")
  ]) {
    foundFrame = staleFrame;
    worker.advance(1000);
    await worker.send(batch, sender);
    await worker.settled();
    assert.equal(worker.data.getblockedTabStats[3].decoyedRequests, 6);
  }
  assert.equal(worker.writes(), 2);
});
