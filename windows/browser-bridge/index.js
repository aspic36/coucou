"use strict";

// Generic visible-Firefox bridge for Coucou demo missions.
//
// Firefox speaks WebDriver BiDi on its debugging port (same wire pattern as
// the Facebook bridge's LibreWolf, but stock Firefox needs a *registered*
// profile: an unregistered --profile path hands off to the already-running
// instance and exits 0). This bridge therefore ensures a profile named
// PROFILE_NAME exists in ~/.mozilla/firefox/profiles.ini (via
// `firefox -CreateProfile`) and launches with `-P <name>`.
//
// The window stays visible (never headless unless COUCOU_BROWSER_HEADLESS=1):
// the user watches every action. Navigation is restricted to an allowlist of
// hosts (localhost by default, plus *.test when configured). Loopback only,
// token-authenticated like the other Coucou bridges.

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn, execFile } = require("child_process");

const DIR = __dirname;
const TOKEN_FILE = path.join(DIR, "token.txt");
const PORT = Number(process.env.COUCOU_BROWSER_PORT || 8767);
const DEBUG_PORT = Number(process.env.COUCOU_BROWSER_DEBUG_PORT || 9335);
const BROWSER = process.env.COUCOU_BROWSER_BIN || "/usr/bin/firefox";
const PROFILE_NAME = process.env.COUCOU_BROWSER_PROFILE || "coucou-browser";
const HEADLESS = process.env.COUCOU_BROWSER_HEADLESS === "1";
// Minimum dwell between visible actions (navigate/click/fill) so the user
// can actually watch each demo step instead of steps blinking past.
const MIN_PAUSE_MS = Math.max(0, Number(process.env.COUCOU_BROWSER_MIN_PAUSE_MS || 5000));
const MAX_BODY = 1024 * 1024;
const DEFAULT_MAX_CHARS = 6000;

const ALLOWED_HOSTS = (process.env.COUCOU_BROWSER_HOSTS || "127.0.0.1,localhost,*.test")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

process.umask(0o077);

function ensureToken() {
  try {
    const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (token) return token;
  } catch {}
  const token = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
  return token;
}

const TOKEN = ensureToken();
fs.chmodSync(TOKEN_FILE, 0o600);

function log(message) {
  console.log(`[browser] ${new Date().toISOString()} ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hostAllowed(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host) return false;
  for (const entry of ALLOWED_HOSTS) {
    if (entry.startsWith("*.")) {
      if (host.endsWith(entry.slice(1))) return true;
    } else if (host === entry) {
      return true;
    }
  }
  return false;
}

function assertAllowedUrl(urlString) {
  let url;
  try {
    url = new URL(String(urlString || ""));
  } catch {
    throw new Error(`Invalid URL: ${urlString}`);
  }
  if (url.protocol === "file:") return url;
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Scheme not allowed: ${url.protocol}`);
  }
  if (!hostAllowed(url.hostname)) {
    throw new Error(`Host not allowed: ${url.hostname} (allowlist: ${ALLOWED_HOSTS.join(", ")})`);
  }
  return url;
}

// --- Registered Firefox profile -------------------------------------------

function profilesIniPath() {
  return path.join(os.homedir(), ".mozilla", "firefox", "profiles.ini");
}

function profileRegistered() {
  try {
    const ini = fs.readFileSync(profilesIniPath(), "utf8");
    return ini.includes(`Name=${PROFILE_NAME}`);
  } catch {
    return false;
  }
}

function ensureProfile() {
  if (profileRegistered()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    log(`registering Firefox profile ${PROFILE_NAME}`);
    execFile(BROWSER, ["-CreateProfile", PROFILE_NAME], { timeout: 30000 }, (error) => {
      if (profileRegistered()) return resolve();
      reject(error || new Error(`Could not register Firefox profile ${PROFILE_NAME}`));
    });
  });
}

// --- Browser process + BiDi ------------------------------------------------

let proc = null;
let ws = null;
let context = null;
let nextId = 1;
let pending = new Map();
let stopping = false;
let launchQueue = Promise.resolve();
let lastError = null;
let lastActionAt = 0;

async function pace() {
  if (!lastActionAt || MIN_PAUSE_MS === 0) return;
  const wait = MIN_PAUSE_MS - (Date.now() - lastActionAt);
  if (wait > 0) await sleep(wait);
}

function markAction() {
  lastActionAt = Date.now();
}

