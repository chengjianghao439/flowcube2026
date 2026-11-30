// 权限校验助手：与极序后端 constants/permissions.js 及中间件行为保持一致。
// 超管（roleId === 1 / actor.isSuper）恒真；实际最终权限与仓库范围由后端接口二次裁决。

export class PermissionDeniedError extends Error {
  constructor(code, label = '') {
    super(`缺少权限 ${code}`);
    this.name = 'PermissionDeniedError';
    this.code = code;
    this.label = label;
    this.status = 403;
  }
}

export function hasPerm(actor, code) {
  if (!code) return true;
  if (!actor) return false;
  if (actor.isSuper) return true;
  return Array.isArray(actor.permissions) && actor.permissions.includes(code);
}

export function hasAnyPerm(actor, codes = []) {
  if (!Array.isArray(codes) || !codes.length) return true;
  return codes.some(code => hasPerm(actor, code));
}

export function hasAllPerms(actor, codes = []) {
  if (!Array.isArray(codes) || !codes.length) return true;
  return codes.every(code => hasPerm(actor, code));
}

export function checkToolAuthorization(actor, tool) {
  if (!tool) return { allowed: false, missing: [] };
  const missing = [];
  if (tool.requires) {
    const reqs = Array.isArray(tool.requires) ? tool.requires : [tool.requires];
    for (const code of reqs) {
      if (!hasPerm(actor, code)) missing.push(code);
    }
  }
  if (Array.isArray(tool.requiresAny) && tool.requiresAny.length > 0) {
    if (!hasAnyPerm(actor, tool.requiresAny)) {
      missing.push(tool.requiresAny.join(' 或 '));
    }
  }
  return { allowed: missing.length === 0, missing };
}

export function isWarehouseInActorScope(actor, warehouseId) {
  if (warehouseId == null || warehouseId === '') return true;
  if (!actor) return false;
  if (actor.isSuper || actor.unrestrictedWarehouseScope || actor.warehouseIds === null) return true;
  if (!Array.isArray(actor.warehouseIds)) return false;
  return actor.warehouseIds.includes(Number(warehouseId));
}

export function denialReply(actor, missingCodes = []) {
  const role = actor?.roleName ? `「${actor.roleName}」` : '';
  const list = Array.isArray(missingCodes) ? missingCodes.join('、') : String(missingCodes || '');
  return `当前角色${role}缺少所需权限（${list}），无法执行该操作。如需办理，请联系管理员在权限管理中授权。`;
}
