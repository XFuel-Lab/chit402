import type { TreasuryRow } from './sampleTreasury.mjs';

export interface AgentTreeNode {
  id: string;
  kind: string;
  name: string;
  rail: string | null;
  railLabel: string | null;
  spendAtomic: string;
  verified: boolean | null;
  status: string | null;
  taskId: string | null;
  amountHidden?: boolean;
  capAtomic?: string;
  children: AgentTreeNode[];
}

export interface LineageHopView {
  id: string;
  name: string;
  amount: string | null;
  rail: string | null;
  verified: boolean;
}

export const LINEAGE_ARRAY_FIELDS: string[];
export const LINEAGE_PARENT_FIELDS: string[];
export const LINEAGE_CHILD_FIELDS: string[];
export function rowHasLineage(row: TreasuryRow | null | undefined): boolean;
export function uniqueCallSpendAtomic(node: AgentTreeNode | null | undefined): string;
export function buildAgentTree(
  entries: TreasuryRow[] | unknown[],
  options?: {
    rootName?: string;
    rootCap?: string;
    agentId?: string | number | null;
    forceFlat?: boolean;
  },
): AgentTreeNode;
export function flattenAgentTree(
  node: AgentTreeNode | null | undefined,
  depth?: number,
  out?: Array<AgentTreeNode & { depth: number }>,
): Array<AgentTreeNode & { depth: number }>;
export function findTreeNode(node: AgentTreeNode | null | undefined, id: string): AgentTreeNode | null;
export function lineageForRow(row: TreasuryRow | null | undefined): LineageHopView[];
