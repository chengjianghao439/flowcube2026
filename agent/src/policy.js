// 确定性安全策略与通用 R2 业务写入执行闸门：
// 负责权限复核、仓域复核、预检与新鲜度哈希、稳定 X-Request-Key 幂等执行、RESULT_UNKNOWN 断网回执恢复与写后回查。
import { claimsUnverifiedWrite } from './write-claims.js';
import { config } from './config.js';
import { checkToolAuthorization, denialReply, isWarehouseInActorScope } from './perms.js';
import { computePreflightHash, extractWarehouseIdsDeep, redactSensitiveText, redactSensitiveValue, stableStringify } from './guards.js';
import { assertToolActionAuthorized } from './tools/action-permissions.js';

const failure = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

const inProgressCodes = new Set(['REQUEST_IN_PROGRESS', 'OPERATION_REQUEST_PENDING']);

export function proposalStatus(proposal) {
  const code = proposal?.error?.code;
  // 与后端 proposal-status-sql.js 一致。仅兼容旧 FlowClient 丢失连接的精确错误。
  const interrupted = code === 'EXECUTION_FAILED' && proposal.error.kind === 'business' && proposal.error.message === '请求已取消';
  if (proposal?.status === 'failed' && proposal?.error?.kind !== 'receipt_failure' && (interrupted || code === 'RECEIPT_NOT_FOUND' || inProgressCodes.has(code))) {
    return 'result_unknown';
  }
  return proposal?.status;
}

export function isAwaitingResult(proposal) {
  return ['confirmed', 'executing', 'verifying', 'result_unknown'].includes(proposalStatus(proposal));
}

export function verificationMatches(proposal, tool) {
  const check = proposal.verification;
  if (check?.verified !== true) return false;
  if (tool?.matchesVerification) return tool.matchesVerification(proposal.result, proposal.args, check);
  if (!tool?.resolveDocumentId) return true;
  const id = tool.resolveDocumentId(proposal.result, proposal.args);
  return Boolean(id && check.id != null && tool.resolveDocumentId(proposal.result, proposal.args, check.id) === id);
}

export function sanitizeProposalForClient(proposal, tool) {
  if (!proposal) return null;
  return {
    id: proposal.id,
    sessionId: proposal.sessionId,
    messageId: proposal.messageId ?? null,
    toolName: proposal.toolName,
    riskTier: proposal.riskTier,
    status: proposalStatus(proposal),
    revision: proposal.revision,
    preview: proposal.preview,
    expiresAt: proposal.expiresAt,
    result: proposal.result,
    verification: proposal.verification?.verified && !verificationMatches(proposal, tool)
      ? { verified: false, warning: '原核验记录与单据编号不一致，请重新核验。' }
      : proposal.verification,
    error: proposal.status !== proposalStatus(proposal)
      ? { code: proposal.error.code, message: '原操作结果待核对，请先查询原回执。' }
      : proposal.error,
    exportable: Boolean(proposal.exportModel) && (proposal.status === 'pending_confirm'
      || (proposal.status === 'succeeded' && verificationMatches(proposal, tool))),
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt,
  };
}

function assertActorWarehouseSnapshot(actor, warehouseIds = [], args) {
  for (const wid of new Set([...(warehouseIds || []), ...extractWarehouseIdsDeep(args)])) {
    if (!isWarehouseInActorScope(actor, wid)) {
      throw failure(403, 'WAREHOUSE_SCOPE_DENIED', `目标仓库（#${wid}）超出当前账号授权仓库范围，操作已拒绝`);
    }
  }
}

function resolveIdempotencyAction(tool, args) {
  if (typeof tool.idempotencyAction === 'function') return tool.idempotencyAction(args || {});
  return tool.idempotencyAction || tool.name;
}

function sameOperation(card, toolName, preflightHash, args) {
  return card.toolName === toolName && ((preflightHash && card.preflightHash === preflightHash)
    || stableStringify(card.args) === stableStringify(args));
}

function assertNoPendingMatch(cards, toolName, preflightHash, args) {
  if (cards.some(card => isAwaitingResult(card) && sameOperation(card, toolName, preflightHash, args))) {
    throw failure(409, 'ORIGINAL_RESULT_PENDING', '相同操作已提交且结果待核对，请先核对原卡片，切勿重复提交。');
  }
}

