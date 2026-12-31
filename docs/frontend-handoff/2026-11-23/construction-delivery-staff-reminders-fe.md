# Construction panel — Add / Edit delivery with PM, installer & reminders

**Date:** 2026-12-14  
**Audience:** Frontend — Construction panel **Projects & Calendar** → **Add Delivery** modal and **Edit delivery**  
**Base URL:** `https://mr-storage-backend-025k.onrender.com`  
**Auth:** `Authorization: Bearer <token>`  
**Roles:** `construction` | `admin`

**Plant / Admin Plant (freight flow):** [`delivery-staff-reminders-plant-admin-fe.md`](./delivery-staff-reminders-plant-admin-fe.md)

---

## 1. How this differs from Plant

| | Construction panel | Plant / Admin Plant |
|--|-------------------|---------------------|
| **Purpose** | Lightweight **site calendar** delivery (material shipment) | **Freight** delivery after bidding, carriers, loads |
| **Create** | User fills **Add Delivery** modal | Freight request / delivery after award |
| **Status on create** | `scheduled` | Often `draft` → bidding → `scheduled` / `confirmed` |
| **PM / installer / reminders** | **Same `Delivery` document** — send on create & edit below | Create + edit on freight delivery form |
| **Send Reminder button** | **Not** on construction API today | `POST …/send-reminder` |
| **Automated email/SMS** | **Yes**, after save, if `staffReminder` + contacts + `deliveryDate` set | Same (one server cron for all deliveries) |

Construction does **not** auto-create deliveries from freight; users **explicitly** add them on the calendar. PM/installer/reminder fields belong on **Add** and **Edit** in that modal (or edit screen).

---

## 2. Product flow (UI)

```text
Projects & Calendar → Add Delivery (or open existing → Edit)
  → Project (leadId)
  → Section / location, date, description, notes, attachments
  → Project manager (name, phone, email)
  → Installer / unloading (name, phone, email)
  → Reminder: start N days before, daily until delivery (optional toggles)
  → Save
        ↓
[Server] Upsert contacts to directory; store on Delivery
        ↓
[Automatic] ~every 15 min — email/SMS to PM & installer (America/Chicago calendar days)
```

**Edit** uses the same fields; changing date or reminder settings affects **future** automated sends (one send per person per channel per day max).

---

## 3. API summary

| Action | Method | Path |
|--------|--------|------|
| Create | `POST` | `/api/construction/deliveries` |
| Edit | `PATCH` | `/api/construction/deliveries/:deliveryId` |
| Detail (prefill edit form) | `GET` | `/api/construction/deliveries/:deliveryId` |
| Calendar feed | `GET` | `/api/construction/projects/calendar?month=&year=` |
| Site POC only | `PUT` | `/api/construction/deliveries/:deliveryId/site-contact` |
| List PM/installer contacts (picker) | `GET` | `/api/construction/delivery-staff-contacts?role=&search=` |
| Save contact to directory | `POST` | `/api/construction/delivery-staff-contacts` |
| Same picker (admin web construction) | `GET` / `POST` | `/api/admin/construction/delivery-staff-contacts` |

Same request/response as Plant — see [delivery-staff-reminders-plant-admin-fe.md](../delivery-staff-reminders-plant-admin-fe.md) §4 (`{prefix}` → `/api/construction` or `/api/admin/construction`).

**Admin construction calendar** (same body, no `attachments` in handler today):

`POST /api/admin/construction/projects-calendar/deliveries`

Use **Mongo `_id`** as `:deliveryId`.

---

## 4. Request body — UI → JSON

### 4.1 Calendar / modal fields (existing)

| UI label | JSON field | Required (create) | Stored as |
|----------|------------|-------------------|-----------|
| Title | `title` | Recommended | `loadDescription` |
| Project | `leadId` | **Yes** (create only) | `leadId` |
| Section / Location | `sectionLocation` | No | `deliveryLocation` |
| Delivery Date | `deliveryDate` | **Yes** (create) | `deliveryDate` (ISO) |
| Description | `description` | No | `description` |
| Notes | `notes` | No | `additionalNotes` |
| Attachments | `attachments` | No | `attachments[]` (HTTPS URLs) |

### 4.2 Staff & reminders (new on UI)

