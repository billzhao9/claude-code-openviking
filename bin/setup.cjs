#!/usr/bin/env node
/**
 * claude-openviking setup script
 *
 * Installs hooks + MCP server config for Claude Code.
 * Usage:
 *   npx claude-openviking                          # interactive setup
 *   npx claude-openviking --url http://... --key xxx  # non-interactive
 *   npx claude-openviking --uninstall              # remove
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");

const CLAUDE_DIR = path.join(os.homedir(), ".claude");
const HOOKS_DIR = path.join(CLAUDE_DIR, "hooks", "openviking");
const SETTINGS_PATH = path.join(CLAUDE_DIR, "settings.json");
const PKG_HOOKS_DIR = path.join(__dirname, "..", "hooks");

const args = process.argv.slice(2);
const isUninstall = args.includes("--uninstall");
const urlArg = args[args.indexOf("--url") + 1];
const keyArg = args[args.indexOf("--key") + 1];
const agentArg = args[args.indexOf("--agent") + 1];

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); }));
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

// --- Uninstall ---

function uninstall() {
  console.log("🗑️  Removing claude-openviking...\n");

  // Remove hooks dir
  if (fs.existsSync(HOOKS_DIR)) {
    fs.rmSync(HOOKS_DIR, { recursive: true });
    console.log("  ✅ Removed hooks directory");
  }

  // Remove hook entries from settings.json
  const settings = readJson(SETTINGS_PATH);
  if (settings?.hooks) {
    let changed = false;

    for (const event of ["UserPromptSubmit", "Stop"]) {
      if (Array.isArray(settings.hooks[event])) {
        const before = settings.hooks[event].length;
        settings.hooks[event] = settings.hooks[event].filter(
          (entry) => !JSON.stringify(entry).includes("openviking")
        );
        if (settings.hooks[event].length === 0) delete settings.hooks[event];
        if (settings.hooks[event]?.length !== before) changed = true;
      }
    }

    if (changed) {
      writeJson(SETTINGS_PATH, settings);
      console.log("  ✅ Removed hooks from settings.json");
    }
  }

  console.log("\n✅ Uninstalled. MCP server config (.mcp.json) left untouched — remove manually if needed.");
  process.exit(0);
}

// --- Install ---

async function install() {
  console.log("🦞 claude-openviking setup\n");
  console.log("This will install OpenViking memory integration for Claude Code:\n");
  console.log("  • Auto-recall: search memories before every message");
  console.log("  • Auto-capture: save conversation to OpenViking after every reply");
  console.log("  • MCP tools: memory_recall, memory_store, memory_forget\n");

  // Get config
  let baseUrl = urlArg;
  let apiKey = keyArg;
  let agentId = agentArg || "claude-code";

  if (!baseUrl) {
    baseUrl = await ask("OpenViking server URL (e.g. http://127.0.0.1:1933): ");
  }
  if (!baseUrl) {
    console.log("❌ URL is required. Aborting.");
    process.exit(1);
  }

  if (!apiKey) {
    apiKey = await ask("OpenViking API key (press Enter to skip): ");
  }

  if (!agentArg) {
    const ans = await ask(`Agent ID [${agentId}]: `);
    if (ans) agentId = ans;
  }

  console.log("\n📦 Installing...\n");

  // 1. Copy hooks
  fs.mkdirSync(HOOKS_DIR, { recursive: true });
  for (const file of ["auto-recall.cjs", "auto-capture.cjs", "mcp-server.cjs"]) {
    const src = path.join(PKG_HOOKS_DIR, file);
    const dst = path.join(HOOKS_DIR, file);
    fs.copyFileSync(src, dst);
    console.log(`  ✅ Copied ${file}`);
  }

  // 2. Patch hooks files with user's config
  for (const file of ["auto-recall.cjs", "auto-capture.cjs", "mcp-server.cjs"]) {
    const filePath = path.join(HOOKS_DIR, file);
    let content = fs.readFileSync(filePath, "utf8");
    // Replace default values
    content = content.replace(
      /const OPENVIKING_BASE_URL = process\.env\.OPENVIKING_BASE_URL \|\| "[^"]*"/,
      `const OPENVIKING_BASE_URL = process.env.OPENVIKING_BASE_URL || ${JSON.stringify(baseUrl)}`
    );
    content = content.replace(
      /const OPENVIKING_API_KEY = process\.env\.OPENVIKING_API_KEY \|\| "[^"]*"/,
      `const OPENVIKING_API_KEY = process.env.OPENVIKING_API_KEY || ${JSON.stringify(apiKey || "")}`
    );
    content = content.replace(
      /const OPENVIKING_AGENT_ID = process\.env\.OPENVIKING_AGENT_ID \|\| "[^"]*"/,
      `const OPENVIKING_AGENT_ID = process.env.OPENVIKING_AGENT_ID || ${JSON.stringify(agentId)}`
    );
    fs.writeFileSync(filePath, content, "utf8");
  }
  console.log("  ✅ Configured OpenViking connection");

  // 3. Update settings.json (add hooks)
  const settings = readJson(SETTINGS_PATH) || {};
  settings.hooks = settings.hooks || {};

  // UserPromptSubmit hook
  const recallHook = {
    matcher: "",
    hooks: [{
      type: "command",
      command: `node "${path.join(HOOKS_DIR, "auto-recall.cjs")}"`,
      timeout: 6000,
      statusMessage: "Recalling OpenViking memories..."
    }]
  };

  // Stop hook
  const captureHook = {
    matcher: "",
    hooks: [{
      type: "command",
      command: `node "${path.join(HOOKS_DIR, "auto-capture.cjs")}"`,
      timeout: 12000,
      async: true,
      statusMessage: "Capturing memories to OpenViking..."
    }]
  };

  // Add if not already present
  settings.hooks.UserPromptSubmit = settings.hooks.UserPromptSubmit || [];
  if (!JSON.stringify(settings.hooks.UserPromptSubmit).includes("openviking")) {
    settings.hooks.UserPromptSubmit.push(recallHook);
  }

  settings.hooks.Stop = settings.hooks.Stop || [];
  if (!JSON.stringify(settings.hooks.Stop).includes("openviking")) {
    settings.hooks.Stop.push(captureHook);
  }

  writeJson(SETTINGS_PATH, settings);
  console.log("  ✅ Added hooks to settings.json");

  // 4. Create .mcp.json in cwd (user can move it)
  const mcpConfig = {
    mcpServers: {
      openviking: {
        command: "node",
        args: [path.join(HOOKS_DIR, "mcp-server.cjs")],
        env: {
          OPENVIKING_BASE_URL: baseUrl,
          OPENVIKING_API_KEY: apiKey || "",
          OPENVIKING_AGENT_ID: agentId,
        }
      }
    }
  };

  const mcpPath = path.join(process.cwd(), ".mcp.json");
  if (!fs.existsSync(mcpPath)) {
    writeJson(mcpPath, mcpConfig);
    console.log(`  ✅ Created ${mcpPath}`);
  } else {
    const existing = readJson(mcpPath) || {};
    existing.mcpServers = existing.mcpServers || {};
    if (!existing.mcpServers.openviking) {
      existing.mcpServers.openviking = mcpConfig.mcpServers.openviking;
      writeJson(mcpPath, existing);
      console.log(`  ✅ Added openviking to existing ${mcpPath}`);
    } else {
      console.log(`  ⏭️  openviking already in ${mcpPath} — skipped`);
    }
  }

  console.log(`
✅ Setup complete!

Restart Claude Code to activate. You'll see:
  • "[OpenViking Auto-Recall]" context on every message
  • Conversations auto-saved to OpenViking
  • memory_recall / memory_store / memory_forget tools available

To uninstall: npx claude-openviking --uninstall
`);
}

// --- Main ---

if (isUninstall) {
  uninstall();
} else {
  install().catch((err) => {
    console.error("Setup failed:", err.message);
    process.exit(1);
  });
}
