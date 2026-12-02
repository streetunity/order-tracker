// api/src/mcp/protocol.js
//
// Minimal, dependency-free MCP server core: the stateless JSON-RPC subset a
// tools-only server needs over Streamable HTTP with JSON responses.
//   initialize, ping, tools/list, tools/call, notifications/* (ack only),
//   resources/list + prompts/list (empty), logging/setLevel (no-op).

import { parseShape, shapeToJsonSchema, ValidationError } from './schema.js';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST = SUPPORTED_PROTOCOL_VERSIONS[0];

export class ToolRegistry {
  constructor() { this.tools = new Map(); }

  // Same call shape as the official SDK's McpServer.registerTool.
  registerTool(name, config, handler) {
    if (this.tools.has(name)) throw new Error(`duplicate tool ${name}`);
    this.tools.set(name, { name, config, handler });
  }

  list() {
    return [...this.tools.values()].map(({ name, config }) => ({
      name,
      ...(config.title ? { title: config.title } : {}),
      description: config.description,
      inputSchema: shapeToJsonSchema(config.inputSchema || {}),
      ...(config.annotations ? { annotations: config.annotations } : {}),
      ...(config._meta ? { _meta: config._meta } : {}),
    }));
  }
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });

// Returns a JSON-RPC response object, or null for notifications.
export async function handleMessage(msg, { registry, serverInfo, instructions }) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    // A response object from the client (no method) needs no reply.
    if (msg && msg.jsonrpc === '2.0' && msg.method === undefined && ('result' in msg || 'error' in msg)) return null;
    return rpcError(msg?.id, -32600, 'Invalid Request');
  }

  const isNotification = msg.id === undefined || msg.id === null;
  if (isNotification) return null;

  const { id, method, params = {} } = msg;
  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo,
        instructions,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: registry.list() });
    case 'resources/list':
      return rpcResult(id, { resources: [] });
    case 'resources/templates/list':
      return rpcResult(id, { resourceTemplates: [] });
    case 'prompts/list':
      return rpcResult(id, { prompts: [] });
    case 'logging/setLevel':
      return rpcResult(id, {});
    case 'tools/call': {
      const tool = registry.tools.get(params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
      let args;
      try {
        args = parseShape(tool.config.inputSchema || {}, params.arguments);
      } catch (e) {
        if (e instanceof ValidationError) {
          return rpcResult(id, { isError: true, content: [{ type: 'text', text: `Invalid arguments: ${e.message}` }] });
        }
        throw e;
      }
      try {
        return rpcResult(id, await tool.handler(args));
      } catch (e) {
        console.error(`[MCP] tool ${params.name} threw:`, e);
        return rpcResult(id, { isError: true, content: [{ type: 'text', text: `Tool failed: ${e.message}` }] });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}
