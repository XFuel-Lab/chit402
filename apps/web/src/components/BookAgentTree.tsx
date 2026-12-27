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

function TreeNode({
  node,
  onInspect,
}: {
  node: AgentTreeNode;
  onInspect: (taskId: string) => void;
}) {
  const clickable = node.kind === 'call' && node.taskId;
  return (
    <div className={`book-tree-node book-tree-${node.kind}`}>
      <button
        type="button"
        className="book-tree-card"
        onClick={() => {
          if (clickable && node.taskId) onInspect(node.taskId);
        }}
      >
        <span className="book-tree-name">{node.name}</span>
        <span className="book-tree-spend">{formatSpendUsd(node.spendAtomic)}</span>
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
