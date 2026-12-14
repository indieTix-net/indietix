# Settings and your web address

**Client Settings** holds everything about the venue's setup. Only the venue's main login can open it. Fill in a section and choose its save button; passwords and keys are never shown again after they're saved (choose **Change** to replace one).

![Client Settings](images/client-settings.webp)

## What each section is for

| Section | What's in it |
|---|---|
| Client Information | Contact name and email for the venue (alerts and IndieTix notices go here), and the main login's password |
| API Configuration | Google Calendar, the Anthropic key for Insights, the OMDB key for movie lookups, the Sender Email for tickets, an Owner BCC Email that gets a copy of every ticket email, a Walk-up Phone saved on register sales with no buyer phone, and One Per Email Items |
| Square Payment Settings | Your web address, and Connect Square |
| Theater Settings | Names, logo and the box-office report details |
| Square Ticket Items | Ticket types, prices and distributors for new movies and events |
| Social Media Integration | Facebook, Instagram and TikTok accounts for marketing posts |
| Event Locations | Your rooms or stages, each with its **Seats** (the starting capacity of a new showtime there), and **Stop selling a showtime when it's full** ([Seats and selling out](04-adding-movies-and-events.md#seats-and-selling-out)) |
| Event Descriptors | Labels for showtimes, such as "Closed Caption" or "21+" |
| User Names | The names in the refund form's "Processed By" list |
| Ticket Settings | Ticket layout (portrait or landscape) |
| FTP Settings | Where nightly box-office reports are delivered |
| Communication Settings | Text-message tickets on or off (once texting is approved) |
| Terms & Privacy Pages | The venue's legal details for its own terms and privacy pages |
| Memberships | Turn member passes on, their value in box office reports, grace days after a missed payment ([Memberships](14-memberships.md)) |
| Skeleton Keys | Reusable QR codes for comps, re-entry and staff |
| API Keys | Keys for partners and kiosks using IndieTix's public API |

## Google Calendar

IndieTix can add every showtime to a Google Calendar when you add a movie or event (the **Create event(s) in Google Calendar** box on Add Movie / Add Event). Movies and events can each have their own calendar. IndieTix adds events through a Google **service account**: a robot Google account with an address ending in `iam.gserviceaccount.com`. Each calendar has to be shared with it.

1. In **Client Settings → API Configuration**, the **Google Service Account Key** must be filled in. The service account's address is the `client_email` line in that key. (Setting up the key the first time: a person from IndieTix helps with that.)
2. Open Google Calendar on a computer. Under **My calendars** on the left, point at the calendar, choose the **⋮** menu, then **Settings and sharing**.
3. Under **Share with specific people or groups**, choose **+ Add people and groups**, paste the service account's address, set the permission to **Make changes to events**, and choose **Send**. No email reaches anyone; it only grants access.
4. On the same page, under **Integrate calendar**, copy the **Calendar ID** (it ends in `@group.calendar.google.com`, or is your email address for your main calendar).
5. Paste it into **Cinema Calendar ID** (movies) or **Event Calendar ID** (events) in **Client Settings → API Configuration**, and save.

After Add Movie or Add Event, the message says **Calendar events created** when it worked. If you can't find them, check you're looking at the calendar whose ID is in Client Settings, on the showtime's date.

## Your logo

Under **Theater Settings**, choose **Upload Logo** to use your own on the staff pages and tickets, or **Use Default Logo** for the IndieTix logo.

## Your web address

Each venue can pick its own address, like yourvenue.indietix.net, under **Square Payment Settings → Your IndieTix web address** (or at signup), then **Save Address**. Its login page fills in the Client ID, and its terms and privacy pages show the venue's own details (entered under **Terms & Privacy Pages**).

## Public event pages

Under **Square Payment Settings**, below your web address, tick **Public event pages** and choose **Save Changes** to list your upcoming shows at yourvenue.indietix.net/events/. Each show gets its own page, and each showtime gets a page with the details Google uses to show events in search: date and time, your address, prices, sold out or cancelled, and a **Buy tickets** link to the show in your Square Online store (the **E-Commerce Site URL** setting; set it to your store's address first, or the pages have no Buy tickets link). Pages update when you add a movie or event, change showtimes or seats, or a showing sells out, and again every night. Past showings drop off a week after the show.

To keep one show off the public pages, open it on the **Showtimes** page and tick **Don't list publicly**. To have Google find the pages sooner, add yourvenue.indietix.net/events/sitemap.xml in Google Search Console. The sitemap gives each page the date it last changed, and yourvenue.indietix.net/robots.txt points search engines to it, so Google can tell which pages to look at again.

## API keys

Partners and kiosks can sell or look up tickets through IndieTix's public API with a key made under **API Keys**. Each key has its own permissions (for example only **Read box office reports**, for a reporting service) and can be limited to certain events; it's shown once when made, so store it safely. Revoke a key to stop it working.