function previewWithRepeatWarning(preview, repeated) {
  if (!repeated) return preview;
  return {
    ...preview,
    similarInBatch: true,
    alerts: [...(preview.alerts || []), {
      severity: 'warning',
      title: '本批有内容相同的操作',
      detail: '这些卡片会分别提交。只需办理一次时，请取消多余的卡片。',
    }],
  };
}

// 旧版摘要只用于解释这一次刷新。是否允许执行仍由原版本、权限和预检闸门决定。
function matchesFormerPreview(proposal, fresh) {
  if (!proposal.preflightHash || !fresh.payload) return false;
  switch (proposal.toolName) {
    case 'sale.create_draft':
    case 'purchase.create_draft':
      return Number.isSafeInteger(fresh.preview?.totalCents) &&
        proposal.preflightHash === computePreflightHash({ payload: fresh.payload, totalCents: fresh.preview.totalCents });
    case 'transfer.create_draft':
    case 'expense.create_draft':
      return proposal.preflightHash === computePreflightHash(fresh.payload);
    default:
      return false;
  }
}

function changedPreviewFields(before, after) {
  const changes = new Set();
  const different = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a !== b;
  const previousRows = before?.table?.rows;
  const rows = after?.table?.rows;
  if (Array.isArray(previousRows) && Array.isArray(rows)) {
    rows.forEach((row, index) => {
      const previous = previousRows[index];
      if (!previous?.productId || previous.productId !== row?.productId || previous.itemId !== row.itemId) return;
      if (previous.unit && previous.unit === row.unit && different(previous.unitPrice, row.unitPrice)) changes.add('商品单价');
      if (previous.warehouseId && previous.warehouseId === row.warehouseId && different(previous.availableQty, row.availableQty)) changes.add('可用量');
      if (previous.productName && row.productName && previous.productName !== row.productName) changes.add('商品名称');
    });
  }
  if (different(before?.totalCents, after?.totalCents)) changes.add('总额');
  const carrierInfo = preview => Array.isArray(preview?.summaryFields)
    ? preview.summaryFields.find(f => f?.label === '承运商')?.value : undefined;
  const oldCarrier = carrierInfo(before);
  const newCarrier = carrierInfo(after);
  if ([oldCarrier, newCarrier].every(v => typeof v === 'string' && /（档案编号 \d+）$/.test(v)) && oldCarrier !== newCarrier) {
    changes.add('承运商信息');
  }
  return [...changes].join('、');
}

function previewRefreshAlert(proposal, fresh, expired) {
  const supplemented = matchesFormerPreview(proposal, fresh);
  const changes = supplemented ? '' : changedPreviewFields(proposal.preview, fresh.preview);
  let title = expired ? '确认预览已过期并自动刷新' : '确认预览已更新';
  if (changes) title = `${changes}已变化，${title}`;
  else if (supplemented && !expired) title = '确认预览已补充核对信息';
  return {
    severity: 'warning',
    kind: changes ? 'preview_change' : 'preview_refresh',
    title,
    detail: '请核对新版后再次确认。',
  };
}

/**
 * 拦截模型发起的 R2 写工具调用：执行确定性 preflight，生成持久化待确认提案（不落库业务表）。
 */
