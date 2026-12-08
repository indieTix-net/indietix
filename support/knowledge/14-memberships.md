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
3. **Add member**. Their record opens with the pass QR code. Choose **Send pass** to send it to them (see [Sending the pass](#sending-the-pass)), or **Download QR** to print it.

Open any member to change their details, status or paid-through date, and to see every admission. Statuses: **Active**, **Payment overdue** (works through the grace days), **Paused** and **Ended** (don't work), and **Cancelled** (works until the paid-through date, then stops).

## Sending the pass

The pass is a PDF like a ticket, made from your ticket design, with the member's name, plan and QR code on it. It has no dates, so it stays the same for as long as they're a member: a renewal needs no new pass.

- **Email:** the PDF is attached, with what the plan covers and how to use it at the door. It comes from your **Sender email** (Client Settings).
- **Text:** a link to the pass, only when texting is on for your venue and the member's phone has agreed to texts from you (for example, by opting in for a ticket). Otherwise it goes by email only, and the email has a **Prefer text?** link, the same one ticket emails have. When the member opens it and agrees to texts, the pass is texted to them right away, and their phone is saved on the pass.
- **Square members** get it automatically within 15 minutes of buying (or right away with **Sync now from Square**). If it can't be sent, IndieTix tries again at the next two syncs, then leaves it for you.
- **Members added by hand:** choose **Send pass** on their record.
- The record shows when the pass was last sent and how. Choose **Resend pass** if they lost it or changed their email.
- The email also has a **Reserve a seat** link to the member's own reservation page (see below). It needs your venue's web address in Client Settings.

## Reserving a seat

Members can hold a seat at an upcoming show, so a sellout doesn't leave them at the door. A reservation uses the admission (two with a guest) right away and holds the seat: it counts as sold, so with **Stop selling a showtime when it's full** on (Client Settings), the last seats come off Square like any sale.

- **The member reserves** from the **Reserve a seat** link in their pass email. The page lists the shows their plan covers up to their paid-through date, with admissions left for each period and whether a show is sold out. They choose **Reserve** or **Reserve + guest**.
- **Staff reserve** on the member's record: under **Reserve a seat**, pick the show, tick **With a guest** if they're bringing one, and choose **Reserve**.
- Only shows **through the paid-through date** can be reserved. A membership with an overdue payment, paused or ended can't reserve.
- Each reservation emails the member a confirmation (from your **Sender email**), with the show and whether a guest is included.
- **At the door**, scan the pass as usual: the show says **RESERVED**. Choose **Check in reservation** (or **Check in reservation + guest**). Nothing more is used. A reserved guest can also come in on a later scan.
- **Reservations are final.** Only the main login can cancel one: open the member and choose **Cancel reservation**. The admission goes back to the member and the seat is released.

## At the door

1. Scan the member's pass in the **Ticket Scanner**. Nothing is used yet (a reserved show says **RESERVED**; see Reserving a seat).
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

## Billing memberships through Square

Square can bill members every month (or every 3 months, or yearly) and IndieTix keeps their pass in step. Square does the billing; IndieTix counts the admissions.

1. In Square, create a **subscription plan** (Items → Subscription plans → **Create plan**), add its billing options, and **Assign items**: a membership item made for it (not a movie or event item, and not an item you sell any other way). Make it a **digital** item so no shipping is asked for, and sell it as a subscription only: otherwise Square Online can also offer it as a one-time purchase, which bills once and makes no membership. Square sells subscriptions online, on your Square Online store or through a payment link, not at the register.
2. On **Memberships**, edit the IndieTix plan and choose that Square plan under **Billed by Square subscription plan**. Every billing option of that Square plan counts.
3. When someone buys it, IndieTix makes their pass within 15 minutes (or choose **Sync now from Square**), with their name, email and phone from Square, and sends it to them (see [Sending the pass](#sending-the-pass)).

After that, Square is in charge of the membership's dates and status:

- **Each paid renewal** moves the pass's paid-through date forward.
- **A declined card:** Square emails the member an invoice to pay. The pass shows **Payment overdue** and keeps working for the grace days after its paid-through date, then stops until the invoice is paid.
- **Cancelled** in Square: the pass shows **Cancelled** right away and works to the end of what was paid. (Square itself keeps the subscription active until then.) Undo the cancel in Square and the pass goes back to Active. **Paused**: it stops until resumed.
- To change a Square-billed membership's status or dates, do it in Square; IndieTix follows. You can still change the member's name, email, phone and notes on Memberships.

Venues using **Connect Square** need to connect again once (Client Settings → Connect Square) so IndieTix can read subscriptions.

## Members added by hand

For memberships paid some other way (cash, a gift, a comp), add the member on **Memberships** with the date they've paid through, choose **Send pass**, and move that date forward when they renew.
