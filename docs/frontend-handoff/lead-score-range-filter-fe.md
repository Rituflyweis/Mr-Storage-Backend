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

`scoringRules` — full model for a global “How scoring works” panel:

```json
{
  "source": "ai_chat_rescore",
  "scoreField": "leadScoring.score",
  "unscoredDefault": 0,
  "dimensions": [
    {
      "key": "projectSize",
      "label": "Project size",
      "maxPoints": 25,
      "tiers": [{ "points": "25", "meaning": "Large commercial / industrial" }]
    }
  ],
  "temperatureBands": [
    { "id": "cold", "label": "Cold", "min": 0, "max": 49, "colorHint": "blue" }
  ]
}
```

Each `scoreRangePresets[]` item includes hover fields:

| Field | Use on pill hover |
|-------|-------------------|
| `hoverTitle` | Tooltip heading (e.g. “Score 30–50”) |
| `hoverSummary` | One-line description |
| `hoverSignals` | Bullet list (`string[]`) |
| `hoverTemperatureNote` | Tie-in to cold/warm/hot colors |

---

## Scoring rules (copy for hover)

Overall **`leadScoring.score`** is **0–100**, set by **Sam** when the chat is re-scored (sum of five dimensions, max 100). **Unscored leads stay at 0** (show in **0–30** filter).

### Filter pill tooltips

| Pill | Title | Summary |
|------|-------|---------|
| **0–30** | Score 0–30 | Low intent or not scored yet (default 0). |
| **30–50** | Score 30–50 | Early interest; partial requirements. Still **cold**. |
| **50–80** | Score 50–80 | Solid opportunity; **warm** band (50–79). Score 80 is **hot** but included in this pill. |
| **80–100** | Score 80–100 | Highest priority; **hot**. |

### How the score is built (five dimensions)

| Dimension | Max pts | Top tier |
|-----------|---------|----------|
| Project size | 25 | Large commercial / industrial |
| Budget signals | 25 | Budget approved |
| Timeline | 20 | Within 1 month |
| Decision maker | 15 | Confirmed |
| Project clarity | 15 | All 10 required fields in chat |

**Project clarity — 10 required fields:** building type, size/sqft, location, roof, walls, insulation, doors/windows, timeline, budget, decision-maker (or explicit “no special requirements”).

### Temperature (score bar color)

| Color | Score |
|-------|-------|
| Cold | 0–49 |
| Warm | 50–79 |
| Hot | 80–100 |

Manual override: `PUT /api/admin/leads/:leadId/temperature` sets `temperatureManual` until the next AI re-score.

---

## Detailed range rubric (what each band means)

Filter pills bucket **`leadScoring.score`** (Sam’s 0–100 integer). Sam also returns **`scoreBreakdown`** per dimension (points + `reason`). The bands below describe **typical** mixes — the model may round the total; use `hoverDetail` from the API for tooltips.

### 10 required fields (project clarity)

Counted only when the **customer** stated them in chat (not only asked by Sam):

1. Building type · 2. Size/sqft · 3. Location · 4. Roof type · 5. Wall type · 6. Insulation · 7. Doors/windows · 8. Timeline · 9. Budget · 10. Decision maker (or explicit “no special requirements”).

`requirementsComplete` in the score JSON is **true** only when all 10 are explicit.

### 0–30 (`0_30`)

| Aspect | Typical detail |
|--------|----------------|
| **Temperature** | Cold (0–49) |
| **Dimension points** | Size 0–8 · Budget 0–8 (often 3 shopping) · Timeline 3 · DM 3 · Clarity 0–5 |
| **Fields in chat** | 0–3 of 10; `requirementsComplete` false |
| **Customer said** | First touch, price question, maybe one of type/size/city |
| **Not said** | Approved budget, firm start, full specs, decision authority |
| **Examples** | Score **0** = never rescored; **8+3+3+3+0 ≈ 17** = early shopping |
| **Sales** | Nurture; collect the 10 fields before heavy quoting |

### 30–50 (`30_50`)

| Aspect | Typical detail |
|--------|----------------|
| **Temperature** | Cold (30–49) |
| **Dimension points** | Size 8–15 · Budget 3–15 · Timeline 3–10 · DM 3–8 · Clarity 5–10 |
| **Fields in chat** | 4–6 of 10; `requirementsComplete` false |
| **Customer said** | Type + size, location, quote request, loose timing |
| **Not said** | Approved budget, 1–3 mo start, final DM, full envelope |
| **Examples** | **8+8+10+3+5 = 34** · **15+3+10+8+10 = 46** |
| **Sales** | Qualify budget, timeline, decision maker |

### 50–80 (`50_80`)

| Aspect | Typical detail |
|--------|----------------|
| **Temperature** | Warm (50–79); score **80** is hot but in this pill |
| **Dimension points** | Size 15–25 · Budget 8–25 · Timeline 10–20 · DM 8–15 · Clarity 10–15 |
| **Fields in chat** | 7–9 of 10; may near `requirementsComplete` |
| **Customer said** | Solid scope, location, budget range or path, target month, many specs, DM/influencer |
| **Examples** | **15+15+15+8+10 = 63** · **25+8+20+15+10 = 78** |
| **Sales** | Priority follow-up and quote; close remaining gaps |

### 80–100 (`80_100`)

| Aspect | Typical detail |
|--------|----------------|
| **Temperature** | Hot (80–100) |
| **Dimension points** | Size 15–25 · Budget 15–25 · Timeline 15–20 · DM 15 · Clarity 10–15 |
| **Fields in chat** | 9–10 of 10; `requirementsComplete` often true |
| **Customer said** | Approved/range budget, near-term start, confirmed DM, concrete full specs |
| **Examples** | **25+25+20+15+15 = 100** · **15+25+15+15+12 ≈ 82** |
| **Sales** | Immediate proposal / call / close |

API: `data.listFilters.scoringRules.scoreRangeDetails['30_50']` and each preset’s `hoverDetail`.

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