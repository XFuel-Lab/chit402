import {
  bookWindowQuery,
  formatUsd,
  type BookSummary,
  type BookWindowPreset,
} from '../lib/agentBook';
import { formatSpendUsd, railLabel } from '../lib/sampleTreasury.mjs';

const PRESETS: Array<{ id: BookWindowPreset; label: string }> = [
  { id: '24h', label: 'Today' },
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
  { id: 'all', label: 'All' },
];

const EMPTY_SUMMARY: BookSummary = {
  spend_atomic: '0',
  payments: 0,
  vendors_paid: 0,
  receipts: 0,
  receipts_verified: 0,
  verified_percent: 0,
};

function Sparkline({ bars }: { bars: Array<{ height: number }> }) {
  const width = 88;
  const height = 28;
  const gap = 3;
  const barW = bars.length ? (width - gap * (bars.length - 1)) / bars.length : 0;
  return (
    <svg className="book-kpi-spark" viewBox={`0 0 ${width} ${height}`} width={width} height={height} aria-hidden="true">
      {bars.map((bar, i) => {
        const h = Math.max(2, Math.round((bar.height / 100) * (height - 2)));
        const x = i * (barW + gap);
        const y = height - h;
        return <rect key={i} x={x} y={y} width={barW} height={h} rx="1" fill="#00d4ff" />;
      })}
    </svg>
  );
}

export default function BookKpiStrip({
  summary,
  windowLabel,
  preset = null,
  onPreset,
  pending = false,
  remainingAtomic = null,
  capAtomic = null,
  remainingPct = 0,
  agentCount = 0,
  rails = [],
  sparkline = [],
}: {
  summary?: BookSummary | null;
  windowLabel: string;
  preset?: BookWindowPreset | null;
  onPreset?: (preset: BookWindowPreset) => void;
  pending?: boolean;
  remainingAtomic?: string | null;
  capAtomic?: string | null;
  remainingPct?: number;
  agentCount?: number;
  rails?: string[];
  sparkline?: Array<{ height: number }>;
}) {
  const tiles = summary ?? EMPTY_SUMMARY;
  const spend = formatUsd(tiles.spend_atomic);
  const payments = Number.isFinite(tiles.payments) ? tiles.payments : 0;
  const vendors = Number.isFinite(tiles.vendors_paid) ? tiles.vendors_paid : 0;
  const verified = Number.isFinite(tiles.receipts_verified) ? tiles.receipts_verified : 0;
  const receipts = Number.isFinite(tiles.receipts) ? tiles.receipts : 0;
  const verifiedPct = receipts === 0 ? 0 : Math.round((verified * 1000) / receipts) / 10;
  const remainingLabel = remainingAtomic != null ? formatSpendUsd(remainingAtomic) : 'No cap set';
  const usedPct = capAtomic ? Math.min(100, Math.max(0, 100 - remainingPct)) : 0;

  return (
    <section className="book-kpi" aria-label="Spend summary">
      <div className="book-kpi-head">
        <h3>{windowLabel}</h3>
        {onPreset && preset && (
          <div className="book-window-pills" role="group" aria-label="Spend window">
            {PRESETS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="book-window-pill"
                aria-pressed={preset === item.id}
                onClick={() => onPreset(item.id)}
              >
                {item.label === 'All' || bookWindowQuery(item.id).label === 'All time' ? 'All' : item.label}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="book-kpi-strip">
        <div className="card book-stat-card book-kpi-card">
          <div className="stat-label">Total Spent</div>
          <div className="book-stat-value">{pending ? '...' : spend}</div>
          <div className="book-kpi-spark-row">
            {!pending && sparkline.length > 0 ? <Sparkline bars={sparkline} /> : null}
          </div>
          <div className="book-kpi-caption">{pending ? 'Updating' : 'Spend in this period'}</div>
        </div>
        <div className="card book-stat-card book-kpi-card">
          <div className="stat-label">Budget Remaining</div>
          <div className="book-stat-value">{pending ? '...' : remainingLabel}</div>
          <div className="progress-bar book-kpi-progress" aria-hidden="true">
            <div className="progress-bar-fill" style={{ width: `${usedPct}%` }} />
          </div>
          <div className="book-kpi-caption">
            {capAtomic ? `${usedPct.toFixed(0)}% of cap used` : 'No cap on this book'}
          </div>
        </div>
        <div className="card book-stat-card book-kpi-card">
          <div className="stat-label">Verified Coverage</div>
          <div className="book-stat-value">{pending ? '...' : `${verifiedPct}%`}</div>
          <div className="book-kpi-caption">
            {pending ? 'Updating' : (
              <>
                <span className="badge badge-green book-verified-badge">Verified</span>
                {` ${verified} of ${receipts} receipts`}
              </>
            )}
          </div>
          <span className="book-kpi-legacy">Checked {verified}. Payments {payments}. Vendors paid {vendors}.</span>
        </div>
        <div className="card book-stat-card book-kpi-card">
          <div className="stat-label">Active Agents & Rails</div>
          <div className="book-stat-value">{pending ? '...' : agentCount}</div>
          <div className="book-rail-chips">
            {rails.map((rail) => (
              <span key={rail} className="book-rail-chip">{railLabel(rail) === rail ? rail : railLabel(rail)}</span>
            ))}
          </div>
          <div className="book-kpi-caption">{pending ? 'Updating' : 'Agents spending in this period'}</div>
        </div>
      </div>
    </section>
  );
}
