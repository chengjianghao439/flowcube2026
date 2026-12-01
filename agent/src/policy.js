// 确定性安全策略与通用 R2 业务写入执行闸门：
// 负责权限复核、仓域复核、预检与新鲜度哈希、稳定 X-Request-Key 幂等执行、RESULT_UNKNOWN 断网回执恢复与写后回查。
import { config } from './config.js';
import { checkToolAuthorization, denialReply, isWarehouseInActorScope } from './perms.js';
import { redactSensitiveValue } from './guards.js';

const failure = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

export function sanitizeProposalForClient(proposal) {
  if (!proposal) return null;
  return {
    id: proposal.id,
    sessionId: proposal.sessionId,
    messageId: proposal.messageId ?? null,
    toolName: proposal.toolName,
    riskTier: proposal.riskTier,
    status: proposal.status,
    revision: proposal.revision,
    preview: proposal.preview,
    expiresAt: proposal.expiresAt,
    result: proposal.result,
    verification: proposal.verification,
    error: proposal.error,
    exportable: Boolean(proposal.exportModel),
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt,
  };
}

function assertActorWarehouseSnapshot(actor, warehouseIds = []) {
  for (const wid of warehouseIds || []) {
    if (!isWarehouseInActorScope(actor, wid)) {
      throw failure(403, 'WAREHOUSE_SCOPE_DENIED', `目标仓库（#${wid}）超出当前账号授权仓库范围，操作已拒绝`);
    }
  }
}

