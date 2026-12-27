/**
 * Visual Agent Tree builder.
 * Uses parent, child, and lineage fields when a live row has them.
 * Flat live rows group under their agent root.
 * Each agent node is attached under exactly one parent.
 */
import { payableAmount, railLabel, rowHidesAmount, spendStatusLabel } from './sampleTreasury.mjs';

export const LINEAGE_ARRAY_FIELDS = ['lineage', 'hops', 'delegation'];
export const LINEAGE_PARENT_FIELDS = ['parent_agent_id', 'parentAgentId', 'delegated_from', 'from_agent', 'parent_ref'];
export const LINEAGE_CHILD_FIELDS = ['child_agent_id', 'childAgentId', 'delegated_to', 'to_agent'];

function text(value) {
  if (value == null) return '';
  return String(value).trim();
}

function hopList(row) {
  for (const field of LINEAGE_ARRAY_FIELDS) {
    if (Array.isArray(row?.[field]) && row[field].length) return row[field];
  }
  return [];
}

function parentAgentId(row) {
  for (const field of LINEAGE_PARENT_FIELDS) {
    const value = text(row?.[field]);
    if (value) return value;
  }
  return '';
}

function childAgentId(row) {
  for (const field of LINEAGE_CHILD_FIELDS) {
    const value = text(row?.[field]);
    if (value) return value;
  }
  return '';
}

function agentKey(row, fallback = 'agent') {
  return text(row?.agent_id || row?.agentId || row?.authority?.subject_handle) || fallback;
}

function agentName(row, fallback) {
  return text(row?.agent_name || row?.agentName || row?.authority?.subject_handle) || fallback;
}

function addSpend(node, amount) {
  try {
    node.spendAtomic = (BigInt(node.spendAtomic || '0') + BigInt(amount || '0')).toString();
  } catch {
    /* skip malformed */
  }
}

function makeNode(partial) {
  return {
    id: partial.id,
    kind: partial.kind,
    name: partial.name,
    rail: partial.rail || null,
    railLabel: partial.rail ? railLabel(partial.rail) : null,
    spendAtomic: '0',
    verified: partial.verified ?? null,
    status: partial.status || null,
    taskId: partial.taskId || null,
    amountHidden: partial.amountHidden === true,
    children: [],
  };
}

function findChild(node, id) {
  return node.children.find((child) => child.id === id) || null;
}

function ensureChild(node, partial) {
  let child = findChild(node, partial.id);
  if (!child) {
    child = makeNode(partial);
    node.children.push(child);
  }
  return child;
}

function attachLeaf(parent, row) {
  const hidden = rowHidesAmount(row);
  const amount = hidden ? '0' : payableAmount(row).toString();
  const leaf = makeNode({
    id: `task:${row.task_id}`,
    kind: 'call',
    name: text(row.what_bought) || text(row.route?.model) || text(row.task_id) || 'Paid call',
    rail: row?.payment?.rail || row?.rail,
    verified: spendStatusLabel(row) === 'Verified',
    status: spendStatusLabel(row),
    taskId: row.task_id,
    amountHidden: hidden,
  });
  leaf.spendAtomic = amount;
  parent.children.push(leaf);
  return leaf;
}

function walkRollup(node) {
  for (const child of node.children) walkRollup(child);
  if (node.kind === 'call') return;
  let total = 0n;
  for (const child of node.children) {
    try {
      total += BigInt(child.spendAtomic || '0');
    } catch {
      /* skip */
    }
  }
  if (node.children.length) node.spendAtomic = total.toString();
}

export function rowHasLineage(row) {
  return hopList(row).length > 0 || !!parentAgentId(row) || !!childAgentId(row);
}

function hasLineage(rows) {
  return rows.some((row) => rowHasLineage(row));
}

function hopId(hop, index) {
  return text(hop?.agent_id || hop?.id || hop?.name) || `hop-${index}`;
}

function cyclicAgentIds(agents, parentOf) {
  const cyclic = new Set();
  for (const id of agents.keys()) {
    const path = [];
    const index = new Map();
    let cur = id;
    while (cur && parentOf.has(cur)) {
      if (index.has(cur)) {
        for (let i = index.get(cur); i < path.length; i += 1) cyclic.add(path[i]);
        break;
      }
      index.set(cur, path.length);
      path.push(cur);
      cur = parentOf.get(cur);
    }
  }
  return cyclic;
}

