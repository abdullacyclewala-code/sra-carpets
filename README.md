# SRA Carpets — Business Management System

Offline-first billing, inventory, purchasing and double-entry accounting for a carpet & doormat
retail + wholesale business with a main shop and external counters.

Built to the `SRA_Carpets_System_Design_v2.3` specification.

---

## What it does

**Selling**
- 6-step counter sale: customer → products → quantity/unit → price → payment → confirm
- Retail (suggested price, editable) and wholesale (dated price history) price books
- Automatic permanent SKUs (`SRA-DM-100001`, `SRA-RN-100002`, …) and size maths
  (`4*6`, `4x6`, `4 × 6` → `4 × 6 ft`, 24 sq ft)
- Piece, sq-ft and metre sales; roll cutting with width and remaining length
- Split cash / UPI / bank payments on one bill
- Credit rules: a part-paid bill needs a named customer with a phone
- Cash memo or detailed invoice; PDF download and print
- Returns with sellable/damaged inspection, refund or store credit, full cancellation

**Buying**
- Purchases with ordered vs received quantities (partial receipts)
- Freight and attributable charges allocated into landed cost (by value or quantity)
- **Provisional costs** when the supplier has not confirmed a rate — flagged, never treated as zero
- Verify the real cost later: COGS and profit are recalculated on every affected bill with an audit entry
- Supplier dues and payments

**Stock**
- FIFO cost lots per location; stock balances split sellable / damaged / in transit
- Locations (independent) or **shared pools** — stock counted once, sale still attributed to the counter
- Transfers with dispatch → in transit → receive, shortfalls flagged
- Physical rolls with cut audit, opening stock, stock counts and damage adjustments

**Money**
- Double-entry journals on every transaction; trial balance balances to the paisa
- Cash sessions with counted vs expected cash and the exact difference
- Cash handovers to the owner
- Expenses with categories
- Reports: sales & profit, product performance, stock ageing, customers, suppliers, locations, cash flow

**People & control**
- Owner account (full access) and counter employees (limited)
- Employee price floors and discount ceilings — anything outside is **held for owner approval** and posts nothing until approved
- Employees cannot see purchase cost, margin, profit or settings
- PIN quick-switch on a shared counter device; unique PINs enforced

**Offline & data**
- Every record posts locally first (IndexedDB via Dexie), then queues for sync
- Works with the network completely cut — the app boots from the service worker and keeps billing
- Offline bills get a local reference (`DEV-XXXX-R0001`); the permanent number (`SRA/2026-27/0001`) is assigned on sync and both are kept
- One JSON backup with record count + checksum; restore verifies the checksum and reconciles journals
  (a corrupted or tampered file is rejected and your data is untouched)
- `window.__sraDb` is exposed for on-device diagnostics — it lets support inspect any table from the
  browser console without a debug build

---

## Running it

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # 39 acceptance + supporting tests
npm run lint       # oxlint (0 errors)
npm run build      # production build (PWA)
npm run preview    # serve the production build
```

First run creates a clean slate — no demo transactions:

| | |
|---|---|
| Owner PIN | **0000** (change it in Settings → Owner PIN) |
| Main shop | `MAIN` — Main Shop |
| Customers | Walk-in Customer |
| Categories | CAR, DM, RN |

> Change the owner PIN before using this on a shop device.

## Verified flows

Each of these was exercised end-to-end against the production build in a real browser, with zero
console errors:

| Flow | Result |
|---|---|
| Walk-in sale, full cash | `SRA/2026-27/0001` posted, ledger balanced |
| **Stock transfer** | Main Shop 6 → dispatch 2 → receive at Bandra → Main 4 / Bandra 2, transit 0 |
| **Shared pool** | Pool of 10 → sell 3 at Dadar (7) → sell 2 at Andheri (5); each bill keeps its counter |
| **Damaged return** | 2 of 4 returned → `RET-SRA-0001`, ₹200 refunded, stock 6 sellable / 2 damaged |
| **Cash handover** | ₹1,500 handed to owner, drawer debited, journal posted |
| **Expense** | ₹350 transport → Dr Operating Expenses / Cr Cash Drawer |
| **Profit recalculation** | Provisional cost verified later → COGS and margin recalculated on affected bills |
| **Offline billing** | Network cut → app boots from cache, bill `DEV-YXXE-R0001` queued, numbers assigned on sync |
| **Backup / restore** | 125 records across 48 tables; corrupt file rejected; valid restore verifies journals |
| **Ledger integrity** | Debit = credit to the paisa, 0 unbalanced entries, trial balance "Balanced to the paisa" |

## Cloud sync (optional)

The app is fully usable with no backend. To enable multi-device sync:

1. Create a Supabase project and run `supabase/migrations/001_initial_schema.sql`, then `002_rpc_and_rls.sql`.
2. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (see `.env.example`).
3. Redeploy. Sync pushes queued records in dependency order (master → purchases/transfers → sales/payments → summaries) with idempotency keys, so a retry can never duplicate a bill.

Deploy to Vercel: the SPA rewrite is already in `vercel.json`.

---

## Layout

```
src/
  types/domain.ts        all domain types
  lib/                   size & unit maths, pricing rules, validators, network state, session
  db/dexie.ts            49-table local database, bootstrap, settings
  services/              sequences, inventory, journal, catalog, sales, purchases,
                         stockOps, cash, expenses, reports, syncEngine, backup, invoicePdf
  pages/                 Dashboard, Sales, Inventory, Customers, Purchases, Money,
                         Locations, Reports, Staff, Sync, Settings, Login
  components/            shared UI, layout, PIN switch
  __tests__/             39 tests (28 Section 15 acceptance tests + supporting rules)
supabase/migrations/     62-table schema, RPCs and RLS policies
```

## Notes on the money

- **FIFO is the only costing method.** Net rate is a reference figure.
- **Rounding** is to the paisa; totals are computed from rounded line amounts.
- **Numbers are never reused or silently skipped.** Offline bills keep a local reference until the permanent number is assigned.
- **Deleting is not the model.** Corrections happen through linked returns, cancellations and audited adjustments so history stays intact.
