# Construction panel — which API for delivery list & edit?

**Date:** 2026-12-15  
**Audience:** Frontend — Construction panel (Projects & Calendar, project detail)  
**Context:** PM / installer / `staffReminder` on calendar deliveries (backend `07c616f+`)

**Related:** [Construction Add/Edit with PM & reminders](../2026-11-23/construction-delivery-staff-reminders-fe.md) · [Plant / Admin Plant freight flow](../delivery-staff-reminders-plant-admin-fe.md)

**Base URL:** `https://mr-storage-backend-025k.onrender.com`  
**Auth:** `Authorization: Bearer <token>`  
**Roles:** `construction` | `admin`

---

## Short answer

`GET /api/construction/projects/:leadId/material-deliveries` is the **plant freight list** for that project (carrier, locations, status). It does **not** include `projectManager`, `installer`, or `staffReminder` on each row.

For **Construction Add/Edit** (calendar modal), use the **construction deliveries** APIs below—not `material-deliveries` for save/load of PM fields.

---

## Construction calendar — recommended APIs

| Need | Method & path | Notes |
|------|----------------|-------|
| **List** deliveries for a project | `GET /api/construction/deliveries?leadId=:leadId` | `data.deliveries[]` — each card includes `projectManager`, `installer`, `staffReminder` (after `07c616f`) |
| **Edit form** (one delivery) | `GET /api/construction/deliveries/:deliveryId` | Bind **`data.card`** (title, attachments, PM, installer, reminders) |
| **Create** | `POST /api/construction/deliveries` | Same body as edit: dates, location, notes, `projectManager`, `installer`, `staffReminder` |
| **Update** | `PATCH /api/construction/deliveries/:deliveryId` | Same fields as create |
| **Calendar month view** | `GET /api/construction/projects/calendar?month=&year=` | Month grid; not a substitute for per-delivery PM fields |

There is **no single list endpoint** that returns every field for every delivery type on the project beyond **`GET /api/construction/deliveries?leadId=`** plus **`GET /api/construction/deliveries/:deliveryId`** per row when opening edit.

### Typical UI flow

```text
Project / calendar
  → GET /api/construction/deliveries?leadId=...
  → User opens a row
  → GET /api/construction/deliveries/:deliveryId  (data.card)
  → User saves
  → PATCH /api/construction/deliveries/:deliveryId  (or POST on create)
```

---

## Plant freight on project (read-only for construction)

| Need | Method & path | Notes |
|------|----------------|-------|
| **Freight list** on project | `GET /api/construction/projects/:leadId/material-deliveries` | Freight-oriented rows; **no** PM/installer/reminder on list |
| **Freight detail** (read-only) | `GET /api/construction/projects/:leadId/material-deliveries/:deliveryId/detail` | Full plant-shaped detail, including `projectManager`, `installer`, `staffReminder` — **GET only**; construction role does not edit via this path |

Calendar-created deliveries should be **edited** via `/api/construction/deliveries/:deliveryId`, not via `material-deliveries`.

---

## What construction does **not** use

| Endpoint | Why |
|----------|-----|
| `GET /api/plant/delivery-staff-contacts` | Plant / admin plant picker (construction uses its own prefix below). |
| `GET /api/construction/delivery-staff-contacts` | **Construction / admin** — same shared directory & shapes as Plant (`?role=project_manager\|installer&search=`). |
| `POST …/send-reminder` (plant) | **Not** exposed on construction routes today. Automated reminders run on cron after save; optional manual send is plant/admin plant (same `deliveryId` if needed). |

---

## Quick comparison

| API family | Use on construction UI | PM / installer / reminders on list? |
|------------|--------------------------|--------------------------------------|
| `/api/construction/deliveries` | Calendar Add/Edit, list by `leadId` | **Yes** on list cards + full `data.card` on GET by id |
| `/api/construction/projects/:leadId/material-deliveries` | Project freight table (read-focused) | **No** on list; **yes** on `…/:deliveryId/detail` only |