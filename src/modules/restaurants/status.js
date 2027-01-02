import Restaurant from "./restaurant.model.js";

// Nobody logs in to an inactive restaurant, or stays logged in by refreshing.
export const isRestaurantActive = async (restaurantId) =>
  Boolean(await Restaurant.exists({ _id: restaurantId, status: "active" }));
