# Meta Lead Ads (instant form) — Admin & Sales FE handoff

**Date:** 26 Nov 2026  
**Panels:** Admin, Sales  
**Backend:** `Mr-Storage-Backend` (`shubham-changes-13-aug` / `production-nov`, prod `https://prod.flyweistechnology.com`)  
**Related:** `docs/frontend-handoff/facebook-messenger-admin-chat-fe.md`, `docs/client-meta-lead-ads-setup.md`, `docs/frontend-handoff/optional-email-phone-admin-sales.md`

---

## Plan (storage vs display)

| Layer | What happens today | Frontend job |
|--------|---------------------|--------------|
| **Ingest** | Meta `leadgen` webhook → fetch `field_data` from Graph API | — |
| **Structured store** | `MetaLeadAdSubmission` — full form: `fieldData[]` `{ name, values[] }` | Render **`metaLeadAd`** on lead detail |
| **Lead / customer** | `lead.source = "meta_lead_ads"`; contact + address mapped when Meta sends standard keys | Show badge; pre-fill lead/contact cards |
| **Chat timeline** | First `Message` with `origin: "meta_lead"` (human-readable summary) | Bubble with label **Meta lead ad** |
| **Sockets** | `lead_list_created`, `new_customer_message` like other inbound leads | Refresh list / open chat |

**Do not** duplicate form fields only in local state — always use **`metaLeadAd.fieldData`** as source of truth for custom questions. Use **`lead` / `customer`** for mapped CRM columns.

**Not the same as Messenger:** Leads tagged `messenger_ads` in Meta Leads Centre are **Message ads** → `source: "messenger"`, no `metaLeadAd`. This doc is **instant form** leads only.

---

## What to build

1. **Lead list** — badge **Meta lead ad** when `lead.source === "meta_lead_ads"`.
2. **Lead detail** — section **Meta lead form** from `data.metaLeadAd` (table of all answers).
3. **Open Chat** — show first message + `sourceLabel: "Meta lead ad"`; full history via transcripts API.
4. **Contact block** — show `customer.email` / `customer.phone` when present; empty is OK (see optional contact doc).
5. **Optional** — link `metaLeadAd.adId` / `formId` for ops (copy only; no Meta UI embed required).

---

## Lead source

| `lead.source` | Meaning | `metaLeadAd` on detail |
|---------------|---------|-------------------------|
| `"meta_lead_ads"` | Facebook/Instagram **instant form** | **Present** (object or null if legacy) |
| `"messenger"` | Page Messenger thread | **null** |
| `"chat"` | Website form / chat | **null** |

---

## REST — lead detail

```http
GET /api/admin/leads/:leadId/detail
GET /api/sales/leads/:leadId/detail   # assigned only
Authorization: Bearer <token>
```

When `lead.source === "meta_lead_ads"`, response includes **`metaLeadAd`**. Otherwise **`metaLeadAd` is `null`** (omit section).

### `metaLeadAd` shape

```json
{
  "leadgenId": "238472384723",
  "formId": "123456789",
  "adId": "52569378110779",
  "adgroupId": "987654",
  "pageId": "894052360447700",
  "submittedAt": "2026-11-26T10:30:00.000Z",
  "fieldData": [
    { "name": "full_name", "values": ["Jane Smith"] },
    { "name": "email", "values": ["jane@example.com"] },
    { "name": "phone_number", "values": ["+13125551234"] },
    { "name": "city", "values": ["Omaha"] },
    { "name": "what_size_building_do_you_need", "values": ["40x60"] }
  ]
}
```

- **`name`** — Meta field key (often snake_case; custom questions vary per form).
- **`values`** — string array (usually one element).
- **`submittedAt`** — when Meta recorded the lead.

### UI — Meta lead form section

Recommended layout:

