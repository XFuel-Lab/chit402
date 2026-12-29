export const BOOK_REVIEW_CONTROLS: boolean;

export function bookReviewControlsEnabled(flag?: boolean): boolean;

export interface BookReviewSurfaceInput {
  enabled?: boolean;
  sampleOnly?: boolean;
  live?: boolean;
  hideReceipt?: boolean;
  reviewUnavailable?: boolean;
  reviewError?: string | null;
}

export interface BookReviewSurface {
  showAcceptedCheck: boolean;
  showPaidOnce: boolean;
  showVerifiedOffline: boolean;
  showCheckLink: boolean;
  showPolicyNotice: boolean;
  showSampleNotice: boolean;
  showUnavailableNotice: boolean;
  showReviewError: boolean;
  showRetry: boolean;
  showApprove: boolean;
  showFlag: boolean;
  showFlagForm: boolean;
  showDisputePack: boolean;
  fetchAcceptance: boolean;
  fetchPacket: boolean;
  twoChecks: boolean;
}

export function bookReviewSurface(input?: BookReviewSurfaceInput): BookReviewSurface;
