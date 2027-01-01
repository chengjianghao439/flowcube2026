// Flow API 客户端：小满只走极序正式 REST API，透传当前登录员工 JWT 与 X-Client-Id。
// 错误严格分三类：
//  - business: 确定性业务拒绝（4xx 带结构化明细）→ 原样回传模型/用户，可调整或停步
//  - unknown:  超时/断网/5xx → 写操作可能已落库，必须查询回执，严禁换键重试
//  - auth:     401/403 → 权限或仓库范围拒绝，如实告知
export class FlowError extends Error {
  constructor(kind, { status = 0, code = null, message = '', data = null } = {}) {
    super(message || kind);
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export class FlowClient {
  constructor(baseUrl, token, { clientId, companyId, signal } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '');
    this.token = token;
    this.clientId = clientId;
    this.companyId = companyId;
    this.signal = signal || null;
  }

  async request(method, path, { body, requestKey, companyId, timeoutMs = 20000, signal } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const parentSignal = signal || this.signal;
    const onParentAbort = () => ctrl.abort(parentSignal?.reason || new Error('ABORTED'));
    if (parentSignal) {
      if (parentSignal.aborted) onParentAbort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    let res;
    let payload;
    let invalidBody = false;
    const effectiveCompanyId = companyId ?? this.companyId;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
          ...(this.clientId ? { 'X-Client-Id': this.clientId } : {}),
          ...(requestKey ? { 'X-Request-Key': requestKey } : {}),
          ...(effectiveCompanyId != null ? { 'X-Company-Id': String(effectiveCompanyId) } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      try {
        payload = await res.json();
      } catch (error) {
        if (ctrl.signal.aborted) throw error;
        invalidBody = true;
      }
    } catch (e) {
      if (parentSignal?.aborted) {
        const abortErr = new Error('请求已取消');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      throw new FlowError('unknown', { message: `网络异常（${e.name}），结果未知` });
    } finally {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }

    if (res.status >= 500 || res.status === 408 || res.status === 429 || (res.ok && res.status !== 204 &&
        (invalidBody || !payload || typeof payload !== 'object' || (!Object.hasOwn(payload, 'data') && payload.success !== false)))) {
      throw new FlowError('unknown', { status: res.status, message: payload?.message || `服务异常 ${res.status}，结果未知` });
    }
    if (res.status === 401 || res.status === 403) {
      throw new FlowError('auth', { status: res.status, code: payload?.code, message: payload?.message || '无权限' });
    }
    if (res.status >= 400 || payload?.success === false) {
      throw new FlowError('business', {
        status: res.status,
        code: payload?.code,
        message: payload?.message || `请求被拒绝 ${res.status}`,
        data: payload?.data ?? null,
      });
    }
    return payload?.data;
  }

  stockFacts(productId, warehouseId) {
    const query = new URLSearchParams({ productId });
    if (warehouseId != null) query.set('warehouseId', warehouseId);
    return this.get('/api/assistant/stock-facts?' + query);
  }

  get(path, opts = {}) { return this.request('GET', path, opts); }
  post(path, body, opts = {}) { return this.request('POST', path, { body, ...opts }); }
  put(path, body, opts = {}) { return this.request('PUT', path, { body, ...opts }); }
  patch(path, body, opts = {}) { return this.request('PATCH', path, { body, ...opts }); }
  delete(path, opts = {}) { return this.request('DELETE', path, opts); }

  // 断网/5xx 后查原请求回执：GET /api/system/request-status/:key
  async requestStatus(requestKey, action) {
    if (!action) throw new Error('查询原请求回执必须指定领域 action');
    const receipt = await this.get(`/api/system/request-status/${encodeURIComponent(requestKey)}?action=${encodeURIComponent(action)}`);
    if (receipt?.status === 'not_found') return null;
    if (['success', 'failed', 'pending'].includes(receipt?.status)) return receipt;
    throw new FlowError('unknown', { message: '回执格式无法核对' });
  }
}

// 仅独立调试入口使用。正式入口由极序后端的已登录请求和 refreshActor 提供相同结构。
export async function resolveStandaloneActor(client) {
  const [me, scope] = await Promise.all([
    client.get('/api/auth/me'),
    client.get('/api/users/me/warehouse-scope'),
  ]);
  const isSuper = Number(me.roleId) === 1;
  const permissions = Array.isArray(me.permissions) ? me.permissions : [];
  if (!isSuper && !permissions.includes('assistant.use')) {
    throw new FlowError('auth', { status: 403, code: 'PERMISSION_DENIED', message: '当前账号无权使用小满。' });
  }
  // 仓库范围接口返回明细数组，是否不限仓以已认证的本人信息为准，不能从空表推断。
  const unrestricted = isSuper || me.hasUnrestrictedWarehouseScope === true;
  const warehouseIds = unrestricted ? null : (Array.isArray(scope) ? scope : [])
    .map(row => Number(row?.warehouseId)).filter(id => Number.isSafeInteger(id) && id > 0);
  return {
    id: Number(me.id ?? me.userId), username: me.username, realName: me.realName || me.username,
    roleId: Number(me.roleId), roleName: me.roleName, permissions,
    warehouseIds, unrestrictedWarehouseScope: unrestricted, isSuper,
  };
}