export async function createR2Proposal({
  store,
  client,
  actor,
  sessionId,
  messageId = null,
  toolCallId = null,
  previousInBatch = [],
  verifyQuantity,
  revisionTarget = null,
  tool,
  args,
}) {
  const started = Date.now();
  const auth = checkToolAuthorization(actor, tool);
  if (!auth.allowed) {
    await store.recordToolAudit({
      sessionId,
      userId: actor.id,
      userName: actor.realName || actor.username,
      toolName: tool.name,
      riskTier: 'R2',
      status: 'denied',
      durationMs: Date.now() - started,
      redactedArgs: redactSensitiveValue(args),
      errorCode: 'PERMISSION_DENIED',
      errorMessage: denialReply(actor, auth.missing),
    });
    throw failure(403, 'PERMISSION_DENIED', denialReply(actor, auth.missing));
  }

  let preflightData;
  try {
    tool.validateProposalArgs?.(args || {});
    preflightData = await tool.preflight(client, args || {}, actor, { verifyQuantity });
    assertActorWarehouseSnapshot(actor, preflightData.warehouseIdsSnapshot);
    const history = await store.listSessionProposals(sessionId, actor.id);
    if (revisionTarget) {
      const original = history.find(p => p.id === revisionTarget.id);
      if (!original || original.status !== 'pending_confirm' || original.toolName !== tool.name
        || original.revision !== revisionTarget.revision || previousInBatch.length
        || history.some(p => p.status === 'pending_confirm' && p.preview?.replacementFor?.id === original.id)) {
        throw failure(409, 'PREVIEW_REVISION_CONFLICT', '每次只能修改同一张有效预览，请先处理已生成的修改版。');
      }
      preflightData.preview = { ...preflightData.preview, replacementFor: revisionTarget };
    }
    assertNoPendingMatch(history, tool.name, preflightData.preflightHash, args);
    checkNotCancelled(client.signal);
  } catch (err) {
    await store.recordToolAudit({
      sessionId, userId: actor.id, userName: actor.realName || actor.username,
      toolName: tool.name, riskTier: 'R2', status: err?.status === 403 ? 'denied' : 'error',
      durationMs: Date.now() - started, redactedArgs: redactSensitiveValue(args),
      errorCode: err?.code || 'PREFLIGHT_FAILED', errorMessage: redactSensitiveText(err?.message || '预检未通过'),
    });
    throw err;
  }

  const expiresAt = new Date(Date.now() + config.previewTtlMs);
  const proposal = await store.createProposal({
    sessionId,
    messageId,
    toolCallId,
    userId: actor.id,
    toolName: tool.name,
    riskTier: 'R2',
    idempotencyAction: resolveIdempotencyAction(tool, args),
    args: args || {},
    preview: previewWithRepeatWarning(preflightData.preview, previousInBatch.some(p =>
      sameOperation(p, tool.name, preflightData.preflightHash, args))),
    exportModel: preflightData.exportModel ?? null,
    preflightHash: preflightData.preflightHash,
    warehouseIdsSnapshot: preflightData.warehouseIdsSnapshot || [],
    expiresAt,
  });

  await store.recordToolAudit({
    sessionId,
    proposalId: proposal.id,
    userId: actor.id,
    userName: actor.realName || actor.username,
    toolName: tool.name,
    riskTier: 'R2',
    status: 'proposed',
    durationMs: Date.now() - started,
    redactedArgs: redactSensitiveValue(args),
  });

  return proposal;
}

const IN_FLIGHT_PROTECTION_MS = 30_000;

function checkNotCancelled(signal) {
  if (signal?.aborted) throw Object.assign(new Error('请求已取消'), { name: 'AbortError' });
}

async function verifyResult(tool, client, result, proposal, actor, prepared) {
  if (!tool.verify) return { verified: true };
  try {
    return await tool.verify(client, result, proposal.args, actor, prepared);
  } catch {
    return { verified: false, warning: '暂时无法回查原单。请稍后重查或在业务页面核对，切勿重复提交。' };
  }
}

function isActivelyInFlight(proposal, nowMs = Date.now()) {
  if (!['executing', 'verifying'].includes(proposal?.status)) return false;
  const updatedMs = proposal?.updatedAt ? new Date(proposal.updatedAt).getTime() : 0;
  if (!Number.isFinite(updatedMs) || updatedMs <= 0) return false;
  return (nowMs - updatedMs) < IN_FLIGHT_PROTECTION_MS;
}

function validateProposalForApproval(proposal, { actor, revision, registry }) {
  const tool = registry.get(proposal.toolName);
  if (!tool || tool.riskTier !== 'R2') {
    throw failure(400, 'PROPOSAL_TOOL_UNAVAILABLE', `写入工具 ${proposal.toolName} 不可用`);
  }
  const auth = checkToolAuthorization(actor, tool);
  if (!auth.allowed) {
    throw failure(403, 'PERMISSION_DENIED', denialReply(actor, auth.missing));
  }
  // 权限按当前卡片的参数复核，必须早于版本冲突等会返回原预览的分支。
  assertToolActionAuthorized(actor, proposal.toolName, proposal.args);
  assertActorWarehouseSnapshot(actor, proposal.warehouseIdsSnapshot, proposal.args);

  if (proposal.status === 'succeeded') {
    return { shortCircuit: true, proposal, tool };
  }
  if (isActivelyInFlight(proposal)) {
    throw failure(409, 'PROPOSAL_IN_PROGRESS', '该操作正在执行中，请勿重复提交，稍候片刻即可查看结果', {
      proposal: sanitizeProposalForClient(proposal),
    });
  }
  if (isAwaitingResult(proposal)) {
    return { needsRecovery: true, proposal, tool };
  }
  if (proposal.sessionDeleted) {
    throw failure(409, 'PROPOSAL_SESSION_DELETED', '所属对话已删除，该待确认操作已失效');
  }
  if (proposal.status === 'rejected' || proposal.status === 'failed') {
    throw failure(409, 'PROPOSAL_ALREADY_CLOSED', `该操作已处于 ${proposal.status} 状态，无法再次确认`);
  }
  const parsedRevision = Number(revision);
  if (revision == null || revision === '' || !Number.isInteger(parsedRevision) || parsedRevision < 1) {
    throw failure(400, 'PREVIEW_REVISION_REQUIRED', '确认执行必须携带当前预览版本号（revision），请刷新确认卡后再提交', {
      proposal: sanitizeProposalForClient(proposal),
    });
  }
  if (parsedRevision !== Number(proposal.revision)) {
    throw failure(409, 'PREVIEW_REVISION_CONFLICT', '预览已更新，请先核对最新版本后再确认', { proposal: sanitizeProposalForClient(proposal) });
  }
  return { ready: true, proposal, tool };
}