function buildFromLineage(rows, rootName, rootCap) {
  const root = makeNode({
    id: 'root-budget',
    kind: 'root',
    name: rootName || 'Root Budget',
  });
  if (rootCap) root.capAtomic = String(rootCap);

  const agents = new Map();
  const parentOf = new Map();
  const parentDepth = new Map();

  function agentNode(id, partial) {
    if (!agents.has(id)) agents.set(id, makeNode(partial));
    return agents.get(id);
  }

  function rememberParent(childId, parentId, depth) {
    if (!childId || !parentId || childId === parentId) return;
    const prev = parentDepth.get(childId) || 0;
    if (!parentOf.has(childId) || depth >= prev) {
      parentOf.set(childId, parentId);
      parentDepth.set(childId, depth);
    }
  }

  for (const row of rows) {
    const hops = hopList(row);
    if (hops.length) {
      hops.forEach((hop, index) => {
        const id = hopId(hop, index);
        agentNode(id, {
          id: `agent:${id}`,
          kind: index === 0 ? 'coordinator' : 'specialist',
          name: text(hop.name) || id,
          rail: hop.rail,
          verified: hop.verified !== false,
          status: hop.verified === false ? 'Pending' : 'Verified',
        });
        if (index > 0) rememberParent(id, hopId(hops[index - 1], index - 1), hops.length);
      });
    } else {
      const selfId = agentKey(row);
      agentNode(selfId, {
        id: `agent:${selfId}`,
        kind: parentAgentId(row) ? 'specialist' : 'coordinator',
        name: agentName(row, selfId),
        rail: row?.payment?.rail,
      });
      const parentId = parentAgentId(row);
      if (parentId) {
        agentNode(parentId, {
          id: `agent:${parentId}`,
          kind: 'coordinator',
          name: parentId,
        });
        rememberParent(selfId, parentId, 2);
      }
      const childId = childAgentId(row);
      if (childId) {
        agentNode(childId, {
          id: `agent:${childId}`,
          kind: 'specialist',
          name: childId,
        });
        rememberParent(childId, selfId, 2);
      }
    }
  }

  const cyclic = cyclicAgentIds(agents, parentOf);
  for (const [id, node] of agents) {
    const parentId = parentOf.get(id);
    if (!cyclic.has(id) && parentId && agents.get(parentId) && parentId !== id) {
      const parent = agents.get(parentId);
      if (!findChild(parent, node.id)) parent.children.push(node);
    } else if (!findTreeNode(root, node.id)) {
      root.children.push(node);
    }
  }
  for (const [id, node] of agents) {
    if (!findTreeNode(root, node.id)) root.children.push(node);
  }

  for (const row of rows) {
    const hops = hopList(row);
    const selfId = hops.length ? hopId(hops[hops.length - 1], hops.length - 1) : agentKey(row);
    const self = agents.get(selfId);
    if (!self) continue;
    attachLeaf(self, row);
  }

  walkRollup(root);
  return root;
}

function buildFlat(rows, rootName, fallbackAgent) {
  const root = makeNode({
    id: 'root-budget',
    kind: 'root',
    name: rootName || 'Root Budget',
  });
  const groups = new Map();
  for (const row of rows) {
    const id = agentKey(row, fallbackAgent || 'agent');
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  for (const [id, group] of groups) {
    const agent = ensureChild(root, {
      id: `agent:${id}`,
      kind: 'agent',
      name: agentName(group[0], fallbackAgent ? `Agent ${fallbackAgent}` : id),
      rail: group[0]?.payment?.rail,
    });
    for (const row of group) {
      attachLeaf(agent, row);
      addSpend(agent, payableAmount(row).toString());
    }
  }
  walkRollup(root);
  return root;
}

/**
 * Build a spend lineage tree.
 * Sample and live rows with hops become a multi-level tree.
 * Live rows with no hops group under their agent root.
 */
export function buildAgentTree(entries, options = {}) {
  const rows = Array.isArray(entries) ? entries.filter((row) => row && row.task_id) : [];
  const rootName = options.rootName || 'Root Budget';
  if (!rows.length) {
    return makeNode({ id: 'root-budget', kind: 'root', name: rootName });
  }
  if (options.forceFlat || !hasLineage(rows)) {
    return buildFlat(rows, rootName, options.agentId);
  }
  return buildFromLineage(rows, rootName, options.rootCap);
}

export function flattenAgentTree(node, depth = 0, out = []) {
  if (!node) return out;
  out.push({ ...node, depth, children: undefined });
  for (const child of node.children || []) flattenAgentTree(child, depth + 1, out);
  return out;
}

export function findTreeNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const found = findTreeNode(child, id);
    if (found) return found;
  }
  return null;
}

export function lineageForRow(row) {
  const hops = hopList(row);
  if (hops.length) {
    return hops.map((hop, index) => ({
      id: text(hop.agent_id || hop.id) || `hop-${index}`,
      name: text(hop.name) || text(hop.agent_id) || `Hop ${index + 1}`,
      amount: hop.amount != null ? String(hop.amount) : (row?.payment?.amount ?? null),
      rail: hop.rail || row?.payment?.rail || null,
      verified: hop.verified !== false && spendStatusLabel(row) === 'Verified',
    }));
  }
  const parentId = parentAgentId(row);
  const selfId = agentKey(row, '');
  const hopsOut = [];
  if (parentId) {
    hopsOut.push({
      id: parentId,
      name: parentId,
      amount: row?.payment?.amount ?? null,
      rail: row?.payment?.rail || null,
      verified: spendStatusLabel(row) === 'Verified',
    });
  }
  if (selfId) {
    hopsOut.push({
      id: selfId,
      name: agentName(row, selfId),
      amount: row?.payment?.amount ?? null,
      rail: row?.payment?.rail || null,
      verified: spendStatusLabel(row) === 'Verified',
    });
  }
  return hopsOut;
}

export function uniqueCallSpendAtomic(node) {
  const seen = new Set();
  let total = 0n;
  function walk(current) {
    if (!current) return;
    if (current.kind === 'call' && current.taskId && !seen.has(current.taskId)) {
      seen.add(current.taskId);
      try {
        total += BigInt(current.spendAtomic || '0');
      } catch {
        /* skip */
      }
    }
    for (const child of current.children || []) walk(child);
  }
  walk(node);
  return total.toString();
}
