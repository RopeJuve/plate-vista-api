import { WebSocket } from "ws";

const rooms = new Map();

// A client that stops reading (backgrounded tab, stalled network) makes ws
// queue every event in memory. Past this many unsent bytes the socket is
// dropped so one slow client cannot grow the server's memory without bound.
export const MAX_BUFFERED_BYTES = 1024 * 1024;

export const staffRoom = (restaurantId) => `r:${restaurantId}:staff`;

export const sessionRoom = (restaurantId, sessionId) =>
  `r:${restaurantId}:session:${sessionId}`;

// Every socket of one employee, to close them together. Nothing is sent to it,
// so its name stays out of the `r:` prefix emitRestaurant sends to.
export const employeeRoom = (restaurantId, employeeId) => `employee:${restaurantId}:${employeeId}`;

export const join = (room, socket) => {
  let members = rooms.get(room);
  if (!members) {
    members = new Set();
    rooms.set(room, members);
  }
  if (!socket.rooms) socket.rooms = new Set();
  socket.rooms.add(room);
  members.add(socket);
};

export const leaveAll = (socket) => {
  for (const room of socket.rooms || []) {
    rooms.get(room)?.delete(socket);
    if (rooms.get(room)?.size === 0) rooms.delete(room);
  }
  socket.rooms = new Set();
};

const deliver = (socket, message) => {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    leaveAll(socket);
    socket.terminate();
    return;
  }
  socket.send(JSON.stringify(message));
};

export const emit = (room, message) => {
  for (const socket of rooms.get(room) || []) {
    deliver(socket, message);
  }
};

export const emitRestaurant = (restaurantId, message) => {
  const prefix = `r:${restaurantId}:`;
  for (const room of rooms.keys()) {
    if (room.startsWith(prefix)) emit(room, message);
  }
};

export const roomSize = (room) => rooms.get(room)?.size || 0;

export const closeRoom = (room, code, reason) => {
  const members = [...(rooms.get(room) || [])];
  for (const socket of members) {
    socket.close(code, reason);
  }
};

export const resetRooms = () => {
  rooms.clear();
};
