process.env.JWT_SECRET = "test-secret-current-account";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generateToken, hashPassword } from "../../src/shared/auth.js";
import { openOrJoinSessionSafe } from "../../src/modules/ordering/session.service.js";
import { createOrder } from "../../src/modules/ordering/order.service.js";
import Category from "../../src/modules/categories/category.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Table from "../../src/modules/tables/table.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import RefreshToken from "../../src/modules/staff/refreshToken.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import { startServer } from "../support/orderingServer.js";

// What an account may do follows the account and its restaurant as they are
// now, not as they were when its access token was issued.

const PASSWORD = "supersecret1";

let api;
let passwordHash;

test.before(async () => {
  passwordHash = await hashPassword(PASSWORD);
  api = await startServer([Table, Employee, Restaurant, Category, MenuItem, RefreshToken]);
}, { timeout: 180000 });

test.after(() => api?.stop());

const hire = (restaurant, position) => {
  const name = `${position}-${randomUUID().slice(0, 8)}`;
  return Employee.create({
    restaurantId: restaurant._id,
    employee: name,
    email: `${name}@example.com`,
    password: passwordHash,
    position,
    role: position,
  });
};

const fixture = async () => {
  const suffix = randomUUID().slice(0, 8);
  const restaurant = await Restaurant.create({ name: `R${suffix}`, slug: `r-${suffix}` });
  const owner = await hire(restaurant, "owner");
  const admin = await hire(restaurant, "admin");
  const waiter = await hire(restaurant, "waiter");
  return { restaurant, owner, admin, waiter };
};

const http = (token, method, path, body) =>
  api.request(api.app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body);

const post = (path, body) => api.request(api.app).post(`/api/v1/auth${path}`).send(body);

const moveTo = async (owner, employee, position) => {
  const res = await http(generateToken(owner), "put", `/employee/${employee._id}`, { position });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};

const remove = async (owner, employee) => {
  const res = await http(generateToken(owner), "delete", `/employee/${employee._id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
};

// An open table with something unpaid on its bill.
const unpaidTable = async (restaurant) => {
  const category = await Category.create({
    restaurantId: restaurant._id,
    name: "Food",
    station: "kitchen",
    position: 1,
  });
  const item = await MenuItem.create({
    restaurantId: restaurant._id,
    title: "Pizza",
    description: "desc",
    priceCents: 1000,
    categoryId: category._id,
    inStock: true,
  });
  const table = await Table.create({ restaurantId: restaurant._id, tableNumber: 1, capacity: 4 });
  const session = await openOrJoinSessionSafe(restaurant._id, table._id);
  await createOrder(
    {
      restaurantId: restaurant._id,
      requestId: randomUUID(),
      actor: { type: "guest", sessionId: session._id, tableId: table._id },
    },
    { clientOrderId: randomUUID(), items: [{ productId: String(item._id), quantity: 1 }] }
  );
  return String(session._id);
};

test("a demoted admin's token no longer opens admin routes, but still does staff work", async () => {
  const { owner, admin } = await fixture();
  const token = generateToken(admin);
  assert.equal((await http(token, "get", "/employee")).status, 200);

  await moveTo(owner, admin, "waiter");

  assert.equal((await http(token, "get", "/employee")).status, 403);
  assert.equal((await http(token, "post", "/table", { tableNumber: 9, capacity: 2 })).status, 403);
  assert.equal((await http(token, "get", "/staff/board")).status, 200);
});

test("a promoted waiter's token opens admin routes", async () => {
  const { owner, waiter } = await fixture();
  const token = generateToken(waiter);
  assert.equal((await http(token, "get", "/employee")).status, 403);

  await moveTo(owner, waiter, "admin");

  assert.equal((await http(token, "get", "/employee")).status, 200);
});

test("a position named like a guest opens no admin route", async () => {
  const { restaurant, owner, waiter } = await fixture();
  const sessionId = await unpaidTable(restaurant);
  await moveTo(owner, waiter, "guest");

  // Open to admins and to the session's guest.
  const res = await http(generateToken(waiter), "post", `/sessions/${sessionId}/online-payment/cancel`);
  assert.equal(res.status, 403, JSON.stringify(res.body));
});

test("a demoted admin's token cannot close a bill unpaid", async () => {
  const { restaurant, owner, admin } = await fixture();
  const sessionId = await unpaidTable(restaurant);
  const token = generateToken(admin);
  await moveTo(owner, admin, "waiter");

  const refused = await http(token, "post", `/sessions/${sessionId}/close`, { unpaidReason: "left" });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "FORBIDDEN");

  const closed = await http(generateToken(owner), "post", `/sessions/${sessionId}/close`, { unpaidReason: "left" });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
});

test("a promoted waiter's token closes a bill unpaid", async () => {
  const { restaurant, owner, waiter } = await fixture();
  const sessionId = await unpaidTable(restaurant);
  const token = generateToken(waiter);
  await moveTo(owner, waiter, "admin");

  const closed = await http(token, "post", `/sessions/${sessionId}/close`, { unpaidReason: "left" });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
});

test("a removed account's token is unauthorized on staff and admin routes", async () => {
  const { restaurant, owner, admin } = await fixture();
  const sessionId = await unpaidTable(restaurant);
  const token = generateToken(admin);
  await remove(owner, admin);

  for (const [method, path, body] of [
    ["get", "/staff/board"],
    ["get", "/employee"],
    ["get", "/menu-items"],
    ["get", `/sessions/${sessionId}/bill`],
    ["post", `/sessions/${sessionId}/close`, { unpaidReason: "left" }],
  ]) {
    assert.equal((await http(token, method, path, body)).status, 401, `${method} ${path}`);
  }
});

const deactivate = (restaurant) =>
  Restaurant.updateOne({ _id: restaurant._id }, { $set: { status: "inactive" } });

test("an owner cannot log in while their restaurant is inactive, and the answer does not say why", async () => {
  const { restaurant, owner } = await fixture();
  const login = (password = PASSWORD) => post("/owner/login", { email: owner.email, password });
  assert.equal((await login()).status, 200);

  await deactivate(restaurant);

  const refused = await login();
  assert.equal(refused.status, 401);
  assert.deepEqual(refused.body, (await login("wrong-password")).body);

  await Restaurant.updateOne({ _id: restaurant._id }, { $set: { status: "active" } });
  assert.equal((await login()).status, 200);
});

test("owner and staff logins cannot be refreshed once their restaurant is inactive", async () => {
  const { restaurant, owner, waiter } = await fixture();
  const ownerLogin = await post("/owner/login", { email: owner.email, password: PASSWORD });
  const staffLogin = await post("/employee/login", {
    restaurant: restaurant.slug,
    employee: waiter.employee,
    password: PASSWORD,
  });
  const refresh = ({ body }) => post("/refresh", { refreshToken: body.refreshToken });
  const renewed = [await refresh(ownerLogin), await refresh(staffLogin)];
  assert.deepEqual(renewed.map((res) => res.status), [200, 200]);

  await deactivate(restaurant);

  for (const login of renewed) {
    const refused = await refresh(login);
    assert.equal(refused.status, 401);
    assert.equal(refused.body.code, "UNAUTHORIZED");
  }
});
