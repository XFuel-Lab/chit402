import { useState } from 'react';
import {
  DOUBLE_CHARGE_FLAG,
  capVsFinalLine,
  sellerLineModel,
  type BookCapContext,
} from '../lib/bookSeller.mjs';
import { applySpendCardCapLine } from '../lib/bookSpendCards.mjs';

export default function BookSellerLine({
  row,
  caps = null,
  showCap = false,
  doubleCharge = false,
  compact = false,
  rewriteCapLine,
}: {
  row: unknown;
  caps?: BookCapContext | null;
  showCap?: boolean;
  doubleCharge?: boolean;
  compact?: boolean;
  rewriteCapLine?: (line: string) => string;
}) {
  const model = sellerLineModel(row);
  const rawCapLine = showCap ? capVsFinalLine(row, caps) : '';
  const capLine = applySpendCardCapLine(rawCapLine, rewriteCapLine);
  const [copied, setCopied] = useState(false);
  const seller = model.seller;
  if (model.hidden) return null;

  return (
    <div className={compact ? 'book-seller-line book-seller-line-compact' : 'book-seller-line'}>
      <div className="book-seller-main">
        <span className="book-seller-k">{model.label}</span>
        {' '}
        <span
          className={seller.isAddress ? 'book-seller-value book-seller-address' : 'book-seller-value'}
          title={seller.full || seller.display}
        >
          {seller.display}
        </span>
        {seller.isAddress && seller.copyValue ? (
          <button
            type="button"
            className="book-ghost-action"
            onClick={(event) => {
              event.stopPropagation();
              void navigator.clipboard.writeText(seller.copyValue).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1600);
              }).catch(() => {});
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        ) : null}
      </div>
      {model.sidecarNote ? <p className="book-seller-sidecar">{model.sidecarNote}</p> : null}
      {model.refundLine ? <p className="book-seller-refund">{model.refundLine}</p> : null}
      {capLine && !model.sidecarNote ? <p className="book-seller-cap">{capLine}</p> : null}
      {doubleCharge ? <p className="book-seller-double">{DOUBLE_CHARGE_FLAG}</p> : null}
    </div>
  );
}
