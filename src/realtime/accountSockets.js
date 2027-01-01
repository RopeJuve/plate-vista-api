import { logger } from "../shared/logger.js";
import { postToRender, runsOnVercel } from "../shared/renderChannel.js";
import { closeRoom, employeeRoom } from "./rooms.js";

// What can happen to a staff account while its sockets are open.
export const ACCOUNT_CHANGES = Object.freeze({ DELETED: "DELETED", POSITION_CHANGED: "POSITION_CHANGED" });

// 4001 makes the client refresh its token, which then has the new position.
export const ACCOUNT_CLOSE = Object.freeze({
  [ACCOUNT_CHANGES.DELETED]: { code: 4003, reason: "account deleted" },
  [ACCOUNT_CHANGES.POSITION_CHANGED]: { code: 4001, reason: "position changed" },
});

export const closeEmployeeSocketsLocal = ({ restaurantId, employeeId, change }) => {
  const { code, reason } = ACCOUNT_CLOSE[change];
  closeRoom(employeeRoom(restaurantId, employeeId), code, reason);
};

// Render owns the sockets, so Vercel asks it to close them. If that ping is
// lost, they still end with their access token.
export const closeEmployeeSockets = ({ restaurantId, employeeId, change }) => {
  const target = { restaurantId: String(restaurantId), employeeId: String(employeeId), change };
  if (!runsOnVercel()) {
    closeEmployeeSocketsLocal(target);
    return;
  }
  if (!postToRender("/internal/close-employee-sockets", target, target)) {
    logger.warn(target, "closing employee sockets skipped: Render is not configured");
  }
};