/**
 * 员工点击「确认执行」后，确定性执行提案：
 * 1. 短事务行锁前置校验 2. 释放 DB 锁后无锁重新预检（避免持连接池发回环 HTTP 自锁）
 * 3. 短事务行锁 CAS 复核 revision/状态/新鲜度并写 executing 4. 释放锁后带稳定 X-Request-Key 提交
 * 5. 断网/5xx 进 result_unknown 6. 写后回查验证 → succeeded。
 */
export async function approveProposal({ store, client, actor, proposalId, revision, registry, signal = client.signal, refreshActor }) {
  checkNotCancelled(signal);
  const started = Date.now();
  let prepared = null;
  let tool = null;

  // 第一阶段（短事务行锁，零外部 HTTP）：校验状态、权限、仓域与 revision，随后立刻释放 DB 锁
  const precheck = await store.withProposalLock(proposalId, actor.id, async (proposal) => {
    return validateProposalForApproval(proposal, { actor, revision, registry });
  });
  if (precheck.shortCircuit) {
    return { status: 'succeeded', proposal: precheck.proposal, alreadyDone: true };
  }
  if (precheck.needsRecovery) {
    return recoverProposal({ store, client, actor, proposalId, registry });
  }
  tool = precheck.tool;
  const target = precheck.proposal.preview?.replacementFor;
  if (target) {
    const original = await store.getProposal(target.id, actor.id);
    if (original?.sessionId !== precheck.proposal.sessionId || original?.status !== 'rejected' || original.revision !== target.revision) {
      throw failure(409, 'ORIGINAL_NOT_REPLACED', '请先比对并取消指定版本的原卡。如原卡已变更或执行，请取消修改版并重新核对。');
    }
  }

  // 第二阶段（无 DB 锁）：执行预检与最新仓域校验，彻底避免持连接池发起回环 HTTP 导致连接池自锁
  const fresh = await tool.preflight(client, precheck.proposal.args, actor);
  checkNotCancelled(signal);
  assertActorWarehouseSnapshot(actor, fresh.warehouseIdsSnapshot);
  const previous = precheck.proposal;
  const related = await store.listSessionProposals(previous.sessionId, actor.id);
  assertNoPendingMatch(related.filter(p => p.id !== previous.id), tool.name, fresh.preflightHash, previous.args);

  // 预检可能耗时。进事务前重取受理人权限，锁内再按最新授权检查卡片原参数和仓域。
  if (refreshActor) {
    actor = await refreshActor();
    assertActorWarehouseSnapshot(actor, fresh.warehouseIdsSnapshot);
  }

  // 第三阶段（短事务行锁 CAS，零外部 HTTP）：复核期间未被并发确认/改版/删会话，再置为 executing 或刷新预览
  const expectedRevision = Number(revision);
  const gateOutcome = await store.withProposalLock(proposalId, actor.id, async (proposal, update) => {
    const recheck = validateProposalForApproval(proposal, { actor, revision: expectedRevision, registry });
    if (recheck.shortCircuit || recheck.needsRecovery) return recheck;
    checkNotCancelled(signal);

    const isExpired = Date.now() > new Date(proposal.expiresAt).getTime();
    if (isExpired || fresh.preflightHash !== proposal.preflightHash) {
      const nextRev = Number(proposal.revision || 1) + 1;
      const refreshed = await update({
        status: 'pending_confirm',
        revision: nextRev,
        preview: previewWithRepeatWarning({
          ...fresh.preview,
          ...(target ? { replacementFor: target } : {}),
          alerts: [
            ...(fresh.preview.alerts || []),
            previewRefreshAlert(proposal, fresh, isExpired),
          ],
        }, proposal.preview?.similarInBatch),
        exportModel: fresh.exportModel ?? proposal.exportModel,
        preflightHash: fresh.preflightHash,
        warehouseIdsSnapshot: fresh.warehouseIdsSnapshot || [],
        expiresAt: new Date(Date.now() + config.previewTtlMs),
      });
      return { refreshed: true, proposal: refreshed };
    }

    const executing = await update({ status: 'executing', error: null });
    prepared = fresh;
    return { proceed: true, proposal: executing };
  });

  if (gateOutcome.shortCircuit) {
    return { status: 'succeeded', proposal: gateOutcome.proposal, alreadyDone: true };
  }
  if (gateOutcome.needsRecovery) {
    return recoverProposal({ store, client, actor, proposalId, registry });
  }
  if (gateOutcome.refreshed) {
    return { status: 'refreshed', proposal: gateOutcome.proposal };
  }

  const activeProposal = gateOutcome.proposal;
  if (signal?.aborted) {
    // 写请求尚未发出，释放本次确认占用，保留原卡和原键。
    await store.withProposalLock(activeProposal.id, actor.id, (latest, update) => (
      latest.status === 'executing' ? update({ status: 'pending_confirm' }) : latest
    ));
    checkNotCancelled(signal);
  }
  let execResult;
  try {
    execResult = await tool.execute(client, activeProposal.args, activeProposal.requestKey, prepared);
    if (tool.resolveDocumentId && !tool.resolveDocumentId(execResult, activeProposal.args)) {
      throw failure(502, 'WRITE_RESULT_INCOMPLETE', '返回结果缺少有效单据编号，请核对原回执，切勿重复提交。');
    }
  } catch (err) {
    const isInProgressConflict = err?.status === 409 && inProgressCodes.has(err?.code);
    const interrupted = err?.name === 'AbortError';
    const isUnknown = interrupted || err?.kind === 'unknown' || err?.status >= 500 || err?.status === 408 || err?.status === 429 || isInProgressConflict;
    const nextStatus = isUnknown ? 'result_unknown' : 'failed';
    const errorObj = {
      kind: isUnknown ? 'unknown' : (err?.kind || 'business'),
      code: interrupted ? 'RESULT_UNKNOWN' : err?.code || (isUnknown ? 'RESULT_UNKNOWN' : 'EXECUTION_FAILED'),
      message: interrupted ? '提交后连接中断，请核对原执行结果，切勿重复提交。' : redactSensitiveText(err?.message || '业务写入失败'),
      data: redactSensitiveValue(err?.data ?? null),
    };
    const updated = await store.withProposalLock(activeProposal.id, actor.id, (latest, update) => {
      if (['succeeded', 'failed'].includes(proposalStatus(latest))) return latest;
      return update({ status: nextStatus, error: errorObj });
    });
    if (updated.status === 'succeeded') return { status: 'succeeded', proposal: updated };
    await store.recordToolAudit({
      sessionId: updated.sessionId,
      proposalId: updated.id,
      userId: actor.id,
      userName: actor.realName || actor.username,
      toolName: tool.name,
      riskTier: 'R2',
      status: 'error',
      durationMs: Date.now() - started,
      redactedArgs: redactSensitiveValue(activeProposal.args),
      errorCode: errorObj.code,
      errorMessage: errorObj.message,
    });
    return { status: updated.status, proposal: updated, error: updated.error };
  }

  const verifying = await store.withProposalLock(activeProposal.id, actor.id, (latest, update) => {
    if (['succeeded', 'failed'].includes(proposalStatus(latest))) return latest;
    return update({ status: 'verifying', result: execResult });
  });
  if (verifying.status !== 'verifying') return { status: verifying.status, proposal: verifying };

  const verification = await verifyResult(tool, client, execResult, activeProposal, actor, prepared);
  const done = await store.withProposalLock(activeProposal.id, actor.id, (latest, update) => {
    if (['succeeded', 'failed'].includes(proposalStatus(latest))) return latest;
    return update({ status: 'succeeded', result: execResult, verification, error: null });
  });
  if (done.status !== 'succeeded') return { status: done.status, proposal: done, error: done.error };

  await store.recordToolAudit({
    sessionId: done.sessionId,
    proposalId: done.id,
    userId: actor.id,
    userName: actor.realName || actor.username,
    toolName: tool.name,
    riskTier: 'R2',
    status: verification.verified ? 'ok' : 'error',
    ...(!verification.verified ? { errorCode: 'VERIFICATION_INCOMPLETE', errorMessage: verification.warning } : {}),
    durationMs: Date.now() - started,
    redactedArgs: redactSensitiveValue(activeProposal.args),
  });

  return { status: 'succeeded', proposal: done };
}