function resolveIdempotencyAction(tool, args) {
  if (typeof tool.idempotencyAction === 'function') return tool.idempotencyAction(args || {});
  return tool.idempotencyAction || tool.name;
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

  const preflightData = await tool.preflight(client, args || {}, actor);
  assertActorWarehouseSnapshot(actor, preflightData.warehouseIdsSnapshot);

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
    preview: preflightData.preview,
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

function isActivelyInFlight(proposal, nowMs = Date.now()) {
  if (!['executing', 'verifying'].includes(proposal?.status)) return false;
  const updatedMs = proposal?.updatedAt ? new Date(proposal.updatedAt).getTime() : 0;
  if (!Number.isFinite(updatedMs) || updatedMs <= 0) return false;
  return (nowMs - updatedMs) < IN_FLIGHT_PROTECTION_MS;
}

/**
 * 员工点击「确认执行」后，确定性执行提案：
 * 1. 行锁独占 2. 复核权限/仓域/revision/TTL 3. 重新预检比对新鲜度 4. 写前落状态 executing
 * 5. 带稳定 X-Request-Key 提交 6. 断网/5xx 进 result_unknown 7. 写后回查验证 → succeeded。
 */
export async function approveProposal({ store, client, actor, proposalId, revision, registry }) {
  const started = Date.now();
  let prepared = null;
  let tool = null;

  // 第一阶段（短事务行锁）：校验状态、权限、新鲜度，并将状态置为 executing 后释放 DB 锁再做外部 HTTP 调用
  const gateOutcome = await store.withProposalLock(proposalId, actor.id, async (proposal, update) => {
    tool = registry.get(proposal.toolName);
    if (!tool || tool.riskTier !== 'R2') {
      throw failure(400, 'PROPOSAL_TOOL_UNAVAILABLE', `写入工具 ${proposal.toolName} 不可用`);
    }
    const auth = checkToolAuthorization(actor, tool);
    if (!auth.allowed) {
      throw failure(403, 'PERMISSION_DENIED', denialReply(actor, auth.missing));
    }
    assertActorWarehouseSnapshot(actor, proposal.warehouseIdsSnapshot);

    if (proposal.status === 'succeeded') {
      return { shortCircuit: true, proposal };
    }
    if (isActivelyInFlight(proposal)) {
      throw failure(409, 'PROPOSAL_IN_PROGRESS', '该操作正在执行中，请勿重复提交，稍候片刻即可查看结果', {
        proposal: sanitizeProposalForClient(proposal),
      });
    }
    if (['result_unknown', 'executing', 'verifying'].includes(proposal.status)) {
      return { needsRecovery: true, proposal };
    }
    if (proposal.status === 'rejected' || proposal.status === 'failed') {
      throw failure(409, 'PROPOSAL_ALREADY_CLOSED', `该操作已处于 ${proposal.status} 状态，无法再次确认`);
    }
    if (revision != null && Number(revision) !== Number(proposal.revision)) {
      throw failure(409, 'PREVIEW_REVISION_CONFLICT', '预览已更新，请先核对最新版本后再确认', { proposal: sanitizeProposalForClient(proposal) });
    }

    const isExpired = Date.now() > new Date(proposal.expiresAt).getTime();
    const fresh = await tool.preflight(client, proposal.args, actor);
    assertActorWarehouseSnapshot(actor, fresh.warehouseIdsSnapshot);

    if (isExpired || fresh.preflightHash !== proposal.preflightHash) {
      const nextRev = Number(proposal.revision || 1) + 1;
      const refreshed = await update({
        status: 'pending_confirm',
        revision: nextRev,
        preview: {
          ...fresh.preview,
          alerts: [
            ...(fresh.preview.alerts || []),
            {
              severity: 'warning',
              title: isExpired ? '确认预览已过期并自动刷新' : '提交前发现业务数据已变动',
              detail: isExpired
                ? '原预览超过有效期，已按当前最新价格/库存/余额重新试算，请再次核对后点击确认。'
                : '价格、可用量、余额或单据状态自上次预览后发生变化，已为您更新最新明细，请核对新版后再次确认。',
            },
          ],
        },
        exportModel: fresh.exportModel ?? proposal.exportModel,
        preflightHash: fresh.preflightHash,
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
  try {
    const execResult = await tool.execute(client, activeProposal.args, activeProposal.requestKey, prepared);
    await store.updateProposal(activeProposal.id, actor.id, { status: 'verifying', result: execResult });

    let verification = { verified: true };
    if (typeof tool.verify === 'function') {
      try {
        verification = await tool.verify(client, execResult, activeProposal.args, actor);
      } catch (vErr) {
        verification = { verified: false, warning: vErr?.message || '回查核验超时，请打开对应业务页面确认' };
      }
    }

    const done = await store.updateProposal(activeProposal.id, actor.id, {
      status: 'succeeded',
      result: execResult,
      verification,
      error: null,
    });

    await store.recordToolAudit({
      sessionId: done.sessionId,
      proposalId: done.id,
      userId: actor.id,
      userName: actor.realName || actor.username,
      toolName: tool.name,
      riskTier: 'R2',
      status: 'ok',
      durationMs: Date.now() - started,
      redactedArgs: redactSensitiveValue(activeProposal.args),
    });

    return { status: 'succeeded', proposal: done };
  } catch (err) {
    const isInProgressConflict = err?.status === 409 && ['REQUEST_IN_PROGRESS', 'OPERATION_REQUEST_PENDING'].includes(err?.code);
    const isUnknown = err?.kind === 'unknown' || err?.status >= 500 || err?.status === 408 || err?.status === 429 || isInProgressConflict;
    const nextStatus = isUnknown ? 'result_unknown' : 'failed';
    const errorObj = {
      kind: err?.kind || (isUnknown ? 'unknown' : 'business'),
      code: err?.code || (isUnknown ? 'RESULT_UNKNOWN' : 'EXECUTION_FAILED'),
      message: err?.message || '业务写入失败',
      data: err?.data ?? null,
    };
    const updated = await store.updateProposal(activeProposal.id, actor.id, {
      status: nextStatus,
      error: errorObj,
    });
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
    return { status: nextStatus, proposal: updated, error: errorObj };
  }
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
  if (proposal.status === 'succeeded') return { status: 'succeeded', proposal, recovered: true };
  if (isActivelyInFlight(proposal)) {
    throw failure(409, 'PROPOSAL_IN_PROGRESS', '该操作仍在执行中，请稍候片刻后再核对结果', {
      proposal: sanitizeProposalForClient(proposal),
    });
  }

  const action = proposal.idempotencyAction || resolveIdempotencyAction(tool, proposal.args);
  try {
    const receipt = await client.requestStatus(proposal.requestKey, action);
    if (receipt && receipt.status === 'success') {
      const execResult = receipt.data ?? { id: receipt.resourceId };
      let verification = { verified: true, recoveredFromReceipt: true };
      if (typeof tool.verify === 'function') {
        try {
          verification = { ...(await tool.verify(client, execResult, proposal.args, actor)), recoveredFromReceipt: true };
        } catch (vErr) {
          verification = { verified: false, recoveredFromReceipt: true, warning: vErr?.message || '回查异常' };
        }
      }
      const done = await store.updateProposal(proposal.id, actor.id, {
        status: 'succeeded',
        result: execResult,
        verification,
        error: null,
      });
      await store.recordToolAudit({
        sessionId: done.sessionId,
        proposalId: done.id,
        userId: actor.id,
        userName: actor.realName || actor.username,
        toolName: tool.name,
        riskTier: 'R2',
        status: 'recovered',
        durationMs: 0,
      });
      return { status: 'succeeded', proposal: done, recovered: true };
    }
    if (receipt && receipt.status === 'failed') {
      // 仅当后端回执明确记录为 failed 时才落失败，落前加行锁二次复核，绝不覆盖刚刚并发成功的提案
      const outcome = await store.withProposalLock(proposal.id, actor.id, async (latest, update) => {
        if (latest.status === 'succeeded') {
          return { status: 'succeeded', proposal: latest, recovered: true };
        }
        const failed = await update({
          status: 'failed',
          error: {
            code: receipt.code || 'ORIGINAL_FAILED',
            message: receipt.message || '经核对，原请求已明确失败未生效。如仍需办理，请告诉小满重新发起确认。',
          },
        });
        return { status: 'failed', proposal: failed, recovered: true };
      });
      return outcome;
    }

    if (receipt && receipt.status === 'pending') {
      const pendingError = {
        code: 'RECEIPT_PENDING',
        message: receipt.message || '原操作仍在处理中，请稍后再点击核对原结果，切勿重复提交。',
      };
      const kept = await store.withProposalLock(proposal.id, actor.id, async (latest, update) => {
        if (latest.status === 'succeeded') return { status: 'succeeded', proposal: latest, recovered: true };
        const updated = await update({ status: 'result_unknown', error: pendingError });
        return { status: 'result_unknown', proposal: updated, recovered: false, error: pendingError };
      });
      return kept;
    }

    // not_found 或缺失回执不能证明未生效（例如网络抖动或非幂等入口）：保持 result_unknown 要求人工核对，严禁判 failed 引导重复建单
    const unknownError = {
      code: 'RECEIPT_NOT_FOUND',
      message: '暂未查到原操作结果，无法确认是否已生效。请先打开对应业务页面核对单据状态，切勿直接重复提交。',
    };
    const kept = await store.withProposalLock(proposal.id, actor.id, async (latest, update) => {
      if (latest.status === 'succeeded') return { status: 'succeeded', proposal: latest, recovered: true };
      const updated = await update({ status: 'result_unknown', error: unknownError });
      return { status: 'result_unknown', proposal: updated, recovered: false, error: unknownError };
    });
    return kept;
  } catch (err) {
    if (err?.kind === 'business') {
      const failed = await store.updateProposal(proposal.id, actor.id, {
        status: 'failed',
        error: { code: err.code || 'ORIGINAL_FAILED', message: err.message },
      });
      return { status: 'failed', proposal: failed, recovered: true };
    }
    return {
      status: 'result_unknown',
      proposal,
      error: { code: 'STILL_UNKNOWN', message: err?.message || '回执暂未就绪，请稍后再点击核对原结果' },
    };
  }
}

export async function rejectProposal({ store, actor, proposalId, reason = '' }) {
  return store.withProposalLock(proposalId, actor.id, async (proposal, update) => {
    if (['succeeded', 'executing', 'verifying', 'result_unknown'].includes(proposal.status)) {
      throw failure(409, 'PROPOSAL_CANNOT_REJECT', '该操作已提交或正在核验结果，不能取消');
    }
    if (proposal.status === 'rejected') return proposal;
    return update({
      status: 'rejected',
      error: reason ? { code: 'USER_REJECTED', message: String(reason).slice(0, 300) } : null,
    });
  });
}

/**
 * 轻量事实与写操作宣称守卫：
 * 若本轮没有实际成功的 R2 提案，阻止模型宣称"我已为你创建/核销/退款/提交单据"。
 */
export function verifyResponseGrounding({ content, hasSucceededWrite = false }) {
  const text = String(content || '');
  if (!text.trim()) return { ok: true };
  if (!hasSucceededWrite) {
    const falseExec = /(?:我(?:已经|已|刚才|刚)|(?:已经|已)(?:帮你|替你|为你))\s*(?:成功)?(?:创建|新建|生成|登记|核销|退款|审批通过|提交审批|发货|出库|取消订单|删除)/;
    if (falseExec.test(text)) {
      return {
        ok: false,
        reason: 'FALSE_WRITE_CLAIM',
        safeNote: '\n\n> 注：本轮未实际执行任何业务写入；如需落库，请告知具体参数由小满生成待确认卡片供你核对后确认。',
      };
    }
  }
  return { ok: true };
}
