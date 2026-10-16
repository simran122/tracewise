# Shop API

## `POST /api/orders/quote`

Returns the total for a cart.

Request:

```json
{ "items": [{ "sku": "TSHIRT-M", "unitPrice": 499.0, "qty": 2 }] }
```

Each item **must** include `sku` (string), `unitPrice` (number, INR) and `qty` (positive integer).

Response:

```json
{ "total": 998.0, "currency": "INR" }
```
