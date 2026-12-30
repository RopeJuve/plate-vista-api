import Payment from "./payment.model.js";
import Refund from "./refund.model.js";

// A Refund's Kassenbeleg is signed after its Payment's, so that the TSE never
// holds a negative receipt without its positive one (ADR-0012). The Payment
// decides; `tse.waitsForPayment` on the Refund only tells staff about it.

// A Payment without a `tse` part, from before the TSE, holds nothing up.
const UNSIGNED = Object.freeze(["PENDING", "FAILED"]);

export const isPaymentUnsigned = async ({ restaurantId, paymentId }, mongoSession = null) =>
  Boolean(await Payment.exists({ _id: paymentId, restaurantId, "tse.status": { $in: UNSIGNED } }).session(mongoSession));

// The Refunds that match `due` and whose Payment does not hold them up, in the
// order of `sort`. Across restaurants.
export const findSignableRefunds = ({ due, sort, limit }) =>
  Refund.aggregate([
    { $match: due },
    { $sort: sort },
    {
      $lookup: {
        from: Payment.collection.name,
        localField: "paymentId",
        foreignField: "_id",
        pipeline: [{ $match: { "tse.status": { $in: UNSIGNED } } }, { $project: { _id: 1 } }],
        as: "unsignedPayment",
      },
    },
    { $match: { unsignedPayment: { $size: 0 } } },
    { $limit: limit },
    { $project: { _id: 1 } },
  ]).option({ skipTenant: true });