| UI | JSON | Notes |
|----|------|--------|
| Project manager | `projectManager` | `{ name, phone, email, directoryContactId? }` |
| Installer | `installer` | Same shape |
| Reminder on/off | `staffReminder.enabled` | Default `true` if omitted on create |
| Start N days before | `staffReminder.daysBeforeStart` | Default `3` (1–60) |
| Daily until delivery day | `staffReminder.dailyUntilDelivery` | Default `true` |
| Email / SMS toggles | `staffReminder.channels` | `{ email: true, sms: true }` |

**Fixed offsets only (advanced):** `staffReminder.dailyUntilDelivery: false` + `staffReminder.reminderDayOffsets: [3, 2, 1]`.

Phones: **E.164** (e.g. `+15551234567`). At least one of **email** or **phone** per person for that channel to send.

**Clearing on edit:** send `"projectManager": {}` (or `"installer": {}`). Do **not** send `null` — validation rejects it with `400`. Omitting the key leaves the saved contact unchanged.

**Contact directory:** Saving PM/installer **upserts** `DeliveryStaffContactDirectory` on the server. Use **`GET /api/construction/delivery-staff-contacts`** for typeahead (same as Plant; `role=project_manager` \| `installer`, optional `search`). Manual entry still works; optional `directoryContactId` on `projectManager` / `installer` when picking from the list.

---

## 5. Create delivery

```http
POST /api/construction/deliveries
Content-Type: application/json
Authorization: Bearer <construction_jwt>
```

### Example body

```json
{
  "title": "Structural steel phase 1",
  "leadId": "68f1a2b3c4d5e6f7a8b9c0d1",
  "sectionLocation": "Building A - Front Elevation",
  "deliveryDate": "2026-12-20",
  "description": "Wall panels and frames",
  "notes": "Forklift required",
  "attachments": ["https://bucket.s3.amazonaws.com/documents/photo.jpg"],
  "projectManager": {
    "name": "Jane PM",
    "phone": "+15551230001",
    "email": "jane@company.com"
  },
  "installer": {
    "name": "Bob Installer",
    "phone": "+15551230002",
    "email": "bob@company.com"
  },
  "staffReminder": {
    "enabled": true,
    "daysBeforeStart": 3,
    "dailyUntilDelivery": true,
    "channels": { "email": true, "sms": true }
  }
}
```

### Success `201`

```json
{
  "success": true,
  "message": "Delivery added",
  "data": {
    "delivery": {
      "_id": "6ae32ccb18d997e827dab502",
      "deliveryNumber": "DEL-2026-0027",
      "status": "scheduled",
      "leadId": "68f1a2b3c4d5e6f7a8b9c0d1",
      "loadDescription": "Structural steel phase 1",
      "description": "Wall panels and frames",
      "deliveryLocation": "Building A - Front Elevation",
      "deliveryDate": "2026-12-20T00:00:00.000Z",
      "additionalNotes": "Forklift required",
      "attachments": ["https://..."],
      "projectManager": {
        "directoryContactId": "674a…",
        "name": "Jane PM",
        "phone": "+15551230001",
        "email": "jane@company.com"
      },
      "installer": {
        "directoryContactId": "674b…",
        "name": "Bob Installer",
        "phone": "+15551230002",
        "email": "bob@company.com"
      },
      "staffReminder": {
        "enabled": true,
        "daysBeforeStart": 3,
        "dailyUntilDelivery": true,
        "reminderDayOffsets": [3, 2, 1],
        "channels": { "email": true, "sms": true }
      }
    }
  }
}
```

### Errors

| HTTP | When |
|------|------|
| `400` | Missing `leadId` or `deliveryDate` |
| `404` | Invalid `leadId` |
| `401` | Invalid token |

---

## 6. Edit delivery

```http
PATCH /api/construction/deliveries/:deliveryId
Content-Type: application/json
```

Send **only changed** fields. `leadId` is **not** editable on PATCH.

### Example

```json
{
  "title": "Updated title",
  "deliveryDate": "2026-12-22",
  "projectManager": {
    "name": "Jane PM",
    "phone": "+15551230001",
    "email": "jane@company.com"
  },
  "staffReminder": {
    "daysBeforeStart": 5,
    "dailyUntilDelivery": true
  }
}
```

