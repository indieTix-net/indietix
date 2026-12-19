# Orders, refunds and resends

Finding an order, resending tickets, fixing contact details, refunds, cancellations and transfers.

![List Orders](images/orders.webp)

**List Orders** shows every order, newest first: who bought, when, the total and its status, a page at a time (**Previous** and **Next**, and how many per page). Search by name, email, phone or order ID, filter by date (**Today Only**, **This Week**, or a range), and open **Order Details** to see the tickets on it. You need view or edit permission.

## From a ticket to its order, and back

- On **Manual Checkin / List Tickets**, the **Order** column links each ticket to its order on List Orders.
- On **List Orders**, the order number links to all of that order's tickets.

Either way a banner says what's shown; choose **Show all orders** or **Show all tickets** to go back to the full list.

![An order's Actions menu](images/order-actions.webp)

## Resend a ticket email

1. Find the order and check the email address on it.
2. If the address is wrong, open **Actions → Edit Order**, fix the name, email or phone, and **Update Order**.
3. Open **Actions → Resend Email** and confirm. The tickets go to the address on the order.

Only the buyer's name, email and phone can be changed on an order. Price and showtime changes happen in Square.

## Refund an order

![The refund form](images/refund-dialog.webp)

1. Find the order and open **Actions → Refund Order**.
2. Under the list of tickets, leave ticked the tickets being refunded. Unticked tickets stay valid and keep counting as sold in your box office reports.
3. Check the **Refund Amount**. It follows the ticked tickets: with every ticket ticked it's the order total, minus any online fee Square charged the buyer (the form shows the fee); untick a ticket and its price comes off. Tick **Also refund the fee** to give back the fee too (with some tickets unticked, just their share of it). You can still type a different amount; if it doesn't match the ticked tickets, IndieTix explains the difference and asks before refunding.
4. Pick who's processing it under **Processed By** (the names come from Client Settings → User Names) and write the **Reason for Refund**.
5. Choose **Process Refund**. Square returns the money to the buyer's card, the refunded tickets are refused at the door straight away, and the order shows who refunded it and why.

- An order can only be refunded once.
- Refunding, cancelling or deleting an order frees its seats. A showtime that had sold out goes back on sale (see [Seats and selling out](04-adding-movies-and-events.md#seats-and-selling-out)).
- **Refund through IndieTix, not in Square's own dashboard or app.** A refund made in Square returns the money but doesn't stop the tickets working.

## Cancel or delete an order

**Cancel Order** and **Delete Order** (in the same Actions menu) mark an order cancelled or deleted, with who did it and why, and its tickets stop working. Neither returns money: use **Refund Order** for that.

## Transfer a ticket to someone else

1. Open **Manual Checkin / List Tickets** and find the ticket.
2. Open **Actions → Transfer Ticket**.
3. Enter the new person's first and last name and email (phone optional), then **Transfer Ticket**.

The old ticket stops working and a new one is emailed to the new person. A ticket that's already checked in can't be transferred.

## Print every ticket on an order

With a box-office label printer set up, **Actions → Print Tickets** prints every valid ticket on the order, in order.
