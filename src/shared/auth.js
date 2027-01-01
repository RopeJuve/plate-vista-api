import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";

export const hashPassword = async (password) => {
  const salt = await bcrypt.genSalt(10);
  return bcrypt.hash(password, salt);
};

export const comparePassword = async (password, hashedPassword) =>
  bcrypt.compare(password, hashedPassword);

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

// The position an employee's access token names.
export const positionOf = (employee) => employee.position || employee.role;

export const generateToken = (user) => {
  const isEmployee = Boolean(user.position) || user.role === "owner";
  const payload = isEmployee
    ? { typ: "access", id: user._id, role: "employee", position: positionOf(user) }
    : { typ: "access", id: user._id, role: "user" };
  if (user.restaurantId) {
    payload.restaurantId = String(user.restaurantId);
  }
  return jwt.sign(payload, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
  });
};

export const verifyToken = (token) =>
  jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });

// Each token carries its kind in `typ`. Tokens issued before `typ` existed
// are classified from their other claims (a realtime ticket always had
// purpose "ws"); they expire within hours, after which the fallback can go.
export const tokenType = (payload) => {
  if (payload?.purpose === "ws") return "ws";
  if (payload?.typ) return payload.typ;
  return payload?.role === "guest" ? "guest" : "access";
};

// The ticket itself only lives for the handshake; `sourceExp` is when the
// token it was made from expires, which ends the socket.
export const generateWsTicket = (claims) => {
  const { iat, exp, nbf, purpose, typ, ...rest } = claims || {};
  return jwt.sign({ ...rest, typ: "ws", purpose: "ws", sourceExp: exp }, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: 60,
  });
};

// When a socket opened with this ticket or token has to end, in ms. A ticket
// without `sourceExp` comes from a server still on the version before it.
export const socketExpiresAt = (payload) => {
  const exp = tokenType(payload) === "ws" ? payload.sourceExp : payload.exp;
  return (exp ?? payload.iat + ACCESS_TOKEN_TTL_SECONDS) * 1000;
};

// Guest tokens are bound to a table session. Closing that session makes
// the token unusable even if it has not expired yet.
export const generateTableToken = ({ restaurantId, tableId, sessionId, user }) => {
  const payload = {
    typ: "guest",
    role: "guest",
    restaurantId: String(restaurantId),
    tableId: String(tableId),
    sessionId: String(sessionId),
  };
  if (user?._id) payload.userId = String(user._id);
  return jwt.sign(payload, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: "4h",
  });
};

// The guest of an online Pickup has a role of its own: no HTTP route allows it
// (requireRole), and its socket only listens (realtime/handlers.js).
export const PICKUP_GUEST_ROLE = "pickup_guest";

export const generatePickupGuestToken = ({ restaurantId, sessionId }) =>
  jwt.sign(
    { typ: "guest", role: PICKUP_GUEST_ROLE, restaurantId: String(restaurantId), sessionId: String(sessionId) },
    process.env.JWT_SECRET,
    { algorithm: "HS256", expiresIn: "4h" }
  );

export const sanitizedUser = (user) => {
  const { password, __v, ...rest } = user._doc || user;
  return rest;
};

export const sanitizedUsers = (users) => users.map((user) => sanitizedUser(user));

export const parsePagination = (query = {}) => {
  query ??= {};
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
};
