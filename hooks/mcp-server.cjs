#!/usr/bin/env node
/**
 * OpenViking MCP Server for Claude Code
 *
 * Provides memory_recall, memory_store, memory_forget tools
 * that connect to the same OpenViking backend used by the OpenClaw plugin.
 *
 * Protocol: MCP stdio (JSON-RPC 2.0 over stdin/stdout)
 */

const OPENVIKING_BASE_URL = process.env.OPENVIKING_BASE_URL || "";
const OPENVIKING_API_KEY = process.env.OPENVIKING_API_KEY || "";
const OPENVIKING_AGENT_ID = process.env.OPENVIKING_AGENT_ID || "claude-code";
const OPENVIKING_TIMEOUT_MS = 15000;
const RECALL_LIMIT = 6;
const RECALL_SCORE_THRESHOLD = 0.15;
const RECALL_MAX_CONTENT_CHARS = 500;

// --- HTTP client ---

async function ovRequest(path, options = {}, agentId) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OPENVIKING_TIMEOUT_MS);
  try {
    const headers = {
      "Content-Type": "application/json",
      "X-API-Key": OPENVIKING_API_KEY,
      "X-OpenViking-Agent": agentId || OPENVIKING_AGENT_ID,
    };
    const res = await fetch(`${OPENVIKING_BASE_URL}${path}`, {
      ...options,
      headers: { ...headers, ...(options.headers || {}) },
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload.status === "error") {
      const code = payload.error?.code ? ` [${payload.error.code}]` : "";
      const message = payload.error?.message || `HTTP ${res.status}`;
      throw new Error(`OpenViking${code}: ${message}`);
    }
    return payload.result ?? payload;
  } finally {
    clearTimeout(timer);
  }
}

// --- Memory helpers ---

