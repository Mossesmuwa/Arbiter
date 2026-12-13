import { randomUUID } from 'node:crypto';

/**
 * In-memory approval queue. The engine is responsible for broadcasting
 * approval.request / approval.resolved events; this class only owns the
 * pending promises and their timeouts.
 */
export class ApprovalManager {
  constructor({ timeoutMs = 300_000, onResolved = null } = {}) {
    this.timeoutMs = timeoutMs;
    this.onResolved = onResolved;
    this.pending = new Map();
  }

  create(payload) {
    const approvalId = payload.approvalId || randomUUID();
    const createdAt = Date.now();
    const approval = {
      ...payload,
      approvalId,
      status: 'pending',
      createdAt,
      expiresAt: createdAt + (payload.timeoutMs || this.timeoutMs),
    };
    delete approval.timeoutMs;
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    const timer = setTimeout(() => {
      this.decide(approvalId, 'timeout', 'system', { note: 'Approval timed out' });
    }, approval.expiresAt - createdAt);
    // Do not unref this timer. A pending approval is a promise callers await;
    // if the timer is unref'd the event loop can empty before it fires (Node
    // 20/22 test runner cancels the await). The service already keeps the loop
    // alive via its HTTP server, and shutdown() clears every pending timer.
    this.pending.set(approvalId, { approval, resolve, timer });
    return { approval, promise };
  }

  get(approvalId) {
    return this.pending.get(approvalId)?.approval ?? null;
  }

  list() {
    return [...this.pending.values()].map(({ approval }) => approval);
  }

  decide(approvalId, decision, by = 'unknown', meta = {}) {
    const entry = this.pending.get(approvalId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    this.pending.delete(approvalId);
    const normalized = decision === 'approve' ? 'approve' : decision === 'timeout' ? 'timeout' : 'deny';
    entry.approval.status = normalized;
    entry.approval.resolvedAt = Date.now();
    const result = {
      approvalId,
      decision: normalized,
      by,
      at: entry.approval.resolvedAt,
      scope: meta.scope === 'session' ? 'session' : 'once',
      note: meta.note || '',
      approval: entry.approval,
    };
    entry.resolve(result);
    this.onResolved?.(result);
    return result;
  }

  denyAll(reason = 'denied', by = 'system') {
    for (const approvalId of [...this.pending.keys()]) {
      this.decide(approvalId, 'deny', by, { note: reason });
    }
  }

  shutdown() {
    this.denyAll('service-shutdown', 'system');
  }
}
