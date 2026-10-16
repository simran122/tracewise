export function toQuoteRequest(cart) {
  return {
    items: cart.lines.map((line) => ({
      sku: line.sku,
      unitPrice: line.price,
      quantity: line.count,
    })),
  };
}

export async function fetchQuote(cart) {
  const response = await fetch("/api/orders/quote", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(toQuoteRequest(cart)),
  });
  return response.json();
}
