# Delivery staff reminders (PM + installer)

> **Full Plant + Admin Plant handoff (flow, req/res):** [`delivery-staff-reminders-plant-admin-fe.md`](./delivery-staff-reminders-plant-admin-fe.md)  
> **Construction Add/Edit calendar delivery:** [`2026-11-23/construction-delivery-staff-reminders-fe.md`](./2026-11-23/construction-delivery-staff-reminders-fe.md)

**Audience:** Frontend — load scheduler / delivery create & edit, Send Reminder, contact pickers.

**Backend:** Plant + Admin plant share handlers; construction/admin calendar “Add delivery” accepts the same body fields.

---

## Data on each `Delivery`

| Field | Type | Notes |
|--------|------|--------|
| `projectManager` | `{ directoryContactId?, name, phone, email }` | Job PM — receives staff reminders |
| `installer` | same | Person unloading — receives staff reminders |
| `staffReminder.enabled` | boolean | Default `true` |
| `staffReminder.daysBeforeStart` | number | Default `3` — when `dailyUntilDelivery` is true, first day to start (then every day through delivery day) |
| `staffReminder.dailyUntilDelivery` | boolean | Default `true` — e.g. `3` → reminders on D-3, D-2, D-1, and delivery day |
| `staffReminder.reminderDayOffsets` | `number[]` | Used when `dailyUntilDelivery` is `false` (default `[3,2,1]`) |
| `staffReminder.channels` | `{ email, sms }` | Default both `true` |

Detail API (`GET …/deliveries/:deliveryId/detail`) returns `projectManager`, `installer`, `staffReminder`, and enriched `receivingPocDetails.siteContact`.

---

## Contact directory (saved to DB)

Upsert happens automatically on create/update when `name` / `phone` / `email` are sent.

**List (autocomplete)**

```http
GET /api/plant/delivery-staff-contacts?role=project_manager|installer&search=
GET /api/admin/plant/delivery-staff-contacts?role=installer&search=john
GET /api/construction/delivery-staff-contacts?role=project_manager&search=
```

**Explicit save**

```http
POST /api/plant/delivery-staff-contacts
{ "role": "installer", "name", "phone", "email" }
```

---

## Create / update delivery

Include on **POST** `…/deliveries` and **PATCH|PUT** `…/deliveries/:deliveryId`:

```json
{
  "projectManager": { "name": "Jane PM", "phone": "+15551230001", "email": "jane@example.com" },
  "installer": { "name": "Bob Installer", "phone": "+15551230002", "email": "bob@example.com" },
  "staffReminder": {
    "enabled": true,
    "daysBeforeStart": 3,
    "dailyUntilDelivery": true,
    "channels": { "email": true, "sms": true }
  }
}
```

Same optional body on:

- `POST /api/construction/deliveries`
- `POST /api/admin/construction/projects-calendar/deliveries`

---

## Send Reminder Now (manual)

Still calls customer channels; **also** emails/SMS **PM + installer** with full copy (job, site, date/time, supplier, load, unloading, on-site contact).

```http
POST /api/admin/plant/deliveries/:deliveryId/send-reminder
POST /api/plant/deliveries/:deliveryId/send-reminder
```

Response `data.channels.staff`:

```json
{
  "projectManager": { "email": true, "sms": false },
  "installer": { "email": true, "sms": true }
}
```

---

## Automated reminders

Server sweep every **15 minutes** (timezone `America/Chicago`): eligible deliveries get at most **one email + one SMS per recipient per calendar day** (deduped). Skips `cancelled`, `delivered`, `draft`.

---

## UI checklist

- [ ] PM + installer fields on delivery create/edit (load scheduler + freight create).
- [ ] Frequency: `daysBeforeStart` + toggle `dailyUntilDelivery` (or advanced: custom `reminderDayOffsets`).
- [ ] Optional directory picker via `GET delivery-staff-contacts`.
- [ ] Send Reminder toast shows `channels.staff` when internal recipients were notified.