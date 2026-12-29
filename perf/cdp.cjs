// Minimal raw CDP client (browser-level, flattened sessions) over --remote-debugging-port.
const fs = require('fs');
class CDP {
  constructor(url) { this.url = url; this.id = 0; this.cbs = new Map(); this.listeners = []; }
  static async fromUserDataDir(dir) {
    for (let i = 0; i < 150; i++) {
      try {
        const [port, p] = fs.readFileSync(dir + '/DevToolsActivePort', 'utf8').trim().split('\n');
        const c = new CDP(`ws://127.0.0.1:${port}${p}`); await c.open(); return c;
      } catch (e) { await new Promise(r => setTimeout(r, 100)); }
    }
    throw new Error('no DevToolsActivePort');
  }
  open() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(this.url); this.ws.onopen = () => res(); this.ws.onerror = rej;
      this.ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id && this.cbs.has(m.id)) { const { res, rej } = this.cbs.get(m.id); this.cbs.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); }
        else { for (const l of this.listeners) l(m); }
      };
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id; const msg = { id, method, params }; if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((res, rej) => { this.cbs.set(id, { res, rej }); setTimeout(() => { if (this.cbs.has(id)) { this.cbs.delete(id); rej(new Error(`CDP timeout ${method}`)); } }, 20000); });
  }
  on(fn) { this.listeners.push(fn); }
  async evalIn(sessionId, expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result.value;
  }
  close() { try { this.ws.close(); } catch {} }
}
module.exports = { CDP };
