const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export class SimpleMcpServer {
  constructor(serverInfo = { name: 'session-sync-bus', version: '0.1.0' }) {
    this.serverInfo = serverInfo;
    this.tools = new Map();
    this.resources = new Map();
    this.inFlight = 0;
    this.stdinEnded = false;
  }

  registerTool(definition, handler) {
    if (!definition || typeof definition.name !== 'string') {
      throw new Error('Tool definition requires a name');
    }
    this.tools.set(definition.name, { definition, handler });
  }

  registerResource(definition, handler) {
    if (!definition || typeof definition.uri !== 'string' || !definition.uri) {
      throw new Error('Resource definition requires a uri');
    }
    if (typeof handler !== 'function') {
      throw new Error('Resource handler must be a function');
    }
    const normalized = {
      uri: definition.uri,
      name: typeof definition.name === 'string' && definition.name ? definition.name : definition.uri,
    };
    if (typeof definition.description === 'string' && definition.description) {
      normalized.description = definition.description;
    }
    if (typeof definition.mimeType === 'string' && definition.mimeType) {
      normalized.mimeType = definition.mimeType;
    }
    if (definition._meta && typeof definition._meta === 'object' && !Array.isArray(definition._meta)) {
      normalized._meta = definition._meta;
    }
    this.resources.set(definition.uri, { definition: normalized, handler });
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const id = msg.id ?? null;
    const method = msg.method;

    // Notifications do not receive a JSON-RPC response
    if (!hasId) {
      return null;
    }

    if (typeof method !== 'string') {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: missing method' } };
    }

    if (method === 'initialize') {
      const protocolVersion = typeof msg.params?.protocolVersion === 'string' && msg.params.protocolVersion
        ? msg.params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {}, resources: {} },
          serverInfo: this.serverInfo,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'resources/list') {
      const resources = Array.from(this.resources.values()).map(({ definition }) => ({ ...definition }));
      return { jsonrpc: '2.0', id, result: { resources } };
    }

    if (method === 'resources/read') {
      const uri = typeof msg.params?.uri === 'string' ? msg.params.uri : '';
      const entry = this.resources.get(uri);
      if (!entry) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource: ${uri}` },
        };
      }
      try {
        const res = await entry.handler(uri);
        if (res && Array.isArray(res.contents)) {
          return {
            jsonrpc: '2.0',
            id,
            result: { contents: res.contents },
          };
        }
        const contentItem = {
          uri: res?.uri || entry.definition.uri,
          mimeType: res?.mimeType || entry.definition.mimeType || 'text/plain',
          text: String(res?.text ?? ''),
        };
        const meta = res?._meta ?? entry.definition._meta;
        if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
          contentItem._meta = meta;
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [contentItem],
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: `Resource read error: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
    }

    if (method === 'resources/templates/list') {
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    }

    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    }

    if (method === 'tools/list') {
      const tools = Array.from(this.tools.values()).map(({ definition }) => {
        const tool = {
          name: definition.name,
          description: definition.description || '',
          inputSchema: definition.inputSchema || { type: 'object', properties: {} },
        };
        if (typeof definition.title === 'string' && definition.title) {
          tool.title = definition.title;
        }
        if (definition._meta && typeof definition._meta === 'object' && !Array.isArray(definition._meta)) {
          tool._meta = definition._meta;
        }
        return tool;
      });
      return { jsonrpc: '2.0', id, result: { tools } };
    }

    if (method === 'tools/call') {
      const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const entry = this.tools.get(name);
      if (!entry) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        };
      }

      let args = {};
      const rawArgs = msg.params?.arguments;
      if (rawArgs === undefined || rawArgs === null) {
        args = {};
      } else if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        args = rawArgs;
      } else if (typeof rawArgs === 'string') {
        try {
          const parsed = JSON.parse(rawArgs);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            args = parsed;
          } else {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Invalid params: arguments for ${name} must be a JSON object` },
            };
          }
        } catch {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Invalid params: malformed JSON arguments for ${name}` },
          };
        }
      } else {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Invalid params: arguments for ${name} must be an object` },
        };
      }

      try {
        const res = await entry.handler(args);
        if (res && Array.isArray(res.content)) {
          const result = {
            content: res.content,
            isError: Boolean(res.isError),
          };
          if (res.structuredContent !== undefined) {
            result.structuredContent = res.structuredContent;
          }
          return {
            jsonrpc: '2.0',
            id,
            result,
          };
        }
        const result = {
          content: [{ type: 'text', text: String(res?.text ?? '') }],
          isError: Boolean(res?.isError),
        };
        if (res && res.structuredContent !== undefined) {
          result.structuredContent = res.structuredContent;
        }
        return {
          jsonrpc: '2.0',
          id,
          result,
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Tool error: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  listen(input = process.stdin, output = process.stdout, onExit) {
    let buffer = Buffer.alloc(0);
    let drainExitCalled = false;

    const triggerDrainExit = () => {
      if (drainExitCalled) return;
      drainExitCalled = true;
      if (onExit) onExit();
    };

    const writeResponse = (payload, useContentLength) => {
      if (!payload) return;
      const serialized = JSON.stringify(payload);
      if (useContentLength) {
        const byteLen = Buffer.byteLength(serialized, 'utf8');
        output.write(`Content-Length: ${byteLen}\r\n\r\n${serialized}`);
      } else {
        output.write(`${serialized}\n`);
      }
    };

    const dispatchRaw = (jsonText, useContentLength) => {
      let parsed;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        writeResponse(
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
          useContentLength
        );
        return;
      }

      this.inFlight += 1;
      const done = () => {
        this.inFlight -= 1;
        if (this.stdinEnded && this.inFlight === 0) {
          triggerDrainExit();
        }
      };

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          writeResponse(
            { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } },
            useContentLength
          );
          done();
          return;
        }
        Promise.all(parsed.map((item) => this.handleMessage(item)))
          .then((responses) => {
            const nonNull = responses.filter(Boolean);
            if (nonNull.length > 0) writeResponse(nonNull, useContentLength);
          })
          .finally(done);
        return;
      }

      this.handleMessage(parsed)
        .then((response) => {
          if (response) writeResponse(response, useContentLength);
        })
        .finally(done);
    };

    const drainBuffer = () => {
      while (buffer.length > 0) {
        // Trim leading whitespace/newlines
        let offset = 0;
        while (offset < buffer.length && (buffer[offset] === 0x0d || buffer[offset] === 0x0a || buffer[offset] === 0x20 || buffer[offset] === 0x09)) {
          offset += 1;
        }
        if (offset > 0) {
          buffer = buffer.subarray(offset);
        }
        if (buffer.length === 0) break;

        // Check for Content-Length / Content-Type framing
        const probe = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii').toLowerCase();
        if (/^(content-length|content-type):/i.test(probe)) {
          const crlfcrlf = buffer.indexOf('\r\n\r\n');
          const lflf = buffer.indexOf('\n\n');
          let headerEnd = -1;
          let sepLen = 0;
          if (crlfcrlf !== -1 && (lflf === -1 || crlfcrlf < lflf)) {
            headerEnd = crlfcrlf;
            sepLen = 4;
          } else if (lflf !== -1) {
            headerEnd = lflf;
            sepLen = 2;
          }
          if (headerEnd === -1) break;

          const headerStr = buffer.subarray(0, headerEnd).toString('ascii');
          const match = /content-length:\s*(\d+)/i.exec(headerStr);
          if (!match) {
            buffer = buffer.subarray(headerEnd + sepLen);
            continue;
          }
          const contentLength = Number.parseInt(match[1], 10);
          if (!Number.isFinite(contentLength) || contentLength < 0) {
            buffer = buffer.subarray(headerEnd + sepLen);
            continue;
          }
          const bodyStart = headerEnd + sepLen;
          if (buffer.length < bodyStart + contentLength) break;

          const jsonText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
          buffer = buffer.subarray(bodyStart + contentLength);
          dispatchRaw(jsonText, true);
          continue;
        }

        // Wait if buffer might still be receiving "Content-Length:" before first newline
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;

        const lineText = buffer.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
        buffer = buffer.subarray(nl + 1);
        if (lineText) {
          dispatchRaw(lineText, false);
        }
      }
    };

    input.on('data', (chunk) => {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      buffer = buffer.length === 0 ? bufChunk : Buffer.concat([buffer, bufChunk]);
      drainBuffer();
    });

    input.on('end', () => {
      this.stdinEnded = true;
      drainBuffer();
      if (this.inFlight === 0) {
        triggerDrainExit();
      }
    });
  }
}
