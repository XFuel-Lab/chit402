/**
 * /book review and Dispute Pack stay off until the acceptance packet route
 * is live. The switch is a single boolean and defaults to off.
 */
export const BOOK_REVIEW_CONTROLS = false;

export function bookReviewControlsEnabled(flag = BOOK_REVIEW_CONTROLS) {
  return flag === true;
}

export function bookReviewSurface({
  enabled = BOOK_REVIEW_CONTROLS,
  sampleOnly = false,
  live = false,
  hideReceipt = false,
  reviewUnavailable = false,
  reviewError = null,
} = {}) {
  const on = bookReviewControlsEnabled(enabled);
  const sampleBook = sampleOnly || !live;
  const liveReview = on && live && !sampleOnly && !hideReceipt;
  return {
    showAcceptedCheck: on,
    showPaidOnce: true,
    showVerifiedOffline: true,
    showCheckLink: !hideReceipt,
    showPolicyNotice: hideReceipt,
    showSampleNotice: on && !hideReceipt && sampleBook,
    showUnavailableNotice: liveReview && reviewUnavailable === true,
    showReviewError: liveReview && reviewUnavailable !== true && Boolean(reviewError),
    showRetry: liveReview && reviewUnavailable !== true && Boolean(reviewError),
    showApprove: liveReview && reviewUnavailable !== true,
    showFlag: liveReview && reviewUnavailable !== true,
    showFlagForm: liveReview && reviewUnavailable !== true,
    showDisputePack: liveReview,
    fetchAcceptance: on && live && !sampleOnly,
    fetchPacket: on && live && !sampleOnly,
    twoChecks: !on,
  };
}