function clampScore(v) {
  if (typeof v !== "number" || Number.isNaN(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function dedupeMemories(items, limit, scoreThreshold) {
  const seen = new Set();
  const result = [];
  const sorted = [...items].sort((a, b) => clampScore(b.score) - clampScore(a.score));
  for (const item of sorted) {
    if (clampScore(item.score) < scoreThreshold) continue;
    if (item.level !== 2) continue;
    const key = (item.abstract || item.overview || "").trim().toLowerCase() || item.uri;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

const MEMORY_URI_RE = /^viking:\/\/(user|agent)\/(?:[^/]+\/)?memories(?:\/|$)/;
function isMemoryUri(uri) {
  return MEMORY_URI_RE.test(uri);
}

// --- Tool implementations ---

async function memoryRecall(params) {
  const { query } = params;
  const limit = params.limit || RECALL_LIMIT;
  const scoreThreshold = params.scoreThreshold ?? RECALL_SCORE_THRESHOLD;
  const targetUri = params.targetUri;
  const requestLimit = Math.max(limit * 4, 20);

  let allMemories;
  if (targetUri) {
    const result = await ovRequest("/api/v1/search/find", {
      method: "POST",
      body: JSON.stringify({ query, target_uri: targetUri, limit: requestLimit, score_threshold: 0 }),
    });
    allMemories = result.memories || [];
  } else {
    // Search ALL spaces (no target_uri) to avoid space-resolution mismatch
    const result = await ovRequest("/api/v1/search/find", {
      method: "POST",
      body: JSON.stringify({ query, limit: requestLimit, score_threshold: 0 }),
    });
    allMemories = result.memories || [];
  }

  const memories = dedupeMemories(allMemories, limit, scoreThreshold);
  if (memories.length === 0) {
    return { content: [{ type: "text", text: "No relevant OpenViking memories found." }] };
  }

  // Fetch full content for each memory
  const lines = [];
  for (const item of memories) {
    let content = item.abstract?.trim() || item.uri;
    if (item.level === 2) {
      try {
        const full = await ovRequest(`/api/v1/content/read?uri=${encodeURIComponent(item.uri)}`);
        if (typeof full === "string" && full.trim()) {
          content = full.trim();
        }
      } catch {}
    }
    if (content.length > RECALL_MAX_CONTENT_CHARS) {
      content = content.slice(0, RECALL_MAX_CONTENT_CHARS) + "...";
    }
    const score = (clampScore(item.score) * 100).toFixed(0);
    lines.push(`- [${item.category || "memory"}] ${content} (${score}%)`);
  }

  return {
    content: [{ type: "text", text: `Found ${memories.length} memories:\n\n${lines.join("\n")}` }],
  };
}

async function memoryStore(params) {
  const { text, sessionId } = params;
  const role = params.role || "user";
  const sid = sessionId || `claude-code-${Date.now()}`;

  await ovRequest(`/api/v1/sessions/${encodeURIComponent(sid)}/messages`, {
    method: "POST",
    body: JSON.stringify({ role, content: text }),
  });
  const commitResult = await ovRequest(`/api/v1/sessions/${encodeURIComponent(sid)}/commit?wait=true`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  const count = commitResult.memories_extracted || 0;
  return {
    content: [{ type: "text", text: `Stored in OpenViking session ${sid}, extracted ${count} memories.` }],
  };
}

async function memoryForget(params) {
  const { uri, query } = params;

  if (uri) {
    if (!isMemoryUri(uri)) {
      return { content: [{ type: "text", text: `Refusing to delete non-memory URI: ${uri}` }] };
    }
    await ovRequest(`/api/v1/fs?uri=${encodeURIComponent(uri)}&recursive=false`, { method: "DELETE" });
    return { content: [{ type: "text", text: `Forgotten: ${uri}` }] };
  }

  if (!query) {
    return { content: [{ type: "text", text: "Provide uri or query." }] };
  }

  const result = await ovRequest("/api/v1/search/find", {
    method: "POST",
    body: JSON.stringify({ query, limit: 20, score_threshold: 0 }),
  });
  const candidates = dedupeMemories(result.memories || [], 20, RECALL_SCORE_THRESHOLD)
    .filter((m) => isMemoryUri(m.uri));

  if (candidates.length === 0) {
    return { content: [{ type: "text", text: "No matching memories found." }] };
  }

  const top = candidates[0];
  if (candidates.length === 1 && clampScore(top.score) >= 0.85) {
    await ovRequest(`/api/v1/fs?uri=${encodeURIComponent(top.uri)}&recursive=false`, { method: "DELETE" });
    return { content: [{ type: "text", text: `Forgotten: ${top.uri}` }] };
  }

  const list = candidates
    .map((item) => `- ${item.uri} (${(clampScore(item.score) * 100).toFixed(0)}%)`)
    .join("\n");
  return {
    content: [{ type: "text", text: `Found ${candidates.length} candidates. Specify uri:\n${list}` }],
  };
}

// --- MCP Protocol ---

const TOOLS = [
  {
    name: "memory_recall",
    description: "Search long-term memories from OpenViking. Use when you need past user preferences, facts, decisions, or context from previous conversations.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "number", description: "Max results (default: 6)" },
        scoreThreshold: { type: "number", description: "Minimum score 0-1 (default: 0.15)" },
        targetUri: { type: "string", description: "Search scope URI (e.g. viking://user/memories)" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_store",
    description: "Store information in OpenViking long-term memory. Use to save important facts, preferences, decisions, or context for future recall.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Information to store" },
        role: { type: "string", description: "Session role (default: user)" },
        sessionId: { type: "string", description: "Session ID (auto-generated if omitted)" },
      },
      required: ["text"],
    },
  },
  {
    name: "memory_forget",
    description: "Delete a memory by URI, or search then delete when a strong match is found.",
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string", description: "Exact memory URI to delete" },
        query: { type: "string", description: "Search query to find memory" },
      },
    },
  },
];

const TOOL_HANDLERS = {
  memory_recall: memoryRecall,
  memory_store: memoryStore,
  memory_forget: memoryForget,
};

function makeResponse(id, result) {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function makeError(id, code, message) {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMessage(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case "initialize":
      return makeResponse(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "openviking", version: "1.0.0" },
      });

    case "notifications/initialized":
      return null; // no response needed

    case "tools/list":
      return makeResponse(id, { tools: TOOLS });

    case "tools/call": {
      const toolName = params?.name;
      const handler = TOOL_HANDLERS[toolName];
      if (!handler) {
        return makeError(id, -32601, `Unknown tool: ${toolName}`);
      }
      try {
        const result = await handler(params.arguments || {});
        return makeResponse(id, result);
      } catch (err) {
        return makeResponse(id, {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true,
        });
      }
    }

    case "ping":
      return makeResponse(id, {});

    default:
      if (id != null) {
        return makeError(id, -32601, `Method not found: ${method}`);
      }
      return null;
  }
}

// --- stdio transport ---

let buffer = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  buffer += chunk;
  let newlineIdx;
  while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newlineIdx).trim();
    buffer = buffer.slice(newlineIdx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      const response = await handleMessage(msg);
      if (response) {
        process.stdout.write(response + "\n");
      }
    } catch (err) {
      process.stderr.write(`MCP parse error: ${err.message}\n`);
    }
  }
});

process.stdin.on("end", () => process.exit(0));
