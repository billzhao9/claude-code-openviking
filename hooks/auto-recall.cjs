#!/usr/bin/env node
/**
 * OpenViking Auto-Recall Hook for Claude Code (v2 — Tiered)
 *
 * Runs on UserPromptSubmit: searches user + agent memory spaces,
 * merges results, injects top-3 as L1 overview + remainder as L0 abstract.
 */

const OPENVIKING_BASE_URL = process.env.OPENVIKING_BASE_URL || "";
const OPENVIKING_API_KEY = process.env.OPENVIKING_API_KEY || "";
const OPENVIKING_AGENT_ID = process.env.OPENVIKING_AGENT_ID || "claude-code";

// Recall parameters
const RECALL_TOKEN_BUDGET = 2000;
const RECALL_SCORE_THRESHOLD = 0.15;
const SEARCH_LIMIT_PER_SPACE = 20;
const L1_SLOTS = 3;
const L1_MAX_CHARS = 1200;
const L0_MAX_CHARS = 200;
const TIMEOUT_MS = 5000;
const MIN_QUERY_LENGTH = 5;

// Skip patterns
const COMMAND_RE = /^\/[a-z0-9_-]{1,64}\b/i;
const NON_CONTENT_RE = /^[\p{P}\p{S}\s]+$/u;

function clampScore(v) {
  if (typeof v !== "number" || Number.isNaN(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function estimateTokens(text) {
  return Math.ceil((text || "").length / 4);
}

async function ovFind(query, targetUri) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${OPENVIKING_BASE_URL}/api/v1/search/find`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": OPENVIKING_API_KEY,
        "X-OpenViking-Agent": OPENVIKING_AGENT_ID,
      },
      body: JSON.stringify({
        query,
        ...(targetUri ? { target_uri: targetUri } : {}),
        limit: SEARCH_LIMIT_PER_SPACE,
        score_threshold: 0,
      }),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) return [];
    return payload.result?.memories || payload.memories || [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  // Read stdin
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  let prompt;
  try {
    const data = JSON.parse(input);
    prompt = data.prompt || "";
  } catch {
    process.exit(0);
  }

  // Clean up the prompt text
  const queryText = prompt
    .replace(/<relevant-memories>[\s\S]*?<\/relevant-memories>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Skip if too short, is a command, or is pure punctuation
  if (
    queryText.length < MIN_QUERY_LENGTH ||
    COMMAND_RE.test(queryText) ||
    NON_CONTENT_RE.test(queryText)
  ) {
    process.exit(0);
  }

  // Split-space search: user memories + agent memories + global fallback
  const [userMems, agentMems, globalMems] = await Promise.all([
    ovFind(queryText, "viking://user/memories"),
    ovFind(queryText, "viking://agent/memories"),
    ovFind(queryText, null),
  ]);

  // Merge and deduplicate by URI (split-space results first, then global)
  const uriSet = new Set();
  const allMems = [];
  for (const item of [...userMems, ...agentMems, ...globalMems]) {
    if (uriSet.has(item.uri)) continue;
    uriSet.add(item.uri);
    allMems.push(item);
  }

  // Filter by score threshold and sort descending
  const scored = allMems
    .filter((m) => clampScore(m.score) >= RECALL_SCORE_THRESHOLD)
    .sort((a, b) => clampScore(b.score) - clampScore(a.score));

  // Deduplicate by abstract content
  const seen = new Set();
  const candidates = [];
  for (const item of scored) {
    const key = (item.abstract || item.overview || "").trim().toLowerCase() || item.uri;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(item);
  }

  if (candidates.length === 0) {
    process.exit(0);
  }

  // Build tiered injection lines within token budget
  let budgetRemaining = RECALL_TOKEN_BUDGET;
  const lines = [];

  for (let i = 0; i < candidates.length; i++) {
    if (budgetRemaining <= 0) break;
    const item = candidates[i];

    let content;
    if (i < L1_SLOTS) {
      // Top-N: use L1 overview for richer context
      content = (item.overview || item.abstract || item.uri).trim();
      if (content.length > L1_MAX_CHARS) {
        content = content.slice(0, L1_MAX_CHARS) + "...";
      }
    } else {
      // Remainder: use L0 abstract for broad coverage
      content = (item.abstract || item.uri).trim();
      if (content.length > L0_MAX_CHARS) {
        content = content.slice(0, L0_MAX_CHARS) + "...";
      }
    }

    const line = `- [${item.category || "memory"}] ${content}`;
    const lineTokens = estimateTokens(line);

    // First line always included even if over budget
    if (lineTokens > budgetRemaining && lines.length > 0) break;

    lines.push(line);
    budgetRemaining -= lineTokens;
  }

  if (lines.length === 0) {
    process.exit(0);
  }

  const memoryContext =
    "[OpenViking Auto-Recall] The following long-term memories may be relevant to this conversation:\n" +
    lines.join("\n");

  const output = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: memoryContext,
    },
  };

  process.stdout.write(JSON.stringify(output));
  process.exit(0);
}

main().catch(() => process.exit(0));
