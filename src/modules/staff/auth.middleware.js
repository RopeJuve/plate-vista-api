import mongoose from "mongoose";
import { asyncRoute } from "../../shared/asyncRoute.js";
import { positionOf, tokenType, verifyToken } from "../../shared/auth.js";
import Employee from "./employee.model.js";

// Realtime tickets only open a WebSocket. They must not sign in to HTTP
// routes, where one could be traded for a fresh ticket forever.
const HTTP_TOKEN_TYPES = new Set(["access", "guest"]);

export const requireAuth = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ message: "Unauthorized" });
  const token = authHeader.split(" ")[1];
  if (!token) return res.status(401).json({ message: "Unauthorized" });
  try {
    const payload = verifyToken(token);
    if (!HTTP_TOKEN_TYPES.has(tokenType(payload))) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    req.token = token;
    req.user = payload;
    req.auth = payload;
    next();
  } catch (error) {
    return res.status(401).json({ message: "Unauthorized" });
  }
};

export const requireTenant = (req, res, next) => {
  const restaurantId = req.auth?.restaurantId || req.user?.restaurantId;
  if (!restaurantId || !mongoose.Types.ObjectId.isValid(String(restaurantId))) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  req.tenant = { restaurantId: String(restaurantId) };
  next();
};

// The token only says who the employee is. Their position comes from the
// database, so a demoted or deleted account loses its access at once. Returns
// null when the account is gone; loads it once per request.
const currentPosition = async (req) => {
  if (!req.employee) {
    const { id, restaurantId } = req.user;
    if (!id || !restaurantId) return null;
    req.employee = await Employee.findOne({ _id: id, restaurantId }).select("position role").lean();
  }
  return req.employee && positionOf(req.employee);
};

// For employees, also sets req.user.position to the current position.
export const requireRole = (...allowed) => asyncRoute(async (req, res, next) => {
  if (!req.user) return res.status(401).json({ message: "Unauthorized" });
  const { role } = req.user;
  // What routes may ask for: the token's role, plus "admin" and "owner".
  const identities = new Set([role]);
  if (role === "employee") {
    const position = await currentPosition(req);
    if (!position) return res.status(401).json({ message: "Unauthorized" });
    req.user = { ...req.user, position };
    // Positions are free text: one named "guest" must not count as a guest.
    if (position === "owner") identities.add("owner").add("admin");
    if (position === "admin") identities.add("admin");
  }
  const hasAccess = allowed.some((entry) => identities.has(entry));
  if (!hasAccess) return res.status(403).json({ message: "Forbidden" });
  next();
});

// Customer accounts are global, not owned by a restaurant, so a restaurant
// admin has no authority over them. Anyone can register a restaurant.
export const requireSelf = (req, res, next) => {
  if (!req.user) return res.status(401).json({ message: "Unauthorized" });
  const isSelf = req.user.role === "user" && req.user.id === req.params.id;
  if (!isSelf) return res.status(403).json({ message: "Forbidden" });
  next();
};

export const checkId = (req, res, next) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(404).json({ message: "Not found" });
  }
  next();
};