```
┌ Meta lead form ─────────────────────────────┐
│ Submitted    Nov 26, 2026 4:00 PM            │
│ Form ID      123456789   (copy)              │
│ Ad ID        525693…     (copy)              │
├──────────────────────────────────────────────┤
│ Full name        Jane Smith                  │
│ Email            jane@example.com            │
│ Phone number     +1 312-555-1234             │
│ City             Omaha                       │
│ What size…       40x60                       │
└──────────────────────────────────────────────┘
```

- Render **every** `fieldData` row (dynamic — new forms need no FE deploy).
- **Label:** `name` → title case, replace `_` with space (same as backend chat summary).
- **Value:** `values.join(', ')`.

Hide the whole section when `metaLeadAd === null`.

---

## Fields mapped on lead / customer (for existing cards)

Backend maps **common** Meta keys onto CRM records. Show these in your normal lead/customer UI when present:

| Meta `fieldData.name` (examples) | CRM location |
|----------------------------------|--------------|
| `full_name`, `name`, `first_name` | `customer.firstName` / `lastName` |
| `email` | `customer.email` |
| `phone_number`, `phone` | `customer.phone` |
| `city` | `lead.city` |
| `state`, `province` | `lead.state` |
| `zip_code`, `zip`, `post_code` | `lead.pincode` |
| `street_address`, `address` + city/state/zip | `lead.location` |
| `building_type`, `project_type`, custom type Q | `lead.projectName` (truncated) |
| `comments`, `message`, `notes`, `details` | `lead.notes` |

**Custom questions** not in this table still appear in **`metaLeadAd.fieldData`** only until backend adds mappings.

---

## Chat timeline

### First message (auto-created on ingest)

```json
{
  "senderType": "customer",
  "senderName": "Jane Smith",
  "content": "Submitted a Meta (Facebook / Instagram) lead ad form:\n\nfull name: Jane Smith\n...",
  "origin": "meta_lead",
  "source": "facebook_lead_ad",
  "sourceLabel": "Meta lead ad"
}
```

- Bubble: **`sourceLabel`** chip **Meta lead ad** (distinct from **Facebook** Messenger).
- `recentMessages` on detail includes this row (last 20). For long forms use transcripts.

### Full history

```http
GET /api/admin/leads/:leadId/transcripts?channel=all
```

`chat.messages` includes `origin: "meta_lead"` with same `source` / `sourceLabel` as detail messages.

---

## Sockets (unchanged patterns)

| Event | When |
|-------|------|
| `lead_list_created` | New `meta_lead_ads` lead |
| `new_customer_message` | First form summary message on `admin_room` / `lead:{id}` |

Refresh lead list and detail like other inbound leads (`trigger` from list socket may include new lead).

---

## Lead list badge

| Condition | Badge text |
|-----------|------------|
| `lead.source === "meta_lead_ads"` | **Meta lead ad** |

Optional filter: `source=meta_lead_ads` if list API supports source filter (same as other sources).

---

## Combined lead (Messenger + form later)

One customer may have **separate leads**:

- `meta_lead_ads` — form submission
- `messenger` — chat thread

**v1:** One lead per inbound channel (no merge). Open Chat is per `leadId`; labels distinguish **`Meta lead ad`** vs **Facebook** messages.

---

## QA checklist

1. Submit **instant form** test lead (not Meta webhook **Test** with `444…` ids).
2. Admin list shows new row, badge **Meta lead ad**.
3. Detail → **`metaLeadAd.fieldData`** matches Meta Leads Centre.
4. Open Chat → first bubble **Meta lead ad**; transcript `channel=all` includes row.
5. `customer.email` / phone visible on detail when form collected them.
6. Messenger-only lead (`messenger`) → no `metaLeadAd` section.

---

## Deploy note

Requires backend ≥ commit with `MetaLeadAdSubmission`, `leadAds.service`, `metaLeadAd` on detail, `origin: "meta_lead"`, and `leadgen` webhook subscribed.

If `metaLeadAd` is missing on a `meta_lead_ads` lead, backend is behind or ingest failed (check `leads_retrieval` on Page token).