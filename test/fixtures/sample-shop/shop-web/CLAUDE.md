# shop-web

Plain-JavaScript storefront, no build step: `index.html` loads `src/main.js`. API calls live in `src/api/quote.js`;
the cart total in `src/cart/cart-summary.js`. The backend contract is defined by the shop-api README.
Run locally with `npm run fixture:shop` from the Tracewise repo (web on http://localhost:5180, API on :3010).
