# Memberships

Sell monthly (or longer) memberships: each member gets one pass QR code with a set number of admissions per period, scanned at the door like a ticket.

## How memberships work

- A **plan** says what a membership covers (movies, events, or both) and how many admissions it gives per day, week, month, year or for the whole membership. Periods count from the member's start date: a month that starts on the 15th runs to the 14th.
- **Unused admissions don't carry over** to the next period.
- A plan can let the member **bring a guest**. The guest uses one of the member's admissions and has to come in with them, on the same scan.
- A plan can have a **daily limit**, such as at most 1 admission a day for the member.
- Each member has **one pass**: a QR code with their name on it. The pass works from its start date through its paid-through date.
- Every admission becomes a **$0 "Member" ticket** on that show, already checked in. It counts toward the show's seats, Today's Dashboard and the box office reports.

## Turn memberships on

1. The main login opens **Client Settings** and ticks **Memberships**.
2. Fill in **Member admission value for box office reports**: the amount each $0 member admission reports to distributors. Blank reports 0.
3. **Grace days after a missed payment**: how long a pass keeps working while a payment is retried (3 unless you change it).
4. **Save Changes**.

## Set up plans

1. Open **Memberships** (in the Ticketing menu; needs the edit permission).
2. Under **Plans**, choose **Add plan**. Give it a name, what it covers, the number of admissions and the period. Add a daily limit, a guest, or a term in months if you want them.
3. **Save plan**. Changing a plan later applies from the next scan; admissions already used stay used. Untick **Active** to stop adding members to a plan without affecting existing ones.

## Add a member

1. On **Memberships**, choose **Add member**.
2. Pick the plan and enter the member's name (required), email and phone, the start date and the **paid through** date.
3. **Add member**. Their record opens with the pass QR code: choose **Download QR** to send or print it.

Open any member to change their details, status or paid-through date, and to see every admission. Statuses: **Active**, **Payment overdue** (works through the grace days), **Paused** and **Ended** (don't work), and **Cancelled** (works until the paid-through date, then stops).

## At the door

1. Scan the member's pass in the **Ticket Scanner**. Nothing is used yet.
2. The scanner shows the member's **name**, plan and **admissions left**, and each show within 4 hours of now. Check the name against the person, since a pass is easy to screenshot.
3. Choose **Admit** on the right show, or **Admit + guest** when the plan allows a guest and two admissions are left.
4. Shows the pass can't be used for are listed with the reason: not covered by the plan, or the show doesn't take member passes.

- Scanning the same pass again for the same show says **Already admitted** and uses nothing, so stepping out and back in is free.
- A pass is refused, with the reason, when it's paused or ended, past its paid-through date (plus grace days if the payment is overdue), out of admissions for the period, or at its daily limit. You can still sell them a regular ticket.

## Undo an admission

Picked the wrong show? Open the member on **Memberships** and choose **Undo** next to the admission. The admission goes back to the member and its $0 ticket is cancelled.

## Shows that don't take passes, and report values per show

On the **Showtimes** page, open the movie or event:

- Tick **No member passes for this show** for special screenings or acts whose contracts exclude passes.
- **Member admission value for box office reports** sets the amount for this title only. Leave it blank to use the Client Settings value.

## Reports

Member admissions appear in the nightly distributor files and the **Box Office Reports** page as their own ticket type, **Member** (and **Member guest**), at the report value. Sales totals in IndieTix still count them at $0. See [Reports and insights](07-reports-and-insights.md).

## Paying for memberships

Members are added by hand for now: take payment however you like, then add the member with the date they've paid through, and move that date forward when they renew. Automatic billing through Square is planned.
