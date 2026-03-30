#!/usr/bin/env node
/**
 * OpenViking Auto-Capture Hook for Claude Code
 *
 * Runs on Stop: reads the latest conversation turn from the transcript,
 * sends it to OpenViking for memory extraction.
 * Mirrors the afterTurn auto-capture behavior of the OpenClaw plugin.
 */

const fs = require("fs");
const readline = require("readline");

const OPENVIKING_BASE_URL = process.env.OPENVIKING_BASE_URL || "";
const OPENVIKING_API_KEY = process.env.OPENVIKING_API_KEY || "";
const OPENVIKING_AGENT_ID = process.env.OPENVIKING_AGENT_ID || "claude-code";
const TIMEOUT_MS = 10000;
const CAPTURE_MAX_LENGTH = 24000;
const MIN_CAPTURE_LENGTH = 10;
const MIN_CAPTURE_TURNS = 2;
const MIN_ASSISTANT_CHARS = 50;

// Skip patterns
const COMMAND_RE = /^\/[a-z0-9_-]{1,64}\b/i;
const NON_CONTENT_RE = /^[\p{P}\p{S}\s]+$/u;
const RELEVANT_MEMORIES_RE = /<relevant-memories>[\s\S]*?<\/relevant-memories>/gi;
const METADATA_BLOCK_RE = /(?:^|\n)\s*(?:Conversation info|Conversation metadata)\s*(?:\([^)]+\))?\s*:\s*```[\s\S]*?```/gi;
const QUESTION_ONLY_RE = /^[?？\s]*$/;

// Memory trigger keywords for keyword mode (we use semantic mode by default)
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

function sanitize(text) {
  return text
    .replace(RELEVANT_MEMORIES_RE, " ")
    .replace(METADATA_BLOCK_RE, " ")
    .replace(/\u0000/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function shouldCapture(text) {
  if (!text || text.length < MIN_CAPTURE_LENGTH) return false;
  if (text.length > CAPTURE_MAX_LENGTH) return false;
  if (COMMAND_RE.test(text)) return false;
  if (NON_CONTENT_RE.test(text)) return false;
  if (QUESTION_ONLY_RE.test(text)) return false;
  return true;
}

async function ovRequest(path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${OPENVIKING_BASE_URL}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": OPENVIKING_API_KEY,
        "X-OpenViking-Agent": OPENVIKING_AGENT_ID,
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    return payload.result ?? payload;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read the last N lines from a JSONL transcript file to extract
 * the most recent user + assistant messages.
 */
async function readRecentMessages(transcriptPath, maxLines = 50) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];

  const messages = [];
  const lines = [];

  // Read last maxLines from file
  const fileStream = fs.createReadStream(transcriptPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  for await (const line of rl) {
    lines.push(line);
    if (lines.length > maxLines * 2) {
      lines.splice(0, lines.length - maxLines);
    }
  }

  // Parse JSONL entries and extract user/assistant messages
  for (const line of lines.slice(-maxLines)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      // Claude Code transcript format: look for message entries
      if (entry.type === "human" || entry.type === "user") {
        const text = extractText(entry);
        if (text) messages.push({ role: "user", text });
      } else if (entry.type === "assistant") {
        const text = extractText(entry);
        if (text) messages.push({ role: "assistant", text });
      } else if (entry.role === "user" || entry.role === "human") {
        const text = extractText(entry);
        if (text) messages.push({ role: "user", text });
      } else if (entry.role === "assistant") {
        const text = extractText(entry);
        if (text) messages.push({ role: "assistant", text });
      }
      // Also handle message wrapper format
      if (entry.message) {
        const msg = entry.message;
        const role = msg.role === "human" ? "user" : msg.role;
        if (role === "user" || role === "assistant") {
          const text = extractText(msg);
          if (text) messages.push({ role, text });
        }
      }
    } catch {
      // skip unparseable lines
    }
  }

  return messages;
}

function extractText(obj) {
  if (typeof obj.content === "string") return obj.content.trim();
  if (typeof obj.text === "string") return obj.text.trim();
  if (Array.isArray(obj.content)) {
    const parts = [];
    for (const block of obj.content) {
      if (typeof block === "string") parts.push(block);
      else if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
    return parts.join("\n").trim();
  }
  return "";
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let data;
  try {
    data = JSON.parse(input);
  } catch {
    process.exit(0);
  }

  const transcriptPath = data.transcript_path;
  const sessionId = data.session_id || `claude-code-${Date.now()}`;

  // Use session_id as the OV session ID for 1:1 mapping (like OpenClaw plugin)
  const ovSessionId = `cc-${sessionId}`;

  // Read recent messages from transcript
  const messages = await readRecentMessages(transcriptPath);
  if (messages.length === 0) {
    process.exit(0);
  }

  // Take the last few messages (current turn)
  const recentMessages = messages.slice(-6);

  // Quality gate: skip trivial conversations
  if (recentMessages.length < MIN_CAPTURE_TURNS) {
    process.exit(0);
  }

  // Quality gate: skip if assistant responses are too short
  const assistantText = recentMessages
    .filter((m) => m.role === "assistant")
    .map((m) => m.text)
    .join("");
  if (assistantText.length < MIN_ASSISTANT_CHARS) {
    process.exit(0);
  }

  // Build turn text
  const turnTexts = recentMessages.map((m) => `[${m.role}]: ${m.text}`);
  const turnText = turnTexts.join("\n");
  const sanitized = sanitize(turnText);

  if (!shouldCapture(sanitized)) {
    process.exit(0);
  }

  // Truncate if needed
  const captureText = sanitized.length > CAPTURE_MAX_LENGTH
    ? sanitized.slice(0, CAPTURE_MAX_LENGTH)
    : sanitized;

  try {
    // Send to OpenViking session
    await ovRequest(`/api/v1/sessions/${encodeURIComponent(ovSessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ role: "user", content: captureText }),
    });

    // Commit session to extract memories
    await ovRequest(`/api/v1/sessions/${encodeURIComponent(ovSessionId)}/commit?wait=false`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  } catch {
    // Silently fail - don't block the user
  }

  process.exit(0);
}

main().catch(() => process.exit(0));
