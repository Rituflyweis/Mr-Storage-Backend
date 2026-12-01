# Meta app setup — Messenger sender name (not “Facebook” in CRM)

When someone messages your Page, the backend loads their **first / last name** from Meta and saves it on the Customer record. If Meta blocks the lookup, the CRM shows a **blank name** and Sam asks for their name in chat (we do **not** store the literal string `Facebook`).

## Why names fail today

Graph call (what the server runs):

```http
GET https://graph.facebook.com/{graph-version}/{PSID}?fields=first_name,last_name,name,profile_pic
Authorization: Bearer {PAGE_ACCESS_TOKEN}
```

Typical failure (customers who are **not** app testers):

```json
{
  "error": {
    "message": "Unsupported get request...",
    "code": 100,
    "error_subcode": 33
  }
}
```

**Cause:** For real customers (not developers/testers on your app), Meta requires **Advanced Access** on messaging permissions **and** the feature **Business Asset User Profile Access** (with **business verification**). Until that is approved, only app roles / test users return a name; everyone else gets the error above.

`pages_messaging` alone does not unlock PSID profile fields for the public.

## Checklist in Meta Developer (Steel Building Depot app)

Do these in [developers.facebook.com](https://developers.facebook.com) → your **Business** app → **Steel Building Depot** (or your app name).

### 1. Messenger product

| Step | Where |
|------|--------|
| Add **Messenger** | App Dashboard → Add product → Messenger |
| Connect Page | Messenger → **Settings** → connect Page `894052360447700` (or yours) |
| Subscribe webhooks | Messenger → **Webhooks** → Page → Callback URL + verify token; subscribe **messages** |
| Page token on server | Generate **Page access token** for that Page → set `FACEBOOK_PAGE_ACCESS_TOKEN` on Render / `.env` |

Use a **Page** access token (from Messenger settings or Graph `me/accounts`), not a short‑lived user token from a random login.

### 2. Permissions & features (App Review)

Open **App Review → Permissions and features**. Request **Advanced Access** (not Standard only) for:

| Permission / feature | Why |
|---------------------|-----|
| **pages_messaging** | Receive/send messages; required for Messenger + profile in production |
| **pages_manage_metadata** | Meta often requires this with messaging + message `from` lookup |
| **pages_read_engagement** | Engagement on the Page tied to messaging |
| **pages_show_list** | List Pages when generating tokens |
| **Business Asset User Profile Access** | **Read `first_name` / `last_name` (and `from.name` on messages) for customers who are not app admins** |

For each item:

1. Click **Request advanced access**.
2. Fill **Allowed usage** (customer support / steel building quotes via Messenger).
3. Add **privacy policy URL** and **data deletion** instructions if prompted.
4. Upload a **screen recording**: customer messages Page → Sam replies → show name appearing in your CRM or admin chat (can be staging).

### 3. Business verification

**Business settings** ([business.facebook.com](https://business.facebook.com)) → **Security Center** → **Business verification** for the portfolio that owns the Page (e.g. Steel Building Depot).

Business Asset User Profile Access stays **Verification required** until this completes.

### 4. App mode

| Mode | Who gets replies | Who gets name from Graph |
|------|------------------|---------------------------|
| **Development** | App roles + testers (+ sometimes test Page) | Usually only **admins/developers/testers** on the app |
| **Live** + Advanced Access approved | Anyone who messages the Page | Anyone who has messaged the Page |

Switch **App mode → Live** only after required permissions/features show **Advanced access: Approved** (or equivalent).

### 5. Add testers while waiting

**App roles** → add the Facebook accounts you use for QA as **Tester**. They can message the Page and their names should resolve even before full App Review completes.

## Verify on the server

After deploy, with a real `message.mid` from a test message:

```bash
# PSID from webhook sender.id
node scripts/test-messenger-profile.js <PSID>

# Optional: also try message id fallback (often includes from.name)
node scripts/test-messenger-profile.js <PSID> <message-mid>
```

**Success:** JSON with `first_name` / `last_name` or `from.name`.

**Still failing:** Logs print a hint (code 100 / subcode 33 → finish Business Asset User Profile Access + business verification). Check Render logs for `[Messenger] profile lookup:`.

## What the CRM does without Meta names

- Customer **first name** stays empty → Sam asks: *What is your full name?*
- After App Review, **each new message** retries Graph for customers still on placeholder names (`Facebook`, `Guest`, or empty).
- Staff can still edit the customer name in admin if needed.

## Related docs

- [client-facebook-messenger-access.md](./client-facebook-messenger-access.md) — Page admin vs client‑created app
- [client-meta-lead-ads-setup.md](./client-meta-lead-ads-setup.md) — Lead forms (names come from the form, not PSID)