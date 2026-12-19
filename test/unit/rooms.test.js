import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import {
  emitRestaurant,
  join,
  MAX_BUFFERED_BYTES,
  roomSize,
  resetRooms,
  sessionRoom,
  staffRoom,
} from "../../src/realtime/rooms.js";

const fakeSocket = () => ({
  readyState: WebSocket.OPEN,
  sent: [],
  send(data) {
    this.sent.push(JSON.parse(data));
  },
});

test("an event in restaurant A never reaches a socket of restaurant B", () => {
  resetRooms();
  const guestA = fakeSocket();
  const staffA = fakeSocket();
  const guestB = fakeSocket();
  const staffB = fakeSocket();
  join(sessionRoom("a", "s1"), guestA);
  join(staffRoom("a"), staffA);
  join(sessionRoom("b", "s1"), guestB);
  join(staffRoom("b"), staffB);

  emitRestaurant("a", { type: "event", event: "order.created", data: { orderId: "1" } });

  assert.equal(guestA.sent.length, 1);
  assert.equal(staffA.sent.length, 1);
  assert.equal(guestB.sent.length, 0);
  assert.equal(staffB.sent.length, 0);
  resetRooms();
});

test("a socket that is not reading its events is dropped instead of buffering more", () => {
  resetRooms();
  const slow = { ...fakeSocket(), bufferedAmount: MAX_BUFFERED_BYTES + 1, terminated: false };
  slow.terminate = function () {
    this.terminated = true;
  };
  const healthy = fakeSocket();
  join(staffRoom("a"), slow);
  join(staffRoom("a"), healthy);

  emitRestaurant("a", { type: "event", event: "order.created", data: { orderId: "1" } });

  assert.equal(slow.terminated, true);
  assert.equal(slow.sent.length, 0);
  assert.equal(healthy.sent.length, 1);
  assert.equal(roomSize(staffRoom("a")), 1);
  resetRooms();
});

test("a socket under the buffer limit keeps receiving events", () => {
  resetRooms();
  const busy = { ...fakeSocket(), bufferedAmount: MAX_BUFFERED_BYTES, terminate() {} };
  join(staffRoom("a"), busy);

  emitRestaurant("a", { type: "event", event: "order.created", data: { orderId: "1" } });

  assert.equal(busy.sent.length, 1);
  resetRooms();
});
