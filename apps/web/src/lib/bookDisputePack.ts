import {
  PACK_UNAVAILABLE,
  downloadJsonFile,
  fetchDisputePack,
} from './bookPhase2.mjs';

export async function downloadDisputePackForReceipt(params: {
  apiV1: string;
  agentId: number;
  session: string;
  receiptId: string;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const packed = await fetchDisputePack(params.apiV1, {
      agentId: params.agentId,
      session: params.session,
      receiptId: params.receiptId,
    });
    if (!packed.ok) {
      return { ok: false, message: packed.message || PACK_UNAVAILABLE };
    }
    downloadJsonFile(packed.packet, packed.filename);
    return { ok: true };
  } catch {
    return { ok: false, message: PACK_UNAVAILABLE };
  }
}
