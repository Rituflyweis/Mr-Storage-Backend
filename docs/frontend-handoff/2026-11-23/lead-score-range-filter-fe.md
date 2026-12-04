# Lead list — score range filter (Admin & Sales FE)

**Date:** 4 Dec 2026  
**Endpoints:** `GET /api/admin/leads`, `GET /api/sales/leads` (also `/by-score`, exports use same query params)

---

## Temperature alignment

Backend derives temperature from **score** (same as score bar / breakdown colors):

| Temperature | Score |
|-------------|-------|
| **cold** | 0–49 |
| **warm** | 50–79 |
| **hot** | **80–100** |

**Filter presets** (what the four pills send) are **inclusive** ranges from the id:

`0_30`, `30_50`, `50_80`, `80_100` → e.g. `scoreRange=50_80` ⇒ 50 ≤ score ≤ 80.

Boundary scores appear in two presets (30, 50, 80) — same as overlapping pill ranges in the UI.

**Temperature** is separate: use `temperature=hot|warm|cold` for color buckets. `scoreRange=50_80` is wider than warm-only (includes score 80 = hot).

Legacy query ids `50_70` and `70_100` map to `50_80` and `80_100`.

---

## Query parameters

| Param | Values | Description |
|-------|--------|-------------|
| `scoreRange` | `0_30` \| `30_50` \| `50_80` \| `80_100` \| `custom` | Fixed bucket or custom mode |
| `scoreMin` | `0`–`100` | Custom range lower bound (inclusive) |
| `scoreMax` | `0`–`100` | Custom range upper bound (inclusive) |

**Preset buckets (inclusive):**

| `scoreRange` | Label | Score |
|--------------|-------|-------|
| `0_30` | 0-30 | 0 ≤ score ≤ 30 |
| `30_50` | 30-50 | 30 ≤ score ≤ 50 |
| `50_80` | 50-80 | 50 ≤ score ≤ 80 |
| `80_100` | 80-100 | 80 ≤ score ≤ 100 |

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
GET /api/admin/leads?page=1&limit=10&scoreRange=0_30
GET /api/admin/leads?page=1&limit=10&scoreRange=30_50
GET /api/admin/leads?page=1&limit=10&scoreRange=50_80
GET /api/admin/leads?page=1&limit=10&scoreRange=80_100
GET /api/admin/leads?scoreRange=50_80&page=1&limit=20
GET /api/sales/leads?scoreRange=custom&scoreMin=40&scoreMax=65
GET /api/admin/leads/by-score?scoreRange=80_100&temperature=hot
```

**400** — invalid range or `scoreMin` > `scoreMax`.

---

## UI

- Four pills/chips bound to preset ids; “Custom” opens min/max inputs → `scoreRange=custom` + `scoreMin` / `scoreMax`.
- Filter applies on `leadScoring.score` from the API (same field shown in the score column).
- Label warm pill **50–80** and hot pill **80–100** to match the score breakdown colors.