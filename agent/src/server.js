// 独立模式 HTTP 包装（供本地调试；生产环境由 backend/src/modules/assistant/assistant.service.js 进程内加载 runtime.js）。
import { createServer } from 'node:http';
import { config } from './config.js';
import { FlowClient, createAgentRuntime } from './runtime.js';

const runtime = createAgentRuntime();

async function resolveActor(client) {
  const [me, scope] = await Promise.all([
    client.get('/api/auth/me'),
    client.get('/api/users/me/warehouse-scope'),
  ]);
  const warehouseIds = scope?.unrestricted ? null : (Array.isArray(scope?.warehouseIds) ? scope.warehouseIds.map(Number) : []);
  return {
    id: Number(me.id ?? me.userId),
    username: me.username,
    realName: me.realName || me.username,
    roleId: Number(me.roleId),
    roleName: me.roleName,
    permissions: Array.isArray(me.permissions) ? me.permissions : [],
    warehouseIds,
    unrestrictedWarehouseScope: warehouseIds === null,
    isSuper: Number(me.roleId) === 1,
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 32768) {
        reject(Object.assign(new Error('输入内容过长'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('请求正文须为有效 JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${config.host}:${config.port}`);
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ success: false, message: '请先登录极序 Flow' }));
    }
    const client = new FlowClient(config.flowBaseUrl, token, { clientId: req.headers['x-client-id'] });
    const actor = await resolveActor(client);
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJsonBody(req) : {};
    const query = Object.fromEntries(url.searchParams.entries());
    const data = await runtime.dispatch({ method: req.method, pathname: url.pathname, query, body, actor, client });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ success: true, data }));
  } catch (err) {
    const status = err?.status >= 400 && err?.status < 600 ? err.status : 500;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: false, code: err?.code || 'AGENT_ERROR', message: err?.message || '服务异常' }));
  }
});

server.listen(config.port, config.host, () => {
  console.log(`[xiaoman-v2] listening on http://${config.host}:${config.port}`);
});
