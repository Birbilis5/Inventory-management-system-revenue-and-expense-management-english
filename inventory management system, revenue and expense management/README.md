# Odoo → Google Sheets (candles)

A Google Apps Script that pulls the finished products, raw materials and recipes (BoM) from **Odoo** and writes them to a Google Sheet. The sheet calculates production cost, stock value and the monthly result (revenue, expenses, profit).

## What it does

- **Finished products**: name, production cost per piece (from the recipe or, if there is none, from the product cost), stock and code (Reference).
- **Raw materials**: name, unit, unit cost, stock.
- **Recipes**: pick a product from a drop-down and see the recipe material by material, the cost of each line, the total, how much of each material is missing for the quantity you want to make, and how many pieces you can make with the current stock.
- Converts units (e.g. kg ↔ g) the same way Odoo does.
- Works with different Odoo versions (`product_uom_id` or `uom_id`).
- An **Odoo (v4)** menu inside the sheet, with a manual update and an optional daily update at 06:00.

## Structure

```
.
├── src/
│   ├── Code.gs            # the code
│   └── appsscript.json    # Apps Script manifest
├── .clasp.json.example    # template for clasp
├── .gitignore
└── README.md
```

## What the sheet needs

The script writes to sheets that must already exist (names are compared ignoring accents, case and spaces). The sheet names are in Greek:

| Sheet | What the script writes |
|---|---|
| `Έτοιμα προϊόντα` (finished products) | From row 5: A Product, B Cost/piece, C Stock, E Code (D is a formula: stock value) |
| `Πρώτες ύλες` (raw materials) | From row 5: A Material, B Unit, C Unit cost, D Stock |
| `Ρυθμίσεις` (settings) | Cell B5: time of the last update |
| `Συνταγές`, `Συνταγές_δεδομένα` (recipes, recipe data) | Created automatically if they do not exist |

The other sheets (Summary, Sales, Other expenses, Instructions) hold formulas and data that you fill in yourself; the script does not touch them. Limit: 100 products and 100 materials.

## Installation

### A. From the browser (no tools)

1. Open the Google Sheet → **Extensions → Apps Script**.
2. Paste the contents of `src/Code.gs` into `Code.gs`.
3. **Project Settings → Script Properties**, add:

   | Property | Value |
   |---|---|
   | `ODOO_URL` | e.g. `https://mycompany.odoo.com` |
   | `ODOO_DB` | database name |
   | `ODOO_LOGIN` | user email |
   | `ODOO_KEY` | API key (Odoo → Preferences → Account Security → New API Key) |
   | `ODOO_FINISHED_CATEGORY` | *(optional)* category or tag of the finished products. Without it, the script takes products with a sales price > 0 |
   | `ODOO_RAW_FILTER` | *(optional)* name of a saved filter, category or tag for the raw materials. Default: `Πρώτες ύλες` |

4. Reload the sheet → menu **Odoo (v4) → Ενημέρωση δεδομένων** (Update data). The first time it will ask for permissions.

### B. With clasp (from VS Code)

```bash
npm install -g @google/clasp
clasp login
cp .clasp.json.example .clasp.json   # add the Script ID (Apps Script → Project Settings)
clasp push
```

The properties from step 3 are still added from the browser.

## Security

- The Odoo login details are **not** stored in the code; they live only in the sheet's Script Properties.
- `.gitignore` keeps `.clasp.json` and every `.xlsx`/`.csv` out of the repo, so costs, stock or sales are not uploaded by mistake.
- If an API key is ever uploaded by mistake, revoke it immediately in Odoo and create a new one.