/**
 * 断网/5xx 进入 result_unknown 后，使用原 requestKey 查询极序回执（严禁换键重提交）。
 */
export async function recoverProposal({ store, client, actor, proposalId, registry }) {
  const proposal = await store.getProposal(proposalId, actor.id);
  if (!proposal) throw failure(404, 'PROPOSAL_NOT_FOUND', '操作提案不存在');
  const tool = registry.get(proposal.toolName);
  if (!tool) throw failure(400, 'PROPOSAL_TOOL_UNAVAILABLE', `工具 ${proposal.toolName} 不可用`);
  const auth = checkToolAuthorization(actor, tool);
  if (!auth.allowed) throw failure(403, 'PERMISSION_DENIED', denialReply(actor, auth.missing));
  assertToolActionAuthorized(actor, proposal.toolName, proposal.args);
  assertActorWarehouseSnapshot(actor, proposal.warehouseIdsSnapshot, proposal.args);
  const status = proposalStatus(proposal);
  const started = Date.now();
  const auditRecovery = fields => store.recordToolAudit({
    sessionId: proposal.sessionId, proposalId: proposal.id, userId: actor.id,
    userName: actor.realName || actor.username, toolName: tool.name,
    riskTier: 'R2', durationMs: Math.max(0, Date.now() - started), ...fields,
  });
  const retryVerification = status === 'succeeded' && tool.verify && !verificationMatches(proposal, tool);
  if (retryVerification && (!tool.resolveDocumentId || tool.resolveDocumentId(proposal.result, proposal.args))) {
    const verification = await verifyResult(tool, client, proposal.result, proposal, actor, proposal);
    const { updated, verifiedNow } = await store.withProposalLock(proposal.id, actor.id, async (latest, update) => {
      if (latest.status !== 'succeeded' || verificationMatches(latest, tool)) return { updated: latest, verifiedNow: false };
      const updated = await update({ verification: { ...verification, ...(latest.verification?.recoveredFromReceipt ? { recoveredFromReceipt: true } : {}) } });
      return { updated, verifiedNow: verificationMatches(updated, tool) };
    });
    // 锁内只认领一次真实变化。锁外补记，保留最初失败和原回执记录。
    if (verifiedNow) await auditRecovery({ status: 'ok' });
    return { status: updated.status, proposal: updated, recovered: true };
  }
  if (status === 'failed' || (status === 'succeeded' && !retryVerification)) {
    return { status, proposal, recovered: true, alreadyDone: true };
  }
  if (!retryVerification && !isAwaitingResult(proposal)) {
    throw failure(409, 'PROPOSAL_NOT_SUBMITTED', '只有已提交的操作才能核对原结果');
  }
  if (isActivelyInFlight(proposal)) {
    throw failure(409, 'PROPOSAL_IN_PROGRESS', '该操作仍在执行中，请稍候片刻后再核对结果', {
      proposal: sanitizeProposalForClient(proposal),
    });
  }

  const action = proposal.idempotencyAction || resolveIdempotencyAction(tool, proposal.args);
  let receipt;
  let error;
  try {
    receipt = await client.requestStatus(proposal.requestKey, action);
  } catch (err) {
    if (err?.kind === 'auth') throw err;
    error = { code: 'RECEIPT_QUERY_FAILED', message: redactSensitiveText(err?.message || '查询原回执未完成，请稍后核对。') };
  }

  let patch;
  if (receipt?.status === 'success') {
    const id = tool.resolveDocumentId?.(receipt.data, proposal.args, receipt.resourceId);
    if (tool.resolveDocumentId && !id) {
      patch = { status: 'result_unknown', error: { code: 'RECEIPT_ID_INVALID', message: '原回执缺少有效单据编号或编号不一致，请核对业务页面，切勿重复提交。' } };
    } else {
      const result = id && receipt.data?.id == null
        ? { ...receipt.data, id }
        : receipt.data ?? { id: receipt.resourceId };
      const verification = await verifyResult(tool, client, result, proposal, actor, proposal);
      patch = { status: 'succeeded', result, verification: { ...verification, recoveredFromReceipt: true }, error: null };
    }
  } else if (receipt?.status === 'failed') {
    patch = { status: 'failed', error: { kind: 'receipt_failure', code: receipt.code || 'ORIGINAL_FAILED', message: redactSensitiveText(receipt.message || '原请求已确认失败') } };
  } else {
    error ??= receipt?.status === 'pending'
      ? { code: 'RECEIPT_PENDING', message: redactSensitiveText(receipt.message || '原操作仍在处理中，请稍后核对。') }
      : { code: 'RECEIPT_NOT_FOUND', message: '暂未查到原操作结果，请先核对原单据，切勿重复提交。' };
    patch = { status: 'result_unknown', error };
  }
  // HTTP 查询在锁外完成。迟到的结果不能覆盖其他查询已经证实的终态。
  const outcome = await store.withProposalLock(proposal.id, actor.id, async (latest, update) => {
    const current = proposalStatus(latest);
    if (current === 'failed' || (current === 'succeeded' && (!retryVerification || verificationMatches(latest, tool) || patch.status !== 'succeeded'))) {
      return { status: current, proposal: latest, recovered: true, alreadyDone: true };
    }
    const updated = await update(patch);
    return { status: updated.status, proposal: updated, recovered: updated.status !== 'result_unknown', error: updated.error };
  });
  if (!outcome.alreadyDone && outcome.status === 'succeeded') {
    await auditRecovery({
      status: 'recovered', durationMs: 0,
      ...(!verificationMatches(outcome.proposal, tool)
        ? { errorCode: 'VERIFICATION_INCOMPLETE', errorMessage: '已查到原回执，原单详情仍待核实。' }
        : {}),
    });
  } else if (!outcome.alreadyDone && outcome.status === 'failed') {
    await auditRecovery({ status: 'error', errorCode: 'ORIGINAL_FAILED', errorMessage: '原请求已确认失败。' });
  }
  return outcome;
}