### Success `200`

```json
{
  "success": true,
  "message": "Delivery updated",
  "data": {
    "delivery": { },
    "card": { }
  }
}
```

`data.card` matches the shape returned from **GET detail** (use for refreshing list/calendar).

| HTTP | When |
|------|------|
| `400` | No fields sent; or status `delivered` / `cancelled` |
| `404` | Unknown `deliveryId` |

---

## 7. GET detail — prefill edit form

```http
GET /api/construction/deliveries/:deliveryId
```

Use **`data.card`** for construction calendar edit (includes staff fields):

```json
{
  "success": true,
  "data": {
    "delivery": { },
    "card": {
      "deliveryId": "6ae32ccb18d997e827dab502",
      "deliveryNumber": "DEL-2026-0027",
      "status": "scheduled",
      "title": "Structural steel phase 1",
      "loadDescription": "Structural steel phase 1",
      "description": "Wall panels and frames",
      "deliveryLocation": "Building A - Front Elevation",
      "schedule": {
        "deliveryDate": "2026-12-20T00:00:00.000Z",
        "deliveryTime": "",
        "timings": ""
      },
      "stagingArea": "Forklift required",
      "attachments": [],
      "projectManager": {
        "name": "Jane PM",
        "phone": "+15551230001",
        "email": "jane@company.com"
      },
      "installer": {
        "name": "Bob Installer",
        "phone": "+15551230002",
        "email": "bob@company.com"
      },
      "staffReminder": {
        "enabled": true,
        "daysBeforeStart": 3,
        "dailyUntilDelivery": true,
        "channels": { "email": true, "sms": true }
      },
      "project": {
        "leadId": "68f1a2b3c4d5e6f7a8b9c0d1",
        "projectName": "Sample Project",
        "jobId": "2026-0101"
      }
    }
  }
}
```

**Form mapping (edit):**

| Card field | Form |
|------------|------|
| `title` / `loadDescription` | Title |
| `deliveryLocation` | Section / location |
| `schedule.deliveryDate` | Delivery date |
| `description` | Description |
| `stagingArea` | Notes |
| `attachments` | Attachments |
| `projectManager`, `installer`, `staffReminder` | Staff & reminder section |

---

## 8. Automated vs manual reminders

| Type | Construction panel |
|------|-------------------|
| **Automatic** | After create/edit save — server cron ~**15 min**, Chicago calendar day; needs `deliveryDate`, `staffReminder.enabled`, PM/installer email/phone |
| **Send Reminder Now** | **Not** exposed on `/api/construction/*` | 

For immediate blast: same `deliveryId` on **Admin Plant** → `POST /api/admin/plant/deliveries/:deliveryId/send-reminder` (staff + customer channels).

**QA:** With `daysBeforeStart: 3` and `dailyUntilDelivery: true`, delivery **tomorrow** still triggers **today** (within 3-day window). Wait up to **15 minutes** after save, or use Admin Plant send-reminder for instant test.

---

## 9. Attachments (unchanged)

1. `POST /api/upload/presigned-url` → upload to `uploadUrl`  
2. Pass `fileUrl` in `attachments` on create/PATCH  

See [`frontend-construction-add-delivery-api.md`](../../frontend-construction-add-delivery-api.md).

---

## 10. UI checklist

- [ ] **Add Delivery** modal: PM, installer, reminder days + daily toggle (+ optional email/SMS toggles).
- [ ] **Edit Delivery**: open `GET …/deliveries/:id`, bind `data.card`, `PATCH` on save.
- [ ] Long **section/location** text: wrap or truncate so calendar rows stay aligned (FE-only).
- [ ] After save, show note: internal reminders run automatically (no extra button on construction).
- [ ] Defaults on new row: `daysBeforeStart: 3`, `dailyUntilDelivery: true`, `enabled: true`.

---

## 11. Implementation reference (backend)

| Piece | Location |
|-------|----------|
| Create | `construction/delivery.controller.js` → `createDelivery` |
| Update | `construction/delivery.controller.js` → `updateDelivery` |
| Routes | `src/routes/construction/index.js` |
| Staff merge | `src/utils/deliveryStaffContact.util.js` |
| Cron | `src/services/delivery/deliveryStaffReminder.service.js` |