import { useEffect, useState } from "react";
import { fetchQuote } from "../api/quote.js";

export function CartSummary({ cart }) {
  const [quote, setQuote] = useState(null);

  useEffect(() => {
    fetchQuote(cart).then(setQuote);
  }, [cart]);

  if (!quote) return <p>Calculating…</p>;
  return <p className="cart-total">Total: ₹{quote.total.toFixed(2)}</p>;
}
