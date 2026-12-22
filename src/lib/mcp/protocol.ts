/* ===========================================================================
   The Model Context Protocol, as much of it as this app needs: say who we
   are, list the tools, run one. Pure — the tools are passed in.

   TWO GENERATIONS. Until 2025-11-25 a client opened with `initialize`; from
   2026-07-28 there is no opening, each request names its version in `_meta`,
   and `server/discover` replaces it. Assistants are moving across at their
   own pace, so both are answered. Nothing is remembered between requests
   either way, which is what serverless needs.
   =========================================================================== */

export const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
const NEWEST_LEGACY = LEGACY[0]!;

const SERVER = { name: 'finance', title: 'Finance', version: '3.0.0' };
const CAPABILITIES = { tools: {} };
const VERSION_META = 'io.modelcontextprotocol/protocolVersion';

export type JsonSchema = {
  type: 'object';
  properties?: Record<string, { type?: string; enum?: readonly string[]; pattern?: string; description?: string }>;
  required?: readonly string[];
};

export type McpTool = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  /** False for the one tool that leaves something behind. */
  readOnly: boolean;
  run: (args: Record<string, unknown>) => Promise<string>;
};

/** Said to the assistant word for word; anything else thrown is not. */
export class ToolError extends Error {}

export type McpReply = { status: number; body: unknown };

type Id = string | number;

const failed = (status: number, id: Id | null, code: number, message: string, data?: unknown): McpReply =>
  ({ status, body: { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } } });

/** What is wrong with the arguments, in words the assistant can act on. */
export function checkArgs(schema: JsonSchema, args: Record<string, unknown>): string | null {
  const props = schema.properties ?? {};
  for (const name of schema.required ?? []) {
    if (args[name] === undefined || args[name] === null) return `"${name}" is required.`;
  }
  for (const [name, value] of Object.entries(args)) {
    const p = Object.hasOwn(props, name) ? props[name] : undefined;
    if (!p) return `There is no "${name}" here. Use: ${Object.keys(props).join(', ') || 'no arguments'}.`;
    if (p.type === 'string' && typeof value !== 'string') return `"${name}" must be text.`;
    if (p.type === 'number' && !(typeof value === 'number' && Number.isFinite(value))) return `"${name}" must be a number.`;
    if (p.type === 'integer' && !Number.isInteger(value)) return `"${name}" must be a whole number.`;
    if (p.enum && !p.enum.includes(value as string)) return `"${name}" must be one of: ${p.enum.join(', ')}.`;
    if (p.pattern && !new RegExp(p.pattern).test(value as string)) return `"${name}" is not in the right form: ${p.description ?? p.pattern}.`;
  }
  return null;
}

export async function handleMcp(
  message: unknown,
  headers: { get(name: string): string | null },
  ctx: { tools: McpTool[]; instructions: string },
): Promise<McpReply> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return failed(400, null, -32600, 'Send one JSON-RPC message.');
  }
  const m = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') return failed(400, null, -32600, 'Not a JSON-RPC request.');
  // A notification wants no answer, and none of them changes anything here.
  if (m.id === undefined) return { status: 202, body: null };
  if (typeof m.id !== 'string' && typeof m.id !== 'number') return failed(400, null, -32600, 'A request needs an id.');
  const id = m.id;

  const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Record<string, unknown>;
  const claimed = (params['_meta'] as Record<string, unknown> | undefined)?.[VERSION_META];
  const header = headers.get('mcp-protocol-version');
  const modern = claimed !== undefined || header === MODERN;
  const version = claimed ?? header;
  if (claimed !== undefined && header !== null && claimed !== header) {
    return failed(400, id, -32020, 'MCP-Protocol-Version does not match the request.');
  }
  if (m.method !== 'initialize' && version !== null && version !== MODERN && !LEGACY.includes(String(version))) {
    return failed(400, id, -32022, 'Unsupported protocol version', { supported: [MODERN, ...LEGACY], requested: version });
  }
  const named = headers.get('mcp-method');
  if (modern && named !== null && named !== m.method) return failed(400, id, -32020, 'Mcp-Method does not match the request.');

  const done = (result: Record<string, unknown>): McpReply => ({
    status: 200,
    body: {
      jsonrpc: '2.0',
      id,
      result: modern
        ? { resultType: 'complete', ...result, _meta: { 'io.modelcontextprotocol/serverInfo': SERVER } }
        : result,
    },
  });
  // The tools only change with a deploy, but the instructions name the day.
  const cache = modern ? { ttlMs: 5 * 60 * 1000, cacheScope: 'private' } : {};

  switch (m.method) {
    case 'initialize': {
      const asked = String(params['protocolVersion'] ?? '');
      return done({
        protocolVersion: LEGACY.includes(asked) ? asked : NEWEST_LEGACY,
        capabilities: CAPABILITIES,
        serverInfo: SERVER,
        instructions: ctx.instructions,
      });
    }
    case 'server/discover':
      return done({ supportedVersions: [MODERN, ...LEGACY], capabilities: CAPABILITIES, instructions: ctx.instructions, ...cache });
    case 'ping':
      return done({});
    case 'tools/list':
      return done({
        tools: ctx.tools.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: {
            title: t.title, readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: false,
          },
        })),
        ...cache,
      });
    case 'tools/call': {
      const tool = ctx.tools.find((t) => t.name === params['name']);
      if (!tool) return failed(modern ? 400 : 200, id, -32602, `Unknown tool: ${String(params['name'])}`);
      const args = (params['arguments'] ?? {}) as Record<string, unknown>;
      const say = (text: string, isError: boolean) => done({ content: [{ type: 'text', text }], isError });
      if (typeof args !== 'object' || Array.isArray(args)) return say('The arguments must be an object.', true);
      const wrong = checkArgs(tool.inputSchema, args);
      if (wrong) return say(wrong, true);
      try {
        return say(await tool.run(args), false);
      } catch (err) {
        if (err instanceof ToolError) return say(err.message, true);
        // Database errors name columns and sometimes rows: log, never send.
        console.error(`[mcp:${tool.name}]`, err instanceof Error ? err.message : err);
        return say('Something went wrong in the app and this could not be done.', true);
      }
    }
    default:
      return failed(modern ? 404 : 200, id, -32601, `Method not found: ${m.method}`);
  }
}
