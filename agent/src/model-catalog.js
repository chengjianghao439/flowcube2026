import { config } from './config.js';

export function isDeepSeek(baseUrl) {
  return typeof baseUrl === 'string' && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/i.test(baseUrl);
}
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(value);
const label = value => typeof value === 'string' && /^[\p{L}\p{N}._ +()-]{1,80}$/u.test(value) ? value.trim() : '';
const unavailable = () => Object.assign(new Error('该模型已不可用，请进入系统设置重新选择。'), {
  code:'MODEL_UNAVAILABLE',status:409,
});

// 只允许访问服务器配置的官方目录。并发读共享在途请求，设置页每次进入均发起新读取。
export function createModelCatalog(cfg = config.model, fetchImpl = fetch) {
  let cache;
  let pending;
  let expires = 0;
  async function load() {
    if (!cfg.apiKey || !cfg.baseUrl) throw Object.assign(new Error('小满模型服务未配置。'),{status:503,code:'MODEL_NOT_CONFIGURED'});
    const defaultId = validId(cfg.name) ? cfg.name : null;
    if (!isDeepSeek(cfg.baseUrl)) {
      return {defaultId, items:defaultId ? [{id:defaultId,name:defaultId,version:''}] : []};
    }
    try {
      const res = await fetchImpl(cfg.baseUrl.replace(/\/$/, '') + '/models', {
        headers:{ Authorization:'Bearer ' + cfg.apiKey, Accept:'application/json' },
        redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error();
      }
      const { data } = await res.json();
      if (!Array.isArray(data)) throw new Error();
      const catalog = new Map();
      for (const model of data) {
        const id = model?.id;
        if (!validId(id) || catalog.has(id) || /-chat$/i.test(id)) continue;
        const version = label(model.client_metadata?.['deepseek-harness']?.badge?.text);
        catalog.set(id, {id, name:label(model.name) || label(model.display_name) || id, version});
      }
      if (!catalog.size) throw new Error();
      return {defaultId:catalog.has(defaultId) ? defaultId : null, items:[...catalog.values()]};
    } catch {
      throw Object.assign(new Error('暂时无法获取模型列表，请稍后刷新。'),{status:503,code:'MODEL_CATALOG_UNAVAILABLE'});
    }
  }
  async function list() {
    pending ??= load().then(data => {
      cache = data;
      expires = Date.now() + 300000;
      return data;
    }).finally(()=>{ pending = null; });
    return pending;
  }
  async function select(id) {
    if (!validId(id)) throw unavailable();
    const data = await (pending || (cache && Date.now() < expires ? cache : list()));
    if (!data.items.some(item => item.id === id)) throw unavailable();
    return id;
  }
  // 只使用选择时已确认过的公开目录标记，不为汇总额外发请求。
  function describe(id) {
    const item = cache?.items.find(m => m.id === id);
    return item ? { modelId: item.id, modelVersion: item.version } : null;
  }
  return {list, select, describe};
}
