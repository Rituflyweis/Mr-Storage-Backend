# Lead list — score range filter (Admin & Sales FE)

**Date:** 4 Dec 2026  
**Endpoints:** `GET /api/admin/leads`, `GET /api/sales/leads` (also `/by-score`, exports use same query params)

---

## Query parameters

| Param | Values | Description |
|-------|--------|-------------|
| `scoreRange` | `0_30` \| `30_50` \| `50_70` \| `70_100` \| `custom` | Fixed bucket or custom mode |
| `scoreMin` | `0`–`100` | Custom range lower bound (inclusive) |
| `scoreMax` | `0`–`100` | Custom range upper bound (inclusive) |

**Preset buckets (inclusive):**

| `scoreRange` | Label | Score |
|--------------|-------|-------|
| `0_30` | 0-30 | 0 ≤ score ≤ 30 |
| `30_50` | 30-50 | 30 ≤ score ≤ 50 |
| `50_70` | 50-70 | 50 ≤ score ≤ 70 |
| `70_100` | 70-100 | 70 ≤ score ≤ 100 |

**Custom:**

- `scoreRange=custom&scoreMin=25&scoreMax=55`
- Or omit `scoreRange` and send only `scoreMin` / `scoreMax`.

Combine with existing filters (`search`, `period`, `lifecycleStatus`, `businessUnit`, etc.).

---

## Response meta

`data.listFilters` (admin + sales main list):

```json
{
  "scoreRangePresets": [
    { "id": "0_30", "label": "0-30", "min": 0, "max": 30 }
  ],
  "scoreRangeApplied": {
    "mode": "preset",
    "scoreRange": "30_50",
    "label": "30-50",
    "scoreMin": 30,
    "scoreMax": 50
  }
}
```

`scoreRangeApplied` is `null` when no score filter is active.

---

## Examples

```http
GET /api/admin/leads?scoreRange=50_70&page=1&limit=20
GET /api/sales/leads?scoreRange=custom&scoreMin=40&scoreMax=65
GET /api/admin/leads/by-score?scoreRange=70_100&temperature=hot
```

**400** — invalid range or `scoreMin` > `scoreMax`.

---

## UI

- Four pills/chips bound to preset ids; “Custom” opens min/max inputs → `scoreRange=custom` + `scoreMin` / `scoreMax`.
- Filter applies on `leadScoring.score` from the API (same field shown in the score column).