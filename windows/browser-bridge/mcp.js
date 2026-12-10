"use strict";

// MCP (stdio) front-end for the Coucou browser bridge.
//
// OpenCode launches this as a local MCP server ("coucou-browser"); the demo
// agent then drives the visible Firefox window through native tool calls:
//   browser_open, browser_navigate, browser_read_text, browser_click,
//   browser_fill, browser_wait_for, browser_status, browser_close
//
// Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout (MCP stdio
// transport). Logs go to stderr only — stdout is the protocol channel.

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const readline = require("readline");

const BRIDGE_URL = process.env.COUCOU_BROWSER_BRIDGE_URL || "http://127.0.0.1:8767";
const TOKEN_FILE =
  process.env.COUCOU_BROWSER_TOKEN_FILE ||
  path.join(os.homedir(), ".local", "share", "coucou", "browser-bridge", "token.txt");
const PROTOCOL_VERSION = "2024-11-05";

function log(message) {
  console.error(`[coucou-browser-mcp] ${message}`);
}

function readToken() {
  try {
    return fs.readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

function bridgeUnavailable(error) {
  return {
    content: [
      {
        type: "text",
        text:
          `Coucou browser bridge unavailable at ${BRIDGE_URL} (${error}). ` +
          `Start it with: systemctl --user start coucou-browser.service`,
      },
    ],
    isError: true,
  };
}

async function bridgeCall(method, route, body) {
  const token = readToken();
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const url = new URL(route, BRIDGE_URL);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method,
        headers: {
          "x-coucou": token,
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        },
        timeout: 120000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch {}
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed ?? { raw: text });
          else reject(new Error(parsed?.error || `bridge HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("bridge request timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function textResult(value) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] };
}

function errorResult(error) {
  const message = String(error?.message || error);
  const unavailable = /ECONNREFUSED|connect|socket|timed out/i.test(message);
  if (unavailable && /ECONNREFUSED|socket/i.test(message)) return bridgeUnavailable(message);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

const TOOLS = [
  {
    name: "browser_open",
    description:
      "Open (launching Firefox if needed) and navigate to a URL, then return the page text, form fields and links. " +
      "The Firefox window stays visible so the user watches the demo. Hosts are restricted to the bridge allowlist " +
      "(localhost / configured test domains).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "http(s) URL to open, e.g. http://127.0.0.1:8000/login" },
        maxChars: { type: "number", description: "Max characters of page text to return (default 6000)" },
      },
      required: ["url"],
    },
    run: async (a) => textResult(await bridgeCall("POST", "/open", { url: a.url, maxChars: a.maxChars })),
  },
  {
    name: "browser_navigate",
    description: "Navigate the current Firefox page to a URL and return the new page URL/title.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
    run: async (a) => textResult(await bridgeCall("POST", "/navigate", { url: a.url })),
  },
  {
    name: "browser_read_text",
    description:
      "Read the current page: URL, title, visible text, form fields (name/type/label/placeholder, password values masked) " +
      "and clickable links/buttons. Call this after every navigation or click to observe the result before deciding.",
    inputSchema: {
      type: "object",
      properties: { maxChars: { type: "number", description: "Max characters of page text (default 6000)" } },
    },
    run: async (a) => textResult(await bridgeCall("POST", "/read_text", { maxChars: a.maxChars })),
  },
  {
    name: "browser_click",
    description:
      "Click a visible element by its visible text (exact match preferred) or CSS selector. " +
      "Use read_text output to pick targets; verify the result with read_text afterwards.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Visible text of the link/button, e.g. \"Se connecter\"" },
        selector: { type: "string", description: "CSS selector (alternative to text)" },
      },
    },
    run: async (a) => textResult(await bridgeCall("POST", "/click", { text: a.text, selector: a.selector })),
  },
  {
    name: "browser_fill",
    description:
      "Fill a form field identified by CSS selector, input name, or visible label, then verify the value stuck. " +
      "Selects (<select>) are supported by option label or value — read_text lists their options. " +
      "Password values are never echoed back. Set submit=true to submit the enclosing form (button click if present). " +
      "Only fill local demo accounts; never enter real credentials.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        name: { type: "string", description: "Input name attribute, e.g. \"email\"" },
        label: { type: "string", description: "Visible label text, e.g. \"Mot de passe\"" },
        text: { type: "string", description: "Value to type" },
        submit: { type: "boolean", description: "Submit the form after filling" },
      },
      required: ["text"],
    },
    run: async (a) =>
      textResult(
        await bridgeCall("POST", "/fill", {
          selector: a.selector,
          name: a.name,
          label: a.label,
          text: a.text,
          submit: a.submit,
        }),
      ),
  },
  {
    name: "browser_wait_for",
    description:
      "Wait until the page contains text, matches a CSS selector, or a JS expression is truthy. " +
      "Use after clicks/navigations before reading the page.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        selector: { type: "string" },
        expression: { type: "string", description: "JS expression evaluated on the page" },
        timeoutMs: { type: "number" },
      },
    },
    run: async (a) => textResult(await bridgeCall("POST", "/wait_for", a)),
  },
  {
    name: "browser_status",
    description: "Report whether the Firefox demo window is running, its current page, and the allowed hosts.",
    inputSchema: { type: "object", properties: {} },
    run: async () => textResult(await bridgeCall("GET", "/status")),
  },
  {
    name: "browser_close",
    description: "Close the Firefox demo window. The bridge service itself keeps running.",
    inputSchema: { type: "object", properties: {} },
    run: async () => textResult(await bridgeCall("POST", "/close", {})),
  },
];

const toolsByName = new Map(TOOLS.map((t) => [t.name, t]));

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

async function handle(request) {
  const { id, method, params } = request;
  const isNotification = id === undefined || id === null;
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "coucou-browser", version: "1.0.0" },
        },
      });
      return;
    }
    if (method === "notifications/initialized" || method === "notifications/cancelled") return;
    if (method === "ping") {
      if (!isNotification) send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      send({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS.map(({ run, ...tool }) => tool) },
      });
      return;
    }
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments || {};
      const tool = toolsByName.get(name);
      if (!tool) {
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true },
        });
        return;
      }
      try {
        const result = await tool.run(args);
        send({ jsonrpc: "2.0", id, result });
      } catch (error) {
        send({ jsonrpc: "2.0", id, result: errorResult(error) });
      }
      return;
    }
    if (!isNotification) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (error) {
    if (!isNotification) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: String(error?.message || error) },
      });
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let request;
  try {
    request = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handle(request);
});

log(`ready (bridge ${BRIDGE_URL})`);
