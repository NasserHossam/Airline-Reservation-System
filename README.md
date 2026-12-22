# Airline Reservation System

A full-stack airline reservation system. Passengers can search flights, pick seats, pay, and get an e-ticket, while admins manage flights, bookings, and users. Built with a normalized MySQL database, a Node.js/Express REST API with JWT authentication, and a vanilla HTML/CSS/JavaScript frontend.

## Features

**Interface**
- Public landing page (`index.html`) with a flight search box and routes built from real upcoming flights
- One shared design system (`shared/theme.css`): light and dark mode (saved per browser), toast notifications instead of pop-ups, loading skeletons, a booking progress stepper, and a layout that works on phones
- Route cards show a real world map (Natural Earth land outlines, `img/world.svg`, built by `tools/make-world-map.js`) zoomed on the two airports with the flight path between them; new airports need a latitude/longitude entry in `AIRPORTS` in `index.html`
- Styled confirm dialogs instead of browser pop-ups

**Passengers**
- Sign up with **email verification**: a one-time link is emailed and the sign-up page waits, then logs you in automatically once you click it (the domain is checked for mail servers first, so typos like `gmial.com` are rejected)
- Log in and reset a forgotten password by email
- Welcome email after verification, plus a working **Contact Us** form that emails the site owner
- Search upcoming flights by origin, destination, and date (flights that already departed are hidden and cannot be booked)
- **Round trips and up to 6 passengers** in one booking; each traveller gets their own form (saved travellers can be reused)
- Realistic **aircraft cabin seat map** with live availability and multi-seat choice for every flight
- One payment for the whole trip; every ticket is booked together in a single transaction (if a seat was just taken, nothing is booked)
- **Boarding passes** with a signed QR code: shown on the ticket page, downloadable as **PDF**, printable, and attached to the confirmation email
- **Extras**: extra baggage (+10/20/30 kg) and a meal choice per traveller, priced from `Backend/extras.js` and added to the total
- **Online check-in** from 24 hours before departure until an hour before (`CHECKIN_OPENS_HOURS` changes the 24); the boarding pass shows a Checked in stamp
- **Change a booking** to another flight on the same route (same class and fare, same seat number when free) from My Bookings
- **Price calendar**: the search results show the fare for the 3 days either side of your date, click one to search it
- **Live seat map**: seats other travellers take grey out within seconds, without reloading
- **Route map** (`map/map.html`): every airport and route with upcoming flights on a world map, each route links to a prefilled search
- **Refund rules**: cancelling yourself refunds 100% more than 72h before departure, 75% from 24-72h, 50% from 2-24h and nothing under 2h (`Backend/refunds.js`); the cancel dialog shows the amount first. A flight cancelled by the airline refunds everyone in full
- **Seat upgrade**: move to a higher class on the same flight and pay only the difference
- **Waitlist**: a full flight can be joined from the search results; the person who has waited longest is emailed when a seat frees up
- **Loyalty tiers** (Bronze, Silver, Gold, Platinum): points are one per dollar spent on valid bookings, worked out from the bookings themselves, with a badge and progress bar on the profile and 3-8% off fares at higher tiers
- **Promo codes** created by an admin (percent, expiry date, usage limit), entered on the payment page; loyalty and promo discounts together never exceed 30%
- **Flight status page** (`status/status.html`): public, look up a flight number for gate, boarding time, delay and progress, plus a live board of the next departures
- **Email reminders** about 24 hours before departure, and an email when a flight is cancelled or its time changes
- Booking history for every traveller on the account, cancellation, and profile management with booking stats
- Booking confirmation email sent to the account holder via SMTP (optional)

