// Why Stripe did not send a Refund's money back, in the contract's words, each
// with the sentence staff read (docs/payments-contract.md, RefundFailureReason).
const MESSAGES = {
  INSUFFICIENT_BALANCE: "There was not enough money on the Payout Account for this refund.",
  CARD_LOST_OR_STOLEN: "The guest's card was reported lost or stolen.",
  CARD_EXPIRED_OR_CANCELLED: "The guest's card has expired or was cancelled.",
  DECLINED: "The guest's bank declined the refund.",
  DISPUTED: "The guest has disputed this payment with their bank.",
  ALREADY_REFUNDED: "This payment was already refunded outside Plate Vista.",
  CANCELLED: "The refund was cancelled at Stripe.",
  OTHER: "The refund could not be sent to the guest's card.",
};

const failure = (reason, message = MESSAGES[reason]) => ({ reason, message });

const REASON_OF_FAILURE = {
  insufficient_funds: "INSUFFICIENT_BALANCE",
  lost_or_stolen_card: "CARD_LOST_OR_STOLEN",
  expired_or_canceled_card: "CARD_EXPIRED_OR_CANCELLED",
  declined: "DECLINED",
  charge_for_pending_refund_disputed: "DISPUTED",
  merchant_request: "CANCELLED",
};

// Stripe made the refund, but it failed or was cancelled.
export const failureOf = ({ status, failureReason }) => {
  if (Object.hasOwn(REASON_OF_FAILURE, failureReason)) return failure(REASON_OF_FAILURE[failureReason]);
  return failure(status === "canceled" ? "CANCELLED" : "OTHER");
};

const REASON_OF_REFUSAL = {
  charge_already_refunded: "ALREADY_REFUNDED",
  charge_disputed: "DISPUTED",
  balance_insufficient: "INSUFFICIENT_BALANCE",
  insufficient_funds: "INSUFFICIENT_BALANCE",
};

// Stripe refused to make the refund.
export const refusalOf = ({ code, message }) =>
  Object.hasOwn(REASON_OF_REFUSAL, code)
    ? failure(REASON_OF_REFUSAL[code])
    : failure("REFUSED", `Stripe refused the refund: ${message}`);

// Why Stripe has not finished it yet.
export const pendingReasonOf = ({ pendingReason }) =>
  pendingReason === "insufficient_funds" ? "INSUFFICIENT_BALANCE" : "PROCESSING";
