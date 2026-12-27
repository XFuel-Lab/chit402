import type { AgentTreeNode } from '../lib/agentTree.mjs';
import { formatSpendUsd } from '../lib/sampleTreasury.mjs';

export default function BookAgentTree({
  tree,
  onInspect,
}: {
  tree: AgentTreeNode;
  onInspect: (taskId: string) => void;
}) {
  return (
    <section className="book-agent-tree" aria-label="Agent tree">
      <h3>Agent tree</h3>
      <p className="book-muted">Spend lineage from the root budget down to each paid call.</p>
      <TreeNode node={tree} onInspect={onInspect} />
    </section>
  );
}

function firstTaskId(node: AgentTreeNode): string | null {
  if (node.taskId) return node.taskId;
  const direct = node.children.find((child) => child.taskId);
  if (direct?.taskId) return direct.taskId;
  for (const child of node.children) {
    const found = firstTaskId(child);
    if (found) return found;
  }
  return null;
}

function TreeNode({
  node,
  onInspect,
}: {
  node: AgentTreeNode;
  onInspect: (taskId: string) => void;
}) {
  return (
    <div className={`book-tree-node book-tree-${node.kind}`}>
      <button
        type="button"
        className="book-tree-card"
        onClick={() => {
          const taskId = firstTaskId(node);
          if (taskId) onInspect(taskId);
        }}
      >
        <span className="book-tree-name">{node.name}</span>
        <span className="book-tree-spend">{node.kind === 'call' && node.spendAtomic === '0' ? 'Hidden' : formatSpendUsd(node.spendAtomic)}</span>
        {node.railLabel ? <span className="book-rail-chip">{node.railLabel}</span> : null}
        {node.status ? (
          <span className={`badge ${node.status === 'Verified' ? 'badge-green' : 'badge-orange'}`}>
            {node.status}
          </span>
        ) : null}
      </button>
      {node.children.length > 0 ? (
        <div className="book-tree-children">
          {node.children.map((child) => (
            <TreeNode key={child.id} node={child} onInspect={onInspect} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
