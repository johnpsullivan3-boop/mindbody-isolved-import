# Mindbody to iSolved Payroll Import (Three4 Software)

Pulls payroll from a studio's Mindbody site and builds an iSolved **Timecard Import 1** CSV.

## What it pulls (Mindbody Public API v6)
| Source | Endpoint | iSolved pay item |
|---|---|---|
| Time cards | `payroll/timecards` (falls back to `payroll/timeclock`) | Regular hours + Overtime hours, with OverrideRate |
| Class / appointment / enrollment pay | `payroll/scheduledserviceearnings` | Class Pay / Service Pay dollars |
| Commissions | `payroll/commissions` | Commission dollars |
| Tips | `payroll/tips` | Tips dollars |
| Staff names (review screen only) | `staff/staff` | n/a |

Requests are split into 14-day windows (the Mindbody maximum) and paged 100 at a time.

## Rules
- **Key** = Mindbody StaffId, loaded in iSolved as the employee's **Time Clock ID**. Import with key = Time Clock ID, implied decimals = None.
- **Overtime** is calculated per workweek (client setting, default Sunday, over 40 hours). Time cards are pulled from the start of the workweek containing the period start so hours worked before the period count toward the 40, but only in-period hours are paid.
- **OT rate** = blended hourly rate for that week (time card earnings / hours). `OverridePremium` is present and blank so iSolved applies the 1.5x premium to it.
- **Staff types** (per client): W-2 (default), **1099** (straight time, no OT, all pay as dollars to the contractor pay item, flagged if they have time-clock hours), **Exclude** (left out; listed as a note with their totals).
- **Staff login**: Mindbody's payroll reports need a staff user token. Each client stores a Mindbody staff login (payroll report permission) with the password AES-256-GCM encrypted; the tool signs in at each pull. If one source is denied, the others still pull and the review screen shows an error for the missing source.
- Identical records returned in two 14-day windows are kept once.
- **Flags**: open time cards (excluded), missing hourly rates, unknown staff IDs, negative totals, and any OT week that also has class/service pay or commission (those belong in the FLSA regular rate, so the OT rate needs review).

## Setup (Netlify)
Environment variables:
- `MINDBODY_API_KEY`: from the Three4 Software Mindbody developer account.
- `SESSION_SECRET`: long random string.
- `CREDENTIALS_KEY`: 32 random bytes, base64. Encrypts saved Mindbody staff passwords. Never change it, or every client's staff password must be re-entered.
- `APP_USERS`: JSON of allowed users, `{"name@paydayes.com":"scrypt:<salt>:<hash>"}`. Make a hash with `npm run hash-password -- "<password>"`.

Client settings (Site ID, pay group, workweek, OT threshold, iSolved pay item codes) are stored in Netlify Blobs. Site ID `demo` uses sample data.

Onboarding a studio: add the client, click **Get Mindbody activation link**, and the studio owner approves it while signed in with the Mindbody owner login.

## Develop
`npm install`, then `npm test` (engine and Mindbody client tests).
