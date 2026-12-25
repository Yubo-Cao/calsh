// Minimal Chrome DevTools Protocol client over the browser-level WebSocket.
// Zero dependencies (Node 22+ provides global WebSocket and fetch). Uses flattened sessions.

export class CDP {
  static async connect(httpBase, { timeoutMs = 10000 } = {}) {
    const response = await fetch(new URL('/json/version', httpBase), { signal: AbortSignal.timeout(timeoutMs) });
    const { webSocketDebuggerUrl } = await response.json();
    const cdp = new CDP(webSocketDebuggerUrl);
    await cdp.open(timeoutMs);
    return cdp;
  }

  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    this.onclose = null;
  }

  open(timeoutMs) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      const timer = setTimeout(() => { reject(new Error('CDP connect timeout')); ws.close(); }, timeoutMs);
      this.ws = ws;
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP WebSocket error')); };
      ws.onclose = () => {
        this.closed = true;
        for (const { reject: fail, timer: t } of this.pending.values()) {
          clearTimeout(t);
          fail(new Error('CDP connection closed'));
        }
        this.pending.clear();
        this.onclose?.();
      };
      ws.onmessage = event => this.#dispatch(JSON.parse(event.data));
    });
  }

  #dispatch(message) {
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(Object.assign(new Error(`${entry.method}: ${message.error.message}`), { code: message.error.code }));
      } else {
        entry.resolve(message.result ?? {});
      }
      return;
    }
    for (const listener of this.listeners) {
      try { listener(message.method, message.params ?? {}, message.sessionId); } catch (error) { console.error('listener failed', error); }
    }
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method}: timeout`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async attach(targetId) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    return new Session(this, sessionId, targetId);
  }

  close() { try { this.ws?.close(); } catch { /* already closed */ } }
}

export class Session {
  constructor(cdp, sessionId, targetId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.targetId = targetId;
  }

  send(method, params = {}, timeoutMs) { return this.cdp.send(method, params, this.sessionId, timeoutMs); }

  async evaluate(expression, { timeoutMs = 30000, awaitPromise = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise, userGesture: true,
    }, timeoutMs);
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'exception';
      throw new Error(`page script failed: ${description.split('\n')[0].slice(0, 200)}`);
    }
    return result.result?.value;
  }

  // Pass secrets as JSON arguments so they never appear in script source or stack traces.
  async call(functionDeclaration, ...args) {
    const { result: global } = await this.send('Runtime.evaluate', { expression: 'globalThis' });
    try {
      const result = await this.send('Runtime.callFunctionOn', {
        functionDeclaration,
        objectId: global.objectId,
        arguments: args.map(value => ({ value })),
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
      if (result.exceptionDetails) throw new Error('page function failed');
      return result.result?.value;
    } finally {
      this.send('Runtime.releaseObject', { objectId: global.objectId }).catch(() => {});
    }
  }

  async detach() {
    try { await this.cdp.send('Target.detachFromTarget', { sessionId: this.sessionId }); } catch { /* target gone */ }
  }
}
