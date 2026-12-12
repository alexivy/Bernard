#!/usr/bin/env node
/**
 * Instance MCP stdio bridge for native executors (e.g. codex-cli, antigravity-cli).
 *
 * Reads <instanceRoot>/config/mcp.json and reuses Pi's locked OAuth store
 * (<instanceRoot>/.bernard/pi/mcp-auth.json) without copying URLs, tokens,
 * cookies, or headers into executor configs or command-line arguments.
 *
 * Usage: node instance-mcp-stdio.mjs <instanceRoot> <serverName>
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const BERNARD_ROOT = process.env.BERNARD_SOURCE_ROOT
  ? resolve(process.env.BERNARD_SOURCE_ROOT)
  : resolve(SCRIPT_DIR, '../../../../..');
const NODE_MODULES = join(BERNARD_ROOT, 'node_modules');

const modUrl = rel => pathToFileURL(join(NODE_MODULES, rel)).href;

const [
  { McpClient, StdioTransport, StreamableHttpTransport, validateMcpServerConfig },
  { McpOAuthCredentialStore, createMcpAuthProvider },
  { FileAuthStorageBackend },
  { getConfigValueEnvVarNames, resolveConfigValueOrThrow, resolveHeadersOrThrow },
  { Server },
  { StdioServerTransport },
  { CallToolRequestSchema, ListToolsRequestSchema },
  { parseNativeEnv },
] = await Promise.all([
  import(modUrl('@earendil-works/pi-mcp/dist/index.js')),
  import(modUrl('@earendil-works/pi-coding-agent/dist/extensions/mcp/oauth.js')),
  import(modUrl('@earendil-works/pi-coding-agent/dist/core/auth-storage.js')),
  import(modUrl('@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js')),
  import(modUrl('@modelcontextprotocol/sdk/dist/esm/server/index.js')),
  import(modUrl('@modelcontextprotocol/sdk/dist/esm/server/stdio.js')),
  import(modUrl('@modelcontextprotocol/sdk/dist/esm/types.js')),
  import(pathToFileURL(join(BERNARD_ROOT, 'core/agent/runtime/native-environment.mjs')).href),
]);

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

function expandHome(value) {
  if (typeof value !== 'string') return value;
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  return value;
}

function collectSecrets(config) {
  const secrets = new Set();
  if (typeof config.url === 'string' && config.url.length >= 8) {
    secrets.add(config.url);
    try {
      const parsed = new URL(config.url);
      for (const value of parsed.searchParams.values()) {
        if (value.length >= 8) secrets.add(value);
      }
      if (parsed.password && parsed.password.length >= 4) secrets.add(parsed.password);
    } catch {}
  }
  for (const map of [config.headers, config.env]) {
    if (map && typeof map === 'object') {
      for (const value of Object.values(map)) {
        if (typeof value === 'string' && value.length >= 8) secrets.add(value);
      }
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

function sanitizeMessage(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && out.includes(secret)) out = out.split(secret).join('[redacted]');
  }
  return out;
}

function resolvePrivateInstanceFile(root, defaultRel, overrideValue, label) {
  const override = typeof overrideValue === 'string' ? overrideValue.trim() : '';
  const target = override ? resolve(override) : join(root, defaultRel);
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new Error(`${label}_must_be_private_file`);
  }
  const realTarget = realpathSync(target);
  if (override) {
    const rel = relative(root, realTarget);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error(`${label}_override_outside_instance`);
    }
  }
  return realTarget;
}

function hydrateMissingMcpEnv(root, rawConfig) {
  const referenced = new Set();
  const collectRefs = value => {
    if (typeof value !== 'string') return;
    for (const name of getConfigValueEnvVarNames(value)) referenced.add(name);
  };
  for (const map of [rawConfig?.headers, rawConfig?.env]) {
    if (map && typeof map === 'object') {
      for (const value of Object.values(map)) collectRefs(value);
    }
  }
  if (rawConfig?.oauth?.clientSecret) collectRefs(rawConfig.oauth.clientSecret);
  const missing = [...referenced].filter(key => process.env[key] === undefined);
  if (!missing.length) return;
  let envPath;
  try {
    envPath = resolvePrivateInstanceFile(root, join('config', '.env'), process.env.BERNARD_ENV_FILE, 'env_config');
  } catch {
    return;
  }
  if (!existsSync(envPath)) return;
  let values;
  try {
    values = parseNativeEnv(readFileSync(envPath, 'utf8'));
  } catch {
    return;
  }
  for (const key of missing) {
    if (Object.hasOwn(values, key) && typeof values[key] === 'string') {
      process.env[key] = values[key];
    }
  }
}

function formatBridgeError(serverName, err, secrets) {
  const raw = String(err?.message || err || 'unknown_error');
  if (err?.name === 'McpOAuthAuthorizationRequiredError' || /OAuth authorization requires user interaction/i.test(raw)) {
    const detail = `MCP 服务 "${serverName}" 的 OAuth 授权已失效或未登录，需要重新为 "${serverName}" 完成 OAuth 登录以刷新 .bernard/pi/mcp-auth.json（原始错误：${raw}）`;
    process.stderr.write(`[instance-mcp-stdio:${serverName}] ${sanitizeMessage(detail, secrets)}\n`);
    return sanitizeMessage(detail, secrets);
  }
  return sanitizeMessage(raw, secrets);
}

function loadServerEntry(instanceRoot, serverName) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(serverName)) {
    throw new Error('invalid_server_name');
  }
  const root = realpathSync(resolve(instanceRoot));
  const configPath = resolvePrivateInstanceFile(root, join('config', 'mcp.json'), process.env.BERNARD_MCP_FILE, 'mcp_config');
  const parsed = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  const raw = parsed?.mcpServers?.[serverName];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`mcp_server_not_found:${serverName}`);
  }
  if (raw.enabled === false || raw.disabled === true) {
    throw new Error(`mcp_server_disabled:${serverName}`);
  }
  hydrateMissingMcpEnv(root, raw);
  const validated = validateMcpServerConfig(serverName, raw);
  if (validated.kind === 'invalid') {
    throw new Error(`mcp_server_invalid:${serverName}:${validated.error}`);
  }
  return { root, kind: validated.kind, config: validated.config };
}

function usesOAuth(config) {
  if (!('url' in config) || config.auth) return false;
  return !Object.keys(config.headers ?? {}).some(key => key.toLowerCase() === 'authorization');
}

function resolveOAuthSettings(serverName, config) {
  const oauth = config.oauth;
  if (!oauth) return {};
  return {
    clientId: oauth.clientId,
    clientSecret:
      oauth.clientSecret === undefined
        ? undefined
        : resolveConfigValueOrThrow(oauth.clientSecret, `MCP server "${serverName}" oauth.clientSecret`),
    callbackPort: oauth.callbackPort,
    callbackUrl: oauth.callbackUrl,
    scope: oauth.scope,
    clientName: oauth.clientName,
    clientRegistration: oauth.clientRegistration,
    authServerMetadataUrl: oauth.authServerMetadataUrl ? new URL(oauth.authServerMetadataUrl) : undefined,
  };
}

function isToolHidden(config, toolName) {
  if (Array.isArray(config.hiddenTools) && config.hiddenTools.includes(toolName)) return true;
  const exposure = config.toolExposure?.[toolName];
  return exposure === 'hidden' || exposure === 'off';
}

function pickToolMetadata(tool) {
  const out = {
    name: tool.name,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
  };
  if (tool.title !== undefined) out.title = tool.title;
  if (tool.description !== undefined) out.description = tool.description;
  if (tool.outputSchema !== undefined) out.outputSchema = tool.outputSchema;
  if (tool.annotations !== undefined) out.annotations = tool.annotations;
  return out;
}

async function main() {
  const [, , instanceRoot, serverName] = process.argv;
  if (!instanceRoot || !serverName) {
    process.stderr.write('Usage: instance-mcp-stdio.mjs <instanceRoot> <serverName>\n');
    process.exit(64);
  }

  const { root, kind, config } = loadServerEntry(instanceRoot, serverName);
  const secrets = collectSecrets(config);

  const piDir = join(root, '.bernard', 'pi');
  const authBackend = new FileAuthStorageBackend(join(piDir, 'mcp-auth.json'));
  const credentialStore = new McpOAuthCredentialStore(authBackend, piDir);

  let upstreamClient = null;
  let connecting = null;
  let cachedTools = null;

  async function ensureConnected() {
    if (upstreamClient && upstreamClient.connectionState === 'connected') {
      return upstreamClient;
    }
    if (connecting) return connecting;

    connecting = (async () => {
      let transport;
      if (kind === 'http') {
        const authProvider = usesOAuth(config)
          ? createMcpAuthProvider({
              serverUrl: config.url,
              store: credentialStore.forServer(serverName, config.url),
              settings: () => resolveOAuthSettings(serverName, config),
              onChallenge: () => {},
            })
          : undefined;
        const headers = config.headers
          ? resolveHeadersOrThrow(config.headers, `MCP server "${serverName}"`)
          : undefined;
        transport = new StreamableHttpTransport({
          url: config.url,
          headers,
          authProvider,
        });
      } else {
        const baseEnv = { ...process.env };
        for (const key of PROXY_KEYS) delete baseEnv[key];
        for (const [key, value] of Object.entries(config.env ?? {})) {
          baseEnv[key] = resolveConfigValueOrThrow(value, `MCP server "${serverName}" env "${key}"`);
        }
        transport = new StdioTransport({
          command: expandHome(config.command),
          args: config.args?.map(expandHome),
          cwd: resolve(root, expandHome(config.cwd ?? '.')),
          env: baseEnv,
          inheritEnv: false,
          stderr: 'pipe',
        });
      }

      const timeoutMs = (config.timeout ?? 90) * 1000;
      const client = new McpClient({
        name: 'bernard-instance-mcp-bridge',
        version: '1.0.0',
        requestTimeoutMs: timeoutMs,
        connectTimeoutMs: Math.min(timeoutMs, 60_000),
      });
      client.onClose(() => {
        if (upstreamClient === client) {
          upstreamClient = null;
          cachedTools = null;
        }
      });
      client.onError(err => {
        process.stderr.write(
          `[instance-mcp-stdio:${serverName}] upstream error: ${sanitizeMessage(err?.message || err, secrets)}\n`,
        );
      });
      await client.connect(transport);
      upstreamClient = client;
      return client;
    })().finally(() => {
      connecting = null;
    });

    return connecting;
  }

  async function listVisibleTools() {
    const client = await ensureConnected();
    const allTools = await client.listTools();
    const visible = allTools.filter(tool => !isToolHidden(config, tool.name)).map(pickToolMetadata);
    cachedTools = new Set(visible.map(tool => tool.name));
    return visible;
  }

  const server = new Server(
    { name: `bernard-instance-${serverName}`, version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const tools = await listVisibleTools();
      return { tools };
    } catch (err) {
      throw new Error(formatBridgeError(serverName, err, secrets));
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const toolName = request.params?.name;
    const args = request.params?.arguments ?? {};
    try {
      if (!toolName || isToolHidden(config, toolName)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Tool "${String(toolName || '')}" is not available.` }],
        };
      }
      if (!cachedTools) await listVisibleTools();
      if (!cachedTools.has(toolName)) {
        await listVisibleTools();
        if (!cachedTools.has(toolName)) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown tool "${toolName}" on server "${serverName}".` }],
          };
        }
      }
      const client = await ensureConnected();
      const result = await client.callTool(toolName, args);
      const out = { content: Array.isArray(result.content) ? result.content : [] };
      if (result.structuredContent !== undefined) out.structuredContent = result.structuredContent;
      if (result.isError !== undefined) out.isError = result.isError;
      return out;
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: formatBridgeError(serverName, err, secrets) }],
      };
    }
  });

  const shutdown = async () => {
    try {
      await upstreamClient?.close();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', shutdown);

  const stdioTransport = new StdioServerTransport();
  await server.connect(stdioTransport);
}

main().catch(err => {
  process.stderr.write(`[instance-mcp-stdio] fatal: ${String(err?.message || err)}\n`);
  process.exit(1);
});