**Admin**
- Role-protected admin panel
- Create, update, and delete flights (changing a flight's aircraft rebuilds its seat map, and is blocked once the flight has bookings)
- View all bookings and users
- Create and manage **promo codes** (Promo codes tab)
- Add a flight that **repeats daily or weekly** (up to 60 at once; dates that already have that flight are skipped)
- **Activity log** (Activity tab): which admin added, edited, cancelled or deleted what, and when
- Passenger list per flight (with extras and check-in status), **CSV export**, and a button that **cancels a whole flight**: its bookings are cancelled and refunded and the passengers are emailed. Moving a flight's time or marking it Delayed emails them too
- Dashboard charts: revenue over 30 days, bookings per route, seats sold on upcoming flights

**Security**
- JWT authentication with bcrypt password hashing
- Rate limiting on auth routes, `helmet` security headers, and input validation (`express-validator`)
- Ownership checks: users can only see, book for, and cancel their own passengers and bookings
- Seat row locking (`SELECT ... FOR UPDATE`) so a seat can never be double-booked, on a MySQL connection pool
- Prices are always read from the database, never trusted from the client
- Email verification tokens and reset tokens are stored hashed; server text is HTML-escaped on the frontend and in emails

## Tech Stack

| Layer | Technology |
|-------|------------|
| Database | MySQL |
| Backend | Node.js, Express, mysql2, JWT, bcrypt, Nodemailer |
| Frontend | HTML, CSS, JavaScript |

## Database Design

14 tables with primary keys, foreign keys, unique constraints, and indexes on frequently queried columns (user email, flight date, booking passenger):

`User`, `Passenger`, `Airport`, `Route`, `Aircraft`, `Seat`, `Flight_Status`, `Flight`, `Ticket_Type`, `Payment_Method`, `Booking`, `Payment`, `Flight_Seat`, `Booking_Seat`

Constraints enforce data integrity, for example `UNIQUE (Flight_Number, Flight_Date)` for flights and `UNIQUE (FlightID, SeatID)` so a seat can only exist once per flight.

- ERD: [`erd-mapping/erd.pdf`](erd-mapping/erd.pdf)
- Relational mapping: [`erd-mapping/mapping.pdf`](erd-mapping/mapping.pdf)
- Schema and sample data: [`Database/Project.sql`](Database/Project.sql)

### SQL Queries
[`Database/Queries.sql`](Database/Queries.sql) contains 9 queries, from basic flight search to multi-table joins and aggregations, such as:
- Flight search by route and date
- Passenger booking history with total spent and average booking amount
- Revenue analysis by route

## API Overview

| Area | Endpoints |
|------|-----------|
| Auth | `POST /api/signup`, `POST /api/login`, `POST /api/auth/verify-email`, `POST /api/auth/verification-status`, `POST /api/auth/resend-verification`, `POST /api/auth/forgot-password`, `POST /api/auth/reset-password` |
| Contact | `POST /api/contact` |
| Profile | `GET /api/profile/:userId`, `PUT /api/profile/update`, `PUT /api/profile/change-password`, `GET /api/profile/stats/:userId` |
| Flights | `GET /api/flights/search`, `GET /api/flights/prices` (price calendar), `GET /api/flights/:flightId/seats`, `GET /api/airports`, `GET /api/routes/map`, `GET /api/extras`, `GET /api/flight-status?flight=MS100`, `GET /api/flight-status/board` |
| Passengers | `POST /api/passengers/create`, `GET /api/passengers/mine`, `GET /api/passengers/by-email/:email` |
| Bookings | `POST /api/bookings/create-batch` (several tickets, one payment), `POST /api/bookings/create`, `POST /api/bookings/tickets`, `GET /api/bookings/mine`, `GET /api/bookings/:bookingId/boarding-pass` (PDF), `GET /api/bookings/passenger/:passengerId`, `PUT /api/bookings/:bookingId/cancel`, `PUT /api/bookings/:bookingId/check-in`, `GET /api/bookings/:bookingId/alternatives`, `PUT /api/bookings/:bookingId/change`, `GET /api/bookings/:bookingId/refund-quote`, `GET /api/bookings/:bookingId/upgrade-options`, `PUT /api/bookings/:bookingId/upgrade` |
| Perks | `GET /api/loyalty`, `POST /api/promo/validate`, `POST /api/waitlist`, `GET /api/waitlist/mine`, `DELETE /api/waitlist/:id` |
| Admin | `/api/admin/flights`, `/api/admin/lookups`, `/api/admin/bookings`, `/api/admin/users`, `/api/admin/analytics`, `GET /api/admin/flights/:flightId/passengers` (`?format=csv`), `POST /api/admin/flights/:flightId/cancel`, `GET /api/admin/activity`, `GET/POST /api/admin/promos`, `PUT /api/admin/promos/:id/toggle`, `DELETE /api/admin/promos/:id` |

## Project Structure

```
.
├── Backend/          # Express API (server.js, features.js, perks.js, activity.js, repeat.js, loyalty.js, refunds.js, extras.js, schema.js, mailer.js, boardingPass.js; tests in test/)
├── Database/         # Project.sql (schema + data), Queries.sql
├── erd-mapping/      # ERD and relational mapping
├── admin/            # Admin panel
├── Home/ Login/ Profile/ Passenger/ booking/ my-booking/ Payment/ ticket/ contact-us/ map/ status/   # Frontend pages
├── shared/           # config.js (API base URL), theme.css, ui.js
├── img/ tools/       # world map for the route cards and the script that generates it
├── index.html        # landing page
├── dev-server.js     # tiny static server for local development
├── start.bat / start.ps1  # start MySQL, the API and the website together (Windows)
└── Airline Reservation System Final.pdf   # Project report
```

## Getting Started

**Prerequisites:** Node.js 18+ and MySQL 8+

1. **Database:** import `Database/Project.sql` into MySQL (the queries file uses a database named `airlines_aid`).
   - Already have an older database? Run `Database/migration_email_verification.sql` once to add the email-verification columns (existing users are marked verified).
   - Newer features need a few extra columns (check-in, extras, airport positions). The API adds them by itself when it starts; `Database/migration_features.sql` has the same changes if you prefer to run them by hand.
   - The sample flights are dated in the past once time passes. Run `Database/refresh_demo_flights.sql` to move them forward (search and booking only accept flights that have not departed).
2. **Backend configuration:**
   ```
   cd Backend
   cp .env.example .env
   ```
   Edit `.env` with your database credentials, a long random `JWT_SECRET`, `PORT=3000`, and `FRONTEND_URL` (the address you serve the frontend from).
   To enable emails (verification, welcome, booking confirmation, password reset, contact form), fill in the `SMTP_*` variables (for Gmail, use an App Password). Contact messages go to `CONTACT_TO` (defaults to `SMTP_FROM`). If SMTP is left empty, the app still runs: emails are skipped and new accounts are verified automatically so nobody is locked out.
3. **Run the API:**
   ```
   npm install
   npm start
   ```
   The API runs on `http://localhost:3000`.
4. **Open the frontend:** serve the project folder with a static server on the exact address in `FRONTEND_URL` (for example `node dev-server.js` from the project root, which serves `http://127.0.0.1:5500` without caching, then use `http://127.0.0.1:5500`, not `localhost`, or CORS will block requests) and open `index.html` (the landing page). To use a different API address, edit `shared/config.js`.
5. **Open it on a phone (optional):** put the phone on the same Wi-Fi, set `FRONTEND_URL` to your PC's address (for example `http://192.168.1.9:5500`, see `ipconfig`), restart the API and open that address on the phone. Allow ports 3000 and 5500 in Windows Firewall if it cannot connect.
6. **Create an admin:** sign up normally, verify the email, then promote the account:
   ```sql
   UPDATE User SET Role = 'Admin' WHERE Email = 'you@example.com';
   ```

> The payment step is a **demo**: card details are checked in the browser only and no payment processor is contacted.

## One-click start (Windows)

After the setup above, double-click `start.bat` (or run `.\start.ps1`). It starts MySQL if needed, then the API and the website in minimised windows, and opens http://127.0.0.1:5500. Close a window to stop that server.

If MySQL is not installed as a Windows service, put the command that starts it in `start-mysql.local.ps1` next to the script (git ignores it).

## Tests

```
cd Backend
npm test
```

The tests cover pricing, seat double-booking, ownership, refunds, promo codes, upgrades, repeating flights and the activity log. They start the real API against a throw-away database named `<DB_NAME>_test`, rebuilt from `Database/Project.sql` on every run, and send no email. Your own data is not touched. MySQL must be running, and your database user needs rights on the test database (run once as root):

```sql
GRANT ALL PRIVILEGES ON `airlines\_aid\_test`.* TO 'your_db_user'@'localhost';
```

## Project Report
The full design and implementation report is in `Airline Reservation System Final.pdf`.

## Author
Nasser Hossam – [LinkedIn](https://www.linkedin.com/in/nasser-hossam)