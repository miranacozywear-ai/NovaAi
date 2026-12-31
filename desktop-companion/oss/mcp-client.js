'use strict';

/**
 * NOVA AI — MCP (Model Context Protocol JSON-RPC 2.0) Stdio Client & Unified Tool Registry
 * Adapted from OpenJarvis `src/openjarvis/mcp/client.py`, `protocol.py`, & `tools/mcp_adapter.py`
 * Copyright The OpenJarvis Authors (Apache License, Version 2.0).
 *
 * Enables NOVA Desktop Companion to connect to real external MCP servers over stdio
 * (`initialize` protocolVersion 2025-03-26 -> `notifications/initialized` -> `tools/list` -> `tools/call`)
 * while strictly enforcing NOVA's preview & human approval gate on all external MCP calls.
 */

const { spawn } = require('child_process');
const readline = require('readline');

class MCPClient {
  constructor({ command, args = [], env = {}, name = 'mcp-server', timeoutMs = 15000 } = {}) {
    if (!command) throw new Error('MCPClient membutuhkan command.');
    this.command = command;
    this.args = Array.isArray(args) ? args : [];
    this.env = env;
    this.name = name;
    this.timeoutMs = timeoutMs;
    this._proc = null;
    this._rl = null;
    this._nextId = 1;
    this._pending = new Map();
    this._initialized = false;
    this._capabilities = {};
  }

  start() {
    if (this._proc) return;
    this._proc = spawn(this.command, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...this.env }
    });
    this._rl = readline.createInterface({ input: this._proc.stdout });
    this._rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); } catch (e) { return; }
      if (msg.id !== undefined && this._pending.has(msg.id)) {
        const entry = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`MCP Error ${msg.error.code || -1}: ${msg.error.message || 'Unknown error'}`));
        } else {
          entry.resolve(msg.result || {});
        }
      }
    });
    this._proc.on('exit', () => {
      for (const [, entry] of this._pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP server "${this.name}" keluar sebelum menjawab.`));
      }
      this._pending.clear();
      this._proc = null;
      this._initialized = false;
    });
  }

  _send(method, params = {}) {
    if (!this._proc) this.start();
    const id = this._nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`MCP timeout (${this.timeoutMs}ms) pada ${method}`));
      }, this.timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      this._proc.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    if (!this._proc) this.start();
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    this._proc.stdin.write(payload);
  }

  async initialize() {
    const res = await this._send('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'nova-ai', version: '2.1.0' }
    });
    this._initialized = true;
    this._capabilities = res.capabilities || {};
    this.notify('notifications/initialized', {});
    return res;
  }

  async listTools() {
    if (!this._initialized) await this.initialize();
    const res = await this._send('tools/list', {});
    const list = Array.isArray(res.tools) ? res.tools : [];
    return list.map(t => ({
      name: `mcp.${this.name}.${t.name}`,
      rawName: t.name,
      server: this.name,
      description: String(t.description || ''),
      inputSchema: t.inputSchema || { type: 'object', properties: {} },
      sensitive: true, // External MCP calls always require approval unless explicitly allowlisted
      source: 'mcp'
    }));
  }

  async callTool(rawName, args = {}) {
    if (!this._initialized) await this.initialize();
    const res = await this._send('tools/call', { name: rawName, arguments: args || {} });
    return res;
  }

  close() {
    for (const [, entry] of this._pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP client ditutup.'));
    }
    this._pending.clear();
    if (this._rl) { try { this._rl.close(); } catch (e) {} this._rl = null; }
    if (this._proc) { try { this._proc.kill(); } catch (e) {} this._proc = null; }
    this._initialized = false;
  }
}

/**
 * Unified Tool Registry (combines NOVA native tools + discovered MCP server tools).
 */
class ToolRegistry {
  constructor() {
    this._tools = new Map();
    this._mcpClients = new Map();
  }

  register(spec) {
    if (!spec || !spec.name) throw new Error('ToolSpec wajib memiliki name.');
    this._tools.set(spec.name, {
      name: spec.name,
      description: String(spec.description || ''),
      category: String(spec.category || 'core'),
      sensitive: Boolean(spec.sensitive),
      source: String(spec.source || 'native'),
      server: spec.server || null,
      rawName: spec.rawName || spec.name,
      inputSchema: spec.inputSchema || { type: 'object', properties: {} }
    });
  }

  get(name) {
    return this._tools.get(name) || null;
  }

  list() {
    return [...this._tools.values()];
  }

  async attachMcpServer(name, clientConfig) {
    const client = new MCPClient({ ...clientConfig, name });
    await client.initialize();
    const tools = await client.listTools();
    this._mcpClients.set(name, client);
    for (const t of tools) this.register(t);
    return tools;
  }

  async callMcpTool(qualifiedName, args = {}) {
    const spec = this.get(qualifiedName);
    if (!spec || spec.source !== 'mcp') throw new Error('Tool MCP tidak ditemukan: ' + qualifiedName);
    const client = this._mcpClients.get(spec.server);
    if (!client) throw new Error('MCP server tidak terhubung: ' + spec.server);
    return client.callTool(spec.rawName, args);
  }

  closeAll() {
    for (const client of this._mcpClients.values()) client.close();
    this._mcpClients.clear();
  }
}

module.exports = { MCPClient, ToolRegistry };
