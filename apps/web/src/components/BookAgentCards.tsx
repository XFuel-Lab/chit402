import { useState } from 'react';
import { parseUsdcInput } from '../lib/agentBook';
import { formatSpendUsd, railLabel } from '../lib/sampleTreasury.mjs';

export interface AgentCardModel {
  id: string;
  name: string;
  agentId: string;
  rail: string;
  spentAtomic: string;
  capAtomic: string;
  paused: boolean;
  status: string;
  pct: number;
}

export default function BookAgentCards({
  agents,
  interactive,
  liveNote,
  onCap,
  onPause,
}: {
  agents: AgentCardModel[];
  interactive: boolean;
  liveNote?: string | null;
  onCap?: (id: string, capAtomic: string) => void;
  onPause?: (id: string, paused: boolean) => void;
}) {
  return (
    <section className="book-agent-cards" aria-label="Agent controls">
      <div className="book-section-head">
        <h3>Agent controls</h3>
        {liveNote ? <p className="book-muted">{liveNote}</p> : null}
      </div>
      <div className="book-agent-grid">
        {agents.map((agent) => (
          <AgentCard
            key={agent.id}
            agent={agent}
            interactive={interactive}
            onCap={onCap}
            onPause={onPause}
          />
        ))}
      </div>
    </section>
  );
}

function AgentCard({
  agent,
  interactive,
  onCap,
  onPause,
}: {
  agent: AgentCardModel;
  interactive: boolean;
  onCap?: (id: string, capAtomic: string) => void;
  onPause?: (id: string, paused: boolean) => void;
}) {
  const [draft, setDraft] = useState('');
  const [capHint, setCapHint] = useState<string | null>(null);
  const tone = agent.status === 'Paused' ? 'orange' : agent.status === 'Near cap' ? 'orange' : 'green';
  return (
    <article className="card book-agent-card">
      <div className="book-agent-card-head">
        <div>
          <div className="book-agent-name">{agent.name}</div>
          <div className="book-muted">Agent {agent.agentId}</div>
        </div>
        <span className={`badge badge-${tone}`}>{agent.status}</span>
      </div>
      <div className="book-agent-spend">
        <span>{formatSpendUsd(agent.spentAtomic)}</span>
        <span className="book-muted">of {formatSpendUsd(agent.capAtomic)}</span>
      </div>
      <div className="progress-bar">
        <div className="progress-bar-fill" style={{ width: `${agent.pct}%` }} />
      </div>
      <div className="book-rail-chips">
        <span className="book-rail-chip">{railLabel(agent.rail)}</span>
      </div>
      {interactive ? (
        <div className="book-agent-controls">
          <input
            className="input"
            type="text"
            inputMode="decimal"
            placeholder="New cap"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            aria-label={`Cap for ${agent.name}`}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              const parsed = parseUsdcInput(draft);
              if (!parsed || parsed === '0') {
                setCapHint('Enter a USDC amount above zero.');
                return;
              }
              if (onCap) {
                onCap(agent.id, parsed);
                setDraft('');
                setCapHint(null);
              }
            }}
          >
            Set cap
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onPause?.(agent.id, !agent.paused)}
          >
            {agent.paused ? 'Resume' : 'Pause'}
          </button>
        </div>
      ) : null}
      {capHint ? <p className="book-muted">{capHint}</p> : null}
    </article>
  );
}
