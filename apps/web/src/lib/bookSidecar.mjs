/**
 * Owner /book display helpers for sidecar-reported calls.
 * These rows are reported, not checked payments. Sample books stay unchanged.
 */

export const SIDECAR_CHIP = 'Reported';
export const SIDECAR_DRAWER_NOTE = 'Recorded by your sidecar. Reported, not a checked payment.';
export const SIDECAR_SELLER_NOTE = 'Billed by your provider. Reported by your sidecar.';
export const SIDECAR_OPENROUTER_NOTE = 'also reported via OpenRouter Broadcast';
export const SIDECAR_LABEL = 'Recorded by your sidecar (reported)';

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

export function isSidecarReportedRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.evidence === 'sidecar_reported') return true;
  if (row.source === 'sidecar') return true;
  if (row.trust_tier === 'reported_unverified' && row.label === SIDECAR_LABEL) return true;
  return false;
}

export function sidecarHostOf(row) {
  const raw = text(row?.upstream_origin || row?.route?.hub || '');
  if (!raw) return '';
  try {
    const url = raw.includes('://') ? new URL(raw) : new URL(`https://${raw}`);
    return url.hostname || '';
  } catch {
    return '';
  }
}

export function sidecarTokenLabel(value) {
  if (value === null || value === undefined) return 'Unknown';
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return String(value);
  return 'Unknown';
}

export function sidecarCostLabel(cost) {
  if (!isPlainObject(cost)) return 'Unknown';
  if (typeof cost.amount !== 'string' || cost.amount === '') return 'Unknown';
  if (typeof cost.currency !== 'string' || cost.currency === '') return 'Unknown';
  return `${cost.amount} ${cost.currency}`;
}

export function sidecarUsageUnknown(usage) {
  if (!isPlainObject(usage)) return true;
  return usage.prompt_tokens == null
    || usage.completion_tokens == null
    || usage.total_tokens == null;
}

export function generationIdOfOpenRouterRow(row) {
  if (!row || typeof row !== 'object') return '';
  if (typeof row.generation_id === 'string' && row.generation_id) return row.generation_id;
  if (isPlainObject(row.reported) && typeof row.reported.generation_id === 'string') {
    return row.reported.generation_id;
  }
  const ref = text(row.payment?.ref || row.payment_ref || '');
  const match = /^openrouter:[^:]+:(.+)$/.exec(ref);
  return match ? match[1] : '';
}

function isOpenRouterBroadcastBookRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.evidence === 'openrouter_reported') return true;
  if (row.source === 'openrouter_broadcast') return true;
  if (row.kind === 'openrouter_broadcast') return true;
  return false;
}

export function sidecarAlsoReportedViaOpenRouter(row, rows) {
  if (!isSidecarReportedRow(row)) return false;
  const gen = text(row.upstream_gen_id);
  if (!gen) return false;
  const list = Array.isArray(rows) ? rows : [];
  return list.some((other) => (
    other !== row
    && isOpenRouterBroadcastBookRow(other)
    && generationIdOfOpenRouterRow(other) === gen
  ));
}

export function sidecarRowsToTreasuryRows(rows, agentId) {
  const id = agentId != null ? String(agentId) : 'live';
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const host = sidecarHostOf(row);
    const model = text(row?.requested_model);
    const reported = text(row?.response_model_reported);
    const what = model
      ? (reported && reported !== model ? `${model} (reported ${reported})` : model)
      : 'Reported call';
    return {
      ...row,
      task_id: text(row?.receipt_id) || text(row?.call_id) || `sidecar-${id}`,
      agent_id: id,
      agent_name: `Agent ${id}`,
      what_bought: what,
      evidence: 'sidecar_reported',
      source: 'sidecar',
      collected: false,
      collected_at: row?.finished_at || row?.started_at || row?.stored_at || null,
      route: { hub: host || 'provider', model: model || undefined },
      payment: {
        rail: 'reported',
        ref: '',
        amount: null,
      },
      trust_tier: 'reported_unverified',
      label: SIDECAR_LABEL,
    };
  });
}

export function mergeLiveBookRows(entries, sidecarRows, agentId) {
  const live = Array.isArray(entries) ? entries : [];
  const sidecar = sidecarRowsToTreasuryRows(sidecarRows, agentId);
  return [...live, ...sidecar];
}

export function reportedSidecarTotalLabel(total) {
  if (!isPlainObject(total) || !Number.isInteger(total.count) || total.count <= 0) return '';
  const tokens = isPlainObject(total.tokens_reported) ? total.tokens_reported : {};
  const tokenText = tokens.complete === true && tokens.total_tokens != null
    ? `${tokens.total_tokens} tokens reported`
    : 'tokens reported: unknown';
  const costs = isPlainObject(total.cost_reported_by_currency) ? total.cost_reported_by_currency : {};
  const costParts = Object.keys(costs).sort().map((currency) => `${costs[currency]} ${currency}`);
  const costText = total.cost_complete === false
    ? (costParts.length ? `${costParts.join(', ')}; some costs unknown` : 'cost unknown')
    : (costParts.length ? costParts.join(', ') : 'cost unknown');
  return `Reported by your sidecar: ${total.count} calls, ${tokenText}, ${costText}`;
}
