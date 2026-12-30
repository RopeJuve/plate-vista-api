import { getBillLines } from "../ordering/order.service.js";

// The bill's lines as the Payment paid them: a Pickup's are kept on it, a
// table's are read from its orders, which never change once they are paid.
export const paidLinesOf = async (payment) =>
  payment.lines?.length ? payment.lines : getBillLines(payment.restaurantId, payment.sessionId);