export async function rejectProposal({ store, actor, proposalId, revision, reason = '' }) {
  let newlyRejected = null;
  const safeReason = reason ? redactSensitiveText(String(reason)).slice(0, 300) : '';
  const result = await store.withProposalLock(proposalId, actor.id, async (proposal, update) => {
    if (proposal.status === 'rejected') return proposal;
    if (revision != null && revision !== proposal.revision) throw failure(409, 'PREVIEW_REVISION_CONFLICT', '预览已变更，请重新核对。');
    if (proposal.status !== 'pending_confirm') {
      throw failure(409, 'PROPOSAL_CANNOT_REJECT', '只能取消尚未提交的待确认操作');
    }
    newlyRejected = await update({
      status: 'rejected',
      error: safeReason ? { code: 'USER_REJECTED', message: safeReason } : null,
    });
    return newlyRejected;
  });
  if (newlyRejected && typeof store.recordToolAudit === 'function') {
    await store.recordToolAudit({
      sessionId: newlyRejected.sessionId,
      proposalId: newlyRejected.id,
      userId: actor.id,
      userName: actor.realName || actor.username,
      toolName: newlyRejected.toolName,
      riskTier: newlyRejected.riskTier || 'R2',
      status: 'rejected',
      durationMs: 0,
      errorCode: 'USER_REJECTED',
      errorMessage: safeReason || '员工取消待确认操作',
    });
  }
  return result;
}

/**
 * 轻量事实与写操作宣称守卫：
 * 若本轮没有实际成功的 R2 提案，阻止模型宣称"我已为你创建/核销/退款/提交单据"。
 */
export function verifyResponseGrounding({ content, hasSucceededWrite = false }) {
  const text = String(content || '');
  if (!text.trim()) return { ok: true };
  if (!hasSucceededWrite && claimsUnverifiedWrite(text)) {
    return {
      ok: false,
      reason: 'FALSE_WRITE_CLAIM',
      safeNote: '本轮没有已确认成功的写入结果，请以操作卡片和原单回执为准。',
    };
  }
  return { ok: true };
}
