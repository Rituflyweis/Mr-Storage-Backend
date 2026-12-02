# Project ID format (`20261202001`) — FE handoff

> Related: Customers list hides bulk-import stubs — see `docs/frontend-account-customers-api.md` (same rules now on Admin/Sales Customers).


## Requirement

Project IDs use the **project create date** in US Eastern (`PROJECT_ID_TIMEZONE`): **`YYYYMMDD` + daily sequence** (e.g. `20261202001` for the first lead on 2 Dec 2026). Show as **`YYYY/MM/DD`** + sequence in the UI if helpful (`2026/12/02-001`).

Legacy rows may still show old **`YYYY` + yearly sequence** (`20261165`) — those digits after the year are **not** a month; they are an old counter (which is why November appeared in December).

Do not use `PRO-075` or local `UNIQ-…` temp IDs.

## Backend behaviour (fixed)

| Case | Behaviour |
|------|-----------|
| New lead/project | Assigns `YYYYMMDD###` (e.g. `20261202001`) |
| Create body sends `jobId: "PRO-…"` / `UNIQ-…` | **Ignored** — year ID still assigned |
| Patch `jobId` to non-year | **Rejected** |
| Existing `PRO-*` in DB | Still old until migration is run (see below) |

API fields (display, **no FE formatter required**):

- `jobId` / `projectId` — formatted for UI (e.g. `2026/12/02-001`); legacy ids unchanged (`20261165`)
- `jobIdCanonical` — compact DB value (e.g. `20261202001`) when present; optional for integrations

Optional after migration: `previousJobId` (old `PRO-075` etc.).

## FE checklist

- [ ] Lead list **LEAD INFO** continues to bind **`jobId` / `projectId`** from the API (already slash-formatted for new ids).
- [ ] Do **not** keep showing optimistic IDs like `UNIQ-1793…` after create — replace with response `jobId`.
- [ ] Search/filter by project id uses `jobId` / `projectId`.
- [ ] Do not assume `PRO-###` only.

## Migrate existing PRO / empty IDs (ops)

```bash
# Preview
node scripts/migrate-jobids-to-year-format.js

# Apply
node scripts/migrate-jobids-to-year-format.js --apply
```

After migrate, refresh lead list — every row should show `2026…` (or current year) IDs.
