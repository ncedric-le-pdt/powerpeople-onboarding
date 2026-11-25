# Email deliverability: administrator checklist

For the person with access to Resend, DNS and the mail clients. Nothing here has been done. Do not change production settings without an impact check.

Legend: **Verified** = observed in public DNS on 2026-11-25. **Recommendation** = good practice. **Possible cause** = unproven until step 1 gives evidence.

## What is verified, what is not

- Verified: SPF, a Resend DKIM key (1024-bit) and DMARC `p=none` (no reports) exist for `power-people.eu`; `send.power-people.eu` carries the Resend/Amazon SES return path.
- Not verified: the real From domain, whether SPF/DKIM/DMARC pass and align on actual messages, whether tracking is on, the sending reputation.
- A 1024-bit key and `p=none` do not by themselves cause spam placement. They are hygiene items and limit visibility.

## Steps

1. **Real headers first.** Open one message that landed in spam (and one in the inbox) in a test mailbox. Gmail: ⋮ menu, *Show original*. Outlook: *File, Properties* (or *View message source*). GMX / WEB.DE: open the mail, *Weitere Aktionen, Quelltext anzeigen*. Redact the recipient and any link, keep these lines: `Authentication-Results`, `Received-SPF`, `DKIM-Signature` (`d=`, `s=`), `Return-Path`, `From`. Pass means `spf=pass`, `dkim=pass`, `dmarc=pass`, with `header.d` and the Return-Path domain on `power-people.eu` (the `send.` subdomain counts as aligned in relaxed mode).
2. **Sending domain in Resend.** Resend dashboard, *Domains*, open the domain used by `RECOVERY_EMAIL_FROM`. Confirm it is the same domain as in the header `From`. If the From address uses a different domain than the one verified, that is a defect.
3. **Verification status.** On the domain page, every record (SPF, DKIM, MX for the return path) should show *Verified*. Note anything pending or failed.
4. **Tracking.** On the same domain page, check the open-tracking and click-tracking toggles. Possible cause: click tracking rewrites every link, including one-time token links, through a tracking domain, which filters often distrust. Disabling is a recommendation for transactional mail: it changes link domains to the real URLs, loses open/click statistics (not used by the app), and can be switched back. Get approval, change one setting, then repeat step 8.
5. **Deliverability Insights.** In *Emails*, open a recent message and read its deliverability/insights panel if your plan shows one; note any warnings (DKIM, SPF, DMARC, links, content). Also review the domain's bounce and complaint rates.
6. **DKIM key size.** Ask Resend support whether the domain can use a 2048-bit DKIM key and what the rotation procedure is. Use only the selector and value Resend gives you; keep the old record until the new one verifies.
7. **DMARC reports, still `p=none`.** First list every system that sends as `power-people.eu` (Microsoft 365, Resend, anything else). Then add `rua=mailto:<monitored mailbox>` to the existing `_dmarc` record, keeping `p=none`. Read reports for several weeks before considering any stronger policy. Do not switch to quarantine or reject now.
8. **Reply-To mailbox.** Choose a real, monitored mailbox. Set `EMAIL_REPLY_TO` in the production environment, restart the app. Unset means no Reply-To is sent.
9. **Footer.** Set only confirmed values: `EMAIL_SUPPORT_ADDRESS` (shown as the contact address), `EMAIL_PRIVACY_URL`, `EMAIL_IMPRINT_URL` (absolute https URLs, rendered as "Datenschutz" and "Impressum"). Unset values simply do not render; nothing is invented.
10. **Validate.** Send each email type once to approved test mailboxes (Gmail, Outlook/Hotmail, GMX, WEB.DE, Yahoo and iCloud if available), record folder and authentication result, and compare before and after each change. Also register the domain in Google Postmaster Tools and Microsoft SNDS.
11. **Before deploying this PR:** check that `RECOVERY_EMAIL_FROM` is `address@domain` or `Name <address@domain>`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `RECOVERY_EMAIL_FROM` | yes (exists) | Sender address; shape rule in step 11 |
| `EMAIL_REPLY_TO` | no | Reply-To address |
| `EMAIL_SUPPORT_ADDRESS` | no | Contact address in the footer |
| `EMAIL_PRIVACY_URL`, `EMAIL_IMPRINT_URL` | no | Footer links |