function queueLaunch(task) {
  const run = launchQueue.then(task, task);
  launchQueue = run.catch(() => {});
  return run;
}

function portOpen() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: DEBUG_PORT });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(600);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function waitForPort(timeoutMs = 45000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!proc) throw new Error(`Firefox exited before its debugging port opened (${lastError || "no stderr"})`);
    if (await portOpen()) return;
    await sleep(300);
  }
  throw new Error("Firefox did not open its debugging port.");
}

function flattenContexts(list) {
  return (list || []).flatMap((item) => [item, ...flattenContexts(item.children)]);
}

async function chooseContext() {
  const tree = await send("browsingContext.getTree", {});
  const contexts = flattenContexts(tree.contexts).filter((item) => item.context);
  const found =
    contexts.find((item) => /^https?:\/\//i.test(item.url || "")) ||
    contexts.find((item) => /^file:\/\//i.test(item.url || "")) ||
    contexts[0];
  if (!found?.context) throw new Error("Firefox has no page to control.");
  context = found.context;
  return found;
}

function rejectPending(error) {
  for (const entry of pending.values()) entry.reject(error);
  pending.clear();
}

async function connect() {
  await waitForPort();
  const socket = new WebSocket(`ws://127.0.0.1:${DEBUG_PORT}/session`);
  ws = socket;
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Cannot connect to Firefox BiDi.")), {
      once: true,
    });
  });
  socket.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!message.id) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message || "Firefox BiDi error"));
    else entry.resolve(message.result);
  });
  socket.addEventListener("close", () => {
    if (ws === socket) {
      ws = null;
      context = null;
    }
    rejectPending(new Error("Firefox page closed."));
  });
  await opened;
  await send("session.new", { capabilities: {} });
  log("WebDriver BiDi session ready");
  await chooseContext();
  log("page context ready");
}

function send(method, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reject(new Error("Firefox is not connected."));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Firefox ${method} timed out.`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression, timeoutMs = 30000) {
  if (!context) throw new Error("Firefox has no page to control.");
  const result = await send(
    "script.evaluate",
    {
      expression: `JSON.stringify(${expression})`,
      target: { context },
      awaitPromise: true,
      resultOwnership: "none",
    },
    timeoutMs,
  );
  const value = result?.result;
  if (value?.type === "exception") {
    const details = value.exceptionDetails;
    throw new Error(details?.exception?.description || details?.text || "Page script failed.");
  }
  if (value?.type === "undefined") return undefined;
  const raw = value?.value;
  if (typeof raw !== "string") return raw ?? null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

async function waitForJs(expression, timeoutMs = 15000) {
  const until = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < until) {
    try {
      const value = await evaluate(expression, 5000);
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await sleep(400);
  }
  throw new Error(`Page did not become ready (${String(last || "timeout")}).`);
}

function watchBrowser(child) {
  proc = child;
  child.stderr.on("data", (chunk) => {
    const line = String(chunk).trim();
    if (!line) return;
    if (line.includes("WebDriver BiDi listening")) {
      log(line.slice(0, 200));
      return;
    }
    if (/Fontconfig|dbus|headless mode|thumbnails|channel error/.test(line)) return;
    lastError = line.slice(0, 300);
    log(line.slice(0, 300));
  });
  child.on("exit", (code, signal) => {
    if (proc === child) proc = null;
    if (!stopping) log(`Firefox exited (${signal || code})`);
  });
}

// The systemd user manager does not always carry DISPLAY/WAYLAND_DISPLAY
// (they can vanish across sessions), which would leave Firefox unable to
// open its window ("no DISPLAY environment variable specified"). Derive
// them from the live sockets when they are missing.
function ensureDisplayEnv() {
  if (!process.env.DISPLAY) {
    try {
      const entries = fs.readdirSync("/tmp/.X11-unix");
      const x = entries.find((e) => /^X\d+$/.test(e));
      if (x) process.env.DISPLAY = ":" + x.slice(1);
    } catch {}
  }
  if (!process.env.WAYLAND_DISPLAY) {
    try {
      const dir = `/run/user/${typeof process.getuid === "function" ? process.getuid() : ""}`;
      const entries = fs.readdirSync(dir);
      const locks = new Set(entries.filter((e) => e.endsWith("-lock")).map((e) => e.slice(0, -5)));
      const wl = entries.find((e) => /^wayland-\d+$/.test(e) && !locks.has(e));
      if (wl) process.env.WAYLAND_DISPLAY = wl;
    } catch {}
  }
}

async function launch() {
  await stopBrowser();
  stopping = false;
  lastError = null;
  ensureDisplayEnv();
  await ensureProfile();
  const args = [
    "--no-remote",
    "--new-instance",
    "-P",
    PROFILE_NAME,
    `--remote-debugging-port=${DEBUG_PORT}`,
    "--width",
    "1280",
    "--height",
    "900",
  ];
  if (HEADLESS) args.push("--headless");
  args.push("about:blank");
  log(`${HEADLESS ? "starting headless" : "opening visible"} Firefox profile=${PROFILE_NAME} debug=${DEBUG_PORT}`);
  const child = spawn(BROWSER, args, { stdio: ["ignore", "ignore", "pipe"] });
  watchBrowser(child);
  await connect();
  await waitForJs("document.readyState === 'complete'", 30000).catch(() => {});
  await sleep(600);
  return child;
}

async function stopBrowser() {
  stopping = true;
  if (ws) {
    try {
      ws.close();
    } catch {}
    ws = null;
    context = null;
  }
  rejectPending(new Error("Bridge stopping."));
  if (proc) {
    const child = proc;
    proc = null;
    try {
      child.kill("SIGTERM");
    } catch {}
    await sleep(600);
    try {
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {}
  }
}

async function ensureBrowser() {
  if (proc && ws && ws.readyState === WebSocket.OPEN) return;
  await queueLaunch(launch);
}

async function navigate(urlString) {
  const url = assertAllowedUrl(urlString);
  await pace();
  await ensureBrowser();
  if (!context) await chooseContext();
  const result = await send("browsingContext.navigate", {
    context,
    url: url.href,
    wait: "complete",
  });
  if (result?.error) throw new Error(result.error);
  await sleep(1200);
  markAction();
  return currentPage();
}

async function currentPage() {
  return evaluate(`({ url: location.href, title: document.title })`);
}

async function readText(maxChars) {
  const cap = Math.min(Math.max(Number(maxChars) || DEFAULT_MAX_CHARS, 500), 20000);
  const page = await evaluate(`(() => {
    const raw = (document.body ? document.body.innerText : "") || "";
    const text = raw.replace(/[ \\t]+/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim();
    const fields = Array.from(document.querySelectorAll("input, select, textarea")).slice(0, 30).map((el) => {
      let label = "";
      if (el.id) {
        const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lab) label = lab.innerText.trim().slice(0, 60);
      }
      if (!label && el.closest("label")) label = el.closest("label").innerText.trim().slice(0, 60);
      return {
        name: el.name || "",
        id: el.id || "",
        type: el.type || el.tagName.toLowerCase(),
        placeholder: (el.placeholder || "").slice(0, 60),
        label,
        options: el.tagName === "SELECT"
          ? Array.from(el.options).slice(0, 20).map((o) => ({
              label: String(o.textContent || "").trim().slice(0, 60),
              value: o.value,
            }))
          : undefined,
        value: el.type === "password" ? "***" : String(el.value || "").slice(0, 60),
      };
    });
    const links = Array.from(document.querySelectorAll("a[href], button, input[type=submit], input[type=button]"))
      .slice(0, 60)
      .map((el) => ({
        text: String(el.innerText || el.value || "").trim().replace(/\\s+/g, " ").slice(0, 80),
        href: el.href || "",
        tag: el.tagName.toLowerCase(),
        name: el.name || "",
        id: el.id || "",
      }))
      .filter((l) => l.text);
    return { url: location.href, title: document.title, text: text.slice(0, ${cap}), truncated: text.length > ${cap}, fields, links };
  })()`);
  return page;
}

const FIND_JS = `
function coucouNorm(s) { return String(s || "").trim().replace(/\\s+/g, " ").toLowerCase(); }
function coucouVisible(el) {
  const r = el.getBoundingClientRect();
  const st = window.getComputedStyle(el);
  return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
}
function coucouClickable() {
  return Array.from(document.querySelectorAll('a[href], button, input[type=submit], input[type=button], [role="button"]'))
    .filter((el) => coucouVisible(el) && !(el.disabled));
}
function coucouElText(el) {
  return coucouNorm(el.innerText || el.value || el.getAttribute("aria-label") || el.title || "");
}
function coucouFindByText(needle) {
  const n = coucouNorm(needle);
  const all = coucouClickable();
  const exact = all.filter((el) => coucouElText(el) === n);
  const pool = exact.length ? exact : all.filter((el) => coucouElText(el).includes(n));
  pool.sort((a, b) => coucouElText(a).length - coucouElText(b).length);
  return pool[0] || null;
}
function coucouFindField(spec) {
  let el = null;
  if (spec.selector) {
    try { el = document.querySelector(spec.selector); } catch (e) { throw new Error("Invalid selector: " + e.message); }
  }
  if (!el && spec.name) {
    el = document.querySelector('input[name="' + CSS.escape(spec.name) + '"], select[name="' + CSS.escape(spec.name) + '"], textarea[name="' + CSS.escape(spec.name) + '"]');
  }
  if (!el && spec.label) {
    const needle = coucouNorm(spec.label);
    const fields = Array.from(document.querySelectorAll("input, select, textarea")).filter((f) => coucouVisible(f));
    el = fields.find((f) => {
      let label = "";
      if (f.id) {
        const lab = document.querySelector('label[for="' + CSS.escape(f.id) + '"]');
        if (lab) label = lab.innerText;
      }
      if (!label && f.closest("label")) label = f.closest("label").innerText;
      return coucouNorm(label).includes(needle) || coucouNorm(f.placeholder).includes(needle);
    }) || null;
  }
  return el;
}
`;

async function click(action) {
  await pace();
  await ensureBrowser();
  const selector = action.selector ? String(action.selector) : "";
  const text = action.text ? String(action.text) : "";
  if (!selector && !text) throw new Error("click needs text or selector.");
  const result = await evaluate(`(() => {
    ${FIND_JS}
    const spec = { selector: ${JSON.stringify(selector)}, text: ${JSON.stringify(text)} };
    let el = null;
    if (spec.selector) {
      try { el = document.querySelector(spec.selector); } catch (e) { return { found: false, error: "Invalid selector: " + e.message }; }
    }
    if (!el) el = coucouFindByText(spec.text);
    if (!el) return { found: false };
    el.scrollIntoView({ block: "center" });
    const label = coucouElText(el).slice(0, 80);
    el.click();
    return { found: true, tag: el.tagName.toLowerCase(), text: label, href: el.href || "" };
  })()`);
  if (!result?.found) {
    throw new Error(result?.error || `No clickable element matching ${JSON.stringify({ text, selector })}`);
  }
  await sleep(1200);
  markAction();
  const page = await currentPage().catch(() => ({}));
  return { ok: true, clicked: result, page };
}

async function fill(action) {
  await pace();
  await ensureBrowser();
  const spec = {
    selector: action.selector ? String(action.selector) : "",
    name: action.name ? String(action.name) : "",
    label: action.label ? String(action.label) : "",
  };
  if (!spec.selector && !spec.name && !spec.label) throw new Error("fill needs selector, name or label.");
  const text = String(action.text ?? "");
  const result = await evaluate(`(() => {
    ${FIND_JS}
    const spec = ${JSON.stringify(spec)};
    const el = coucouFindField(spec);
    if (!el) return { found: false };
    if (el.tagName === "SELECT") {
      const want = ${JSON.stringify(text)};
      const normOpt = (s) => String(s || "").trim().replace(/\\s+/g, " ").toLowerCase();
      const opts = Array.from(el.options);
      const opt =
        opts.find((o) => normOpt(o.textContent) === normOpt(want)) ||
        opts.find((o) => o.value === want) ||
        opts.find((o) => normOpt(o.textContent).includes(normOpt(want))) ||
        null;
      if (!opt) return { found: true, tag: "select", name: el.name || "", value: el.value, matches: false };
      el.scrollIntoView({ block: "center" });
      el.focus();
      el.value = opt.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        found: true,
        tag: "select",
        name: el.name || "",
        type: "select-one",
        value: String(opt.textContent || "").trim().slice(0, 80),
        matches: el.value === opt.value,
      };
    }
    el.scrollIntoView({ block: "center" });
    el.focus();
    document.execCommand("selectAll", false, null);
    document.execCommand("insertText", false, ${JSON.stringify(text)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    const isPassword = el.type === "password";
    return {
      found: true,
      tag: el.tagName.toLowerCase(),
      name: el.name || "",
      type: el.type || "",
      value: isPassword ? "***" : String(el.value || "").slice(0, 80),
      matches: String(el.value || "") === ${JSON.stringify(text)},
    };
  })()`);
  if (!result?.found) throw new Error(`No field matching ${JSON.stringify(spec)}`);
  if (!result.matches) throw new Error(`Fill could not be verified (field reads back ${JSON.stringify(result.value)})`);
  let submitted = false;
  if (action.submit) {
    submitted = await evaluate(`(() => {
      const el = document.activeElement;
      const form = el && el.form ? el.form : document.querySelector("form");
      const btn = form ? form.querySelector('button[type=submit], input[type=submit], button:not([type])') : null;
      if (btn) { btn.click(); return "button"; }
      if (form) { form.requestSubmit ? form.requestSubmit() : form.submit(); return "form"; }
      return "";
    })()`).then((v) => Boolean(v)).catch(() => false);
    await sleep(1500);
  }
  markAction();
  const page = await currentPage().catch(() => ({}));
  return { ok: true, filled: result, submitted, page };
}

async function waitFor(action) {
  await ensureBrowser();
  const timeoutMs = Math.min(Math.max(Number(action.timeoutMs) || 15000, 1000), 60000);
  const until = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < until) {
    try {
      let ok = false;
      if (action.text) {
        const needle = JSON.stringify(String(action.text));
        ok = await evaluate(`Boolean((document.body && document.body.innerText.includes(${needle})) || document.title.includes(${needle}))`);
      } else if (action.selector) {
        ok = await evaluate(`Boolean(document.querySelector(${JSON.stringify(String(action.selector))}))`);
      } else if (action.expression) {
        ok = await evaluate(`Boolean(${String(action.expression)})`);
      } else {
        throw new Error("wait_for needs text, selector or expression.");
      }
      if (ok) return { ok: true };
      last = ok;
    } catch (error) {
      last = error;
    }
    await sleep(400);
  }
  throw new Error(`wait_for timed out (${String(last || "timeout")}).`);
}

// --- HTTP server -----------------------------------------------------------

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("Request body too large.");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function reply(res, code, value) {
  const body = JSON.stringify(value);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function route(req, res) {
  if (req.headers["x-coucou"] !== TOKEN) {
    reply(res, 401, { ok: false, error: "Unauthorized" });
    return;
  }
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  try {
    if (req.method === "GET" && url.pathname === "/status") {
      const running = Boolean(proc && ws && ws.readyState === WebSocket.OPEN);
      let page = null;
      if (running) page = await currentPage().catch(() => null);
      reply(res, 200, {
        ok: true,
        running,
        browser: BROWSER,
        profile: PROFILE_NAME,
        debugPort: DEBUG_PORT,
        headless: HEADLESS,
        hosts: ALLOWED_HOSTS,
        page,
        error: lastError,
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/open") {
      const input = await readBody(req);
      const page = await navigate(String(input.url || ""));
      await waitForJs("document.readyState === 'complete'", 15000).catch(() => {});
      const text = await readText(input.maxChars).catch((e) => ({ error: String(e.message || e) }));
      reply(res, 200, { ok: true, page, ...text });
      return;
    }
    if (req.method === "POST" && url.pathname === "/navigate") {
      const input = await readBody(req);
      const page = await navigate(String(input.url || ""));
      reply(res, 200, { ok: true, page });
      return;
    }
    if (req.method === "POST" && url.pathname === "/read_text") {
      const input = await readBody(req);
      await ensureBrowser();
      reply(res, 200, { ok: true, ...(await readText(input.maxChars)) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/click") {
      reply(res, 200, await click(await readBody(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/fill") {
      reply(res, 200, await fill(await readBody(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/wait_for") {
      reply(res, 200, await waitFor(await readBody(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/close") {
      await stopBrowser();
      reply(res, 200, { ok: true, closed: true });
      return;
    }
    reply(res, 404, { ok: false, error: "Not found" });
  } catch (error) {
    const message = String(error.message || error);
    log(`request ${req.method} ${url.pathname} failed: ${message}`);
    lastError = message;
    reply(res, 502, { ok: false, error: message });
  }
}

const server = http.createServer((req, res) => {
  void route(req, res);
});

async function shutdown() {
  log("shutting down");
  server.close();
  await stopBrowser();
  process.exit(0);
}

if (require.main === module) {
  server.listen(PORT, "127.0.0.1", () => {
    log(`listening on 127.0.0.1:${PORT}; Firefox profile ${PROFILE_NAME} (lazy start)`);
  });
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

module.exports = { hostAllowed, assertAllowedUrl };
