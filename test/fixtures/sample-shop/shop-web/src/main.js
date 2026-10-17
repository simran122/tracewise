import { renderCartSummary } from "./cart/cart-summary.js";

const cart = {
  lines: [
    { sku: "TSHIRT-M", name: "T-shirt (M)", price: 499, count: 2 },
    { sku: "MUG-01", name: "Coffee mug", price: 249, count: 1 },
  ],
};

const list = document.querySelector("#cart-lines");
for (const line of cart.lines) {
  const item = document.createElement("li");
  item.textContent = `${line.name} × ${line.count} — ₹${line.price}`;
  list.append(item);
}

renderCartSummary(document.querySelector("#cart-summary"), cart);
