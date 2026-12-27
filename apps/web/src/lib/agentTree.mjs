/**
 * Visual Agent Tree builder.
 * Uses parent, child, and lineage fields when a live row has them.
 * Flat live rows group under their agent root.
 */
import { payableAmount, railLabel, spendStatusLabel } from './sampleTreasury.mjs';

function text(value) {
  if (value == null) return '';
  return String(value).trim();
}

function hopList(row) {
  if (Array.isArray(row?.lineage) && row.lineage.length) return row.lineage;
  if (Array.isArray(row?.hops) && row.hops.length) return row.hops;
  if (Array.isArray(row?.delegation) && row.delegation.length) return row.delegation;
  return [];
}

function parentAgentId(row) {
  return text(row?.parent_agent_id || row?.parentAgentId || row?.delegated_from || row?.from_agent);
}

function childAgentId(row) {
  return text(row?.child_agent_id || row?.childAgentId || row?.delegated_to || row?.to_agent);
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
  const amount = payableAmount(row).toString();
  const leaf = makeNode({
    id: `task:${row.task_id}`,
    kind: 'call',
    name: text(row.what_bought) || text(row.route?.model) || text(row.task_id) || 'Paid call',
    rail: row?.payment?.rail || row?.rail,
    verified: spendStatusLabel(row) === 'Verified',
    status: spendStatusLabel(row),
    taskId: row.task_id,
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

function hasLineage(rows) {
  return rows.some((row) => hopList(row).length > 0 || parentAgentId(row) || childAgentId(row));
}

function buildFromLineage(rows, rootName, rootCap) {
  const root = makeNode({
    id: 'root-budget',
    kind: 'root',
    name: rootName || 'Root Budget',
  });
  if (rootCap) root.capAtomic = String(rootCap);

  const agents = new Map();
  function agentNode(id, partial) {
    if (!agents.has(id)) agents.set(id, makeNode(partial));
    return agents.get(id);
  }

  for (const row of rows) {
    const hops = hopList(row);
    if (hops.length) {
      hops.forEach((hop, index) => {
        const id = text(hop.agent_id || hop.id || hop.name) || `hop-${index}`;
        agentNode(id, {
          id: `agent:${id}`,
          kind: index === 0 ? 'coordinator' : 'specialist',
          name: text(hop.name) || id,
          rail: hop.rail,
          verified: hop.verified !== false,
          status: hop.verified === false ? 'Pending' : 'Verified',
        });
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
      }
    }
  }

  for (const row of rows) {
    const hops = hopList(row);
    const selfId = hops.length
      ? text(hops[hops.length - 1].agent_id || hops[hops.length - 1].id || hops[hops.length - 1].name)
      : agentKey(row);
    const parentId = hops.length > 1
      ? text(hops[0].agent_id || hops[0].id || hops[0].name)
      : parentAgentId(row);
    if (hops.length > 1) {
      const coordinator = agents.get(parentId);
      for (let i = 1; i < hops.length; i += 1) {
        const hopId = text(hops[i].agent_id || hops[i].id || hops[i].name);
        const hopNode = agents.get(hopId);
        if (coordinator && hopNode && hopNode.id !== coordinator.id && !findChild(coordinator, hopNode.id)) {
          coordinator.children.push(hopNode);
        }
      }
    }
    const self = agents.get(selfId);
    if (!self) continue;
    if (parentId && parentId !== selfId && agents.get(parentId)) {
      const parent = agents.get(parentId);
      if (!findChild(parent, self.id) && self.id !== parent.id) parent.children.push(self);
    } else if (!findTreeNode(root, self.id)) {
      root.children.push(self);
    }
    attachLeaf(self, row);
  }

  for (const node of agents.values()) {
    const attached = findTreeNode(root, node.id);
    if (!attached) root.children.push(node);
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
