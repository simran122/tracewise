import { fetchQuote } from "../api/quote.js";

/** Shows the cart total from the quote API. */
export async function renderCartSummary(root, cart) {
  root.textContent = "Calculating…";
  const quote = await fetchQuote(cart);

  const total = document.createElement("p");
  total.className = "cart-total";
  total.textContent = `Total: ₹${quote.total.toFixed(2)}`;
  root.replaceChildren(total);
}
