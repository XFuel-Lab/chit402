import { createWalletClient, custom, type Hex, type TypedDataDomain } from 'viem';
import { REVIEW_NEEDS_WALLET } from './bookPhase2.mjs';

type EthereumProvider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
};

function ethereumProvider(): EthereumProvider | null {
  if (typeof window === 'undefined') return null;
  const eth = (window as Window & { ethereum?: EthereumProvider }).ethereum;
  return eth && typeof eth.request === 'function' ? eth : null;
}

export async function signBuyerTypedData(typed: {
  domain: Record<string, unknown>;
  types: Record<string, unknown>;
  primaryType: string;
  message: Record<string, unknown>;
}): Promise<{ ok: true; signature: string } | { ok: false; message: string }> {
  const provider = ethereumProvider();
  if (!provider) return { ok: false, message: REVIEW_NEEDS_WALLET };
  try {
    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    const account = Array.isArray(accounts) && typeof accounts[0] === 'string' ? accounts[0] : '';
    if (!account) return { ok: false, message: REVIEW_NEEDS_WALLET };
    const client = createWalletClient({
      transport: custom(provider),
    });
    const signature = await client.signTypedData({
      account: account as Hex,
      domain: typed.domain as TypedDataDomain,
      types: typed.types as Record<string, Array<{ name: string; type: string }>>,
      primaryType: typed.primaryType,
      message: typed.message,
    });
    if (typeof signature !== 'string' || !signature) {
      return { ok: false, message: REVIEW_NEEDS_WALLET };
    }
    return { ok: true, signature };
  } catch {
    return { ok: false, message: REVIEW_NEEDS_WALLET };
  }
}
