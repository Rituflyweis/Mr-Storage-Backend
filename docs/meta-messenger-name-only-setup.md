# Meta setup — Messenger names only (messaging already works)

If **non-testers** get Sam replies but CRM names stay blank or old **Facebook** placeholders, **`pages_messaging` is fine**. You only need Meta to allow **reading the sender’s profile name**.

---

## What to request (one feature)

| Item | Location in Meta |
|------|------------------|
| **Business Asset User Profile Access** → **Advanced access** | App → **App Review** → **Permissions and features** → search **Business Asset User Profile Access** |

Do **not** resubmit `pages_messaging` unless Meta asks you to. Messaging is already Live.

Optional if the lookup still fails after approval: confirm **pages_manage_metadata** has Advanced access (needed for some `from.name` on message objects). Try profile access first.

---

## Before you submit

1. **Business verification** — [business.facebook.com](https://business.facebook.com) → **Security Center** → verify the portfolio that owns the Page. **Client guide:** [client-meta-business-verification.md](./client-meta-business-verification.md).  
   Profile access often stays **Verification required** until this is **Completed**.

2. **Page token on server** — `FACEBOOK_PAGE_ACCESS_TOKEN` must be the **Page** token from **Messenger → Settings** (regenerate after review if unsure).

3. **Privacy policy URL** — App → **Settings → Basic** — must match a live URL (e.g. Steel Building Depot site).

---

## App Review — paste these

### How does your app use Business Asset User Profile Access?

```
Steel Building Depot’s CRM receives Facebook Messenger messages from customers
who contact our Page. Messaging already works. We need the customer’s first and
last name only so sales staff see who they are in the CRM (lead list and chat).
We do not use names for advertising, resale, or unrelated profiling. We only
read name fields for users who have messaged our Page.
```

### Screencast (30–45 seconds)

1. (Phone or browser) A **non-tester** account messages the Page: “Hi, quote test.”
2. Sam replies (proves messaging works — optional in video).
3. **CRM / admin**: open the lead → show **customer name** filled from Meta (or the same flow with a Tester if name already works for testers — explain in notes).

### Reviewer notes (optional)

```
Messenger and webhooks are already Live; customers who are not app Testers receive
Sam replies. This submission is only to display the sender’s Facebook profile
name in our CRM. Test: message Page ID 894052360447700; check admin lead customer name.
```

---

## After approval

1. App mode **Live** (if not already).
2. Redeploy is **not** required — server already calls Graph on each message.
3. Test from prod logs or locally:

   ```bash
   node scripts/test-messenger-profile.js <PSID_FROM_WEBHOOK>
   ```

   Success: JSON with `firstName` / `lastName`.

4. **Existing leads** named `Facebook` or blank: customer messages again → server runs `refreshMessengerProfileName` and updates the name.

---

## If review is slow — no Meta change

Sam already asks for **full name** in chat (first message). CRM will show the typed name without Graph.

---

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| Works for Testers, not public | Submit / finish **Business Asset User Profile Access** + business verification |
| Error 100 / subcode 33 in logs `[Messenger] profile lookup` | Same as above |
| Messaging works, name empty, feature **Approved** | Regenerate Page token; confirm PSID is from **your** Page’s webhook |
| Still empty after approval | Run `test-messenger-profile.js`; send one more message to trigger refresh |

See also: [meta-messenger-user-profile-access.md](./meta-messenger-user-profile-access.md)