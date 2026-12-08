# Troubleshooting

Common problems at the box office and how to fix them.

**A buyer didn't get their ticket.** Find the order on **List Orders** and check the email address. Fix it with **Edit Order** if needed, then **Resend Email**. Ask the buyer to check their spam or junk folder too. ([Orders, refunds and resends](06-orders-refunds-and-resends.md))

**An item sold but no tickets were made.** Check the item in Square: its **UseQRCode** attribute must be on. Then check that the showtime text follows the format in [How a ticket item is built in Square](04-adding-movies-and-events.md#how-a-ticket-item-is-built-in-square). If Square was disconnected when it sold, email support and IndieTix will help resend.

**Tickets stopped sending for everything.** Open **Client Settings** and check Square is connected; if not, choose **Connect Square** again. Check the status page too.

**The scanner says a ticket is invalid.** Look the ticket up on **Manual Checkin / List Tickets**. Refunded, cancelled and transferred tickets are refused on purpose; a transferred ticket's new holder has a new code.

**The scanner says "already checked in".** That ticket has been scanned before. If it was a mistake, use **Actions → Check Out** on the tickets page.

**The camera won't start.** Allow camera access for the site in the browser, make sure no other app is using the camera, and reload the page. On iPhone, use Safari or Chrome and check Settings → the browser → Camera.

**A staff member can't see a page.** Their account doesn't have that permission ([Staff and permissions](09-staff-and-permissions.md)). After changing it, they need to log out and in again.

**Add Event said "Calendar events created" but I can't see them.** They went to the calendar whose ID is in **Client Settings → API Configuration** (Event Calendar ID for events, Cinema Calendar ID for movies), on the showtime's date. Check that calendar is the one you're looking at, or put the right calendar's ID there ([Google Calendar](10-settings-and-your-web-address.md#google-calendar)).

**Add Movie or Add Event says calendar events could not be created.** The calendar isn't shared with IndieTix's Google service account, or the ID is wrong. Share it with **Make changes to events** and check the ID ([Google Calendar](10-settings-and-your-web-address.md#google-calendar)).

**Movie Info Lookup doesn't find anything.** It needs an OMDB API key in **Client Settings → API Configuration**. Try the title without "The", or add the year.

**Changing a showtime asks me to confirm.** Tickets have been sold for it. Confirm, and the sold tickets move to the new time in IndieTix; then contact the buyers IndieTix lists, since the tickets they already have show the old time. If they can't make the new time, refund their tickets from the Tickets page ([Showtimes page](04-adding-movies-and-events.md#the-showtimes-page)).

**A show I made in Square isn't on the Showtimes page.** Choose **Bring in existing Square items** there. If it still isn't listed, its Show Time list is probably shared with another item ([Bring in shows already in Square](04-adding-movies-and-events.md#bring-in-shows-already-in-square)).

**The Delete button says "End event".** Tickets have been sold for that show, so it can only be ended (taken off sale and archived), not deleted, to keep its sales history.

**A showtime sold out but there are seats left.** Check its **Capacity** and **Held seats** on the Showtimes page, and the room's **Seats** in Client Settings → Event Locations. Raising the capacity puts it straight back on sale.

**An email says showtimes are out of sync with Square.** A show's showtimes, name, description or poster were changed directly in Square. The email lists each show and what's different. Make the change on the Showtimes page instead, or undo it in Square. It comes once a day for each difference until they match. If it says a show is no longer a ticket item (its UseQRCode was turned off in Square) and it isn't coming back, use **Remove from IndieTix** on the Showtimes page; the Square item is kept.

**Add Movie or Add Event says a Distributor choice is missing.** The name in **Client Settings → Square Ticket Items** isn't one of the Distributor attribute's choices in Square. Add the choice in Square and set it on the item.

**A refund in Square didn't stop the ticket.** Refunds made in Square's own dashboard or app don't cancel IndieTix tickets. Use **Mark as Invalid** on the ticket, and refund through IndieTix next time.

**Prints are failing.** Turn the printer off and on, check it's on the network, and make sure only one copy of the print agent is running.

**A nightly report failed.** The alert email says which delivery failed. Check that destination's details under **Client Settings → FTP Settings**, then email support if it keeps failing.

**Still stuck?** Email support@indietix.net with your Client ID, what you clicked and the exact message you saw.
