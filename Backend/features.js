// features.js – check-in, flight changes, price calendar, route map and admin flight tools.
// Registered from server.js with the helpers it needs, so this file stays focused on the features.

const { refundQuote } = require('./refunds');
const { sendFlightChangeEmail, sendReminderEmail, sendWaitlistEmail, isEmailConfigured } = require('./mailer');

const CHECKIN_OPENS_HOURS = Number(process.env.CHECKIN_OPENS_HOURS) || 24;   // opens this long before departure
const CHECKIN_CLOSES_MINUTES = 60;                                            // closes this long before departure

/** When check-in opens and closes for a flight departing at `departure`. */
function checkInWindow(departure) {
    const dep = new Date(departure).getTime();
    return {
        opens: new Date(dep - CHECKIN_OPENS_HOURS * 3600 * 1000),
        closes: new Date(dep - CHECKIN_CLOSES_MINUTES * 60 * 1000)
    };
}

function registerFeatureRoutes(app, deps) {
    const { pdb, authenticateToken, requireAdmin, HttpError, isAdmin, sameEmail, loadTickets, wrap, logAdmin, logIfOnBehalf } = deps;

    // Owner or admin may act on a booking; everyone else gets the same "not found".
    async function ownedBooking(db, bookingId, user, lock = false) {
        const [rows] = await db.query(
            `SELECT b.BookingID, b.FlightID, b.Booking_Status, b.Checked_In, b.TicketTypeID, b.Total_Amount, p.Email AS PassengerEmail,
                    f.Departure_Time, f.RouteID, fs.Status_Name AS Flight_Status
             FROM Booking b
             INNER JOIN Passenger p ON b.PassengerID = p.PassengerID
             INNER JOIN Flight f ON b.FlightID = f.FlightID
             INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
             WHERE b.BookingID = ?${lock ? ' FOR UPDATE' : ''}`,
            [bookingId]
        );
        if (rows.length === 0 || (!isAdmin(user) && !sameEmail(rows[0].PassengerEmail, user.email))) {
            throw new HttpError(404, 'Booking not found');
        }
        return rows[0];
    }

    // What cancelling this booking now would refund (shown before the user confirms)
    app.get('/api/bookings/:bookingId/refund-quote', authenticateToken, wrap(async (req, res) => {
        const bookingId = parseInt(req.params.bookingId, 10);
        if (!Number.isInteger(bookingId)) throw new HttpError(400, 'Invalid booking ID');
        const b = await ownedBooking(pdb, bookingId, req.user);
        if (b.Booking_Status === 'Cancelled') throw new HttpError(400, 'Booking is already cancelled');
        res.json({ total: Number(b.Total_Amount), ...refundQuote(b.Departure_Time, b.Total_Amount) });
    }));

    // ==================== ONLINE CHECK-IN ====================
    app.put('/api/bookings/:bookingId/check-in', authenticateToken, wrap(async (req, res) => {
        const bookingId = parseInt(req.params.bookingId, 10);
        if (!Number.isInteger(bookingId)) throw new HttpError(400, 'Invalid booking ID');

        const b = await ownedBooking(pdb, bookingId, req.user);
        if (b.Booking_Status !== 'Confirmed') throw new HttpError(400, `A ${b.Booking_Status.toLowerCase()} booking cannot be checked in`);
        if (b.Flight_Status === 'Cancelled') throw new HttpError(400, 'This flight has been cancelled');
        if (b.Checked_In) throw new HttpError(400, 'You are already checked in');

        const { opens, closes } = checkInWindow(b.Departure_Time);
        const now = new Date();
        if (now < opens) {
            throw new HttpError(400, `Check-in opens ${opens.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}`);
        }
        if (now > closes) throw new HttpError(400, 'Check-in has closed for this flight');

        await pdb.query('UPDATE Booking SET Checked_In = 1, Checked_In_At = NOW() WHERE BookingID = ?', [bookingId]);
        await logIfOnBehalf(req, b.PassengerEmail, 'Booking checked in', `#${bookingId}`);
        const [ticket] = await loadTickets(pdb, [bookingId]);
        res.json({ message: 'You are checked in. Have a good flight!', booking: ticket });
    }));

    // ---------------------------------------------------------------------------
    // Change a booking to another flight on the same route (same class, same fare)
    // ---------------------------------------------------------------------------
    app.get('/api/bookings/:bookingId/alternatives', authenticateToken, wrap(async (req, res) => {
        const bookingId = parseInt(req.params.bookingId, 10);
        if (!Number.isInteger(bookingId)) throw new HttpError(400, 'Invalid booking ID');
        const b = await ownedBooking(pdb, bookingId, req.user);
        if (b.Booking_Status !== 'Confirmed') throw new HttpError(400, 'Only a confirmed booking can be changed');

        const [rows] = await pdb.query(
            `SELECT f.FlightID, f.Flight_Number, f.Flight_Date, f.Departure_Time, f.Arrival_Time,
                    (SELECT COUNT(*) FROM Seat s
                     WHERE s.AircraftID = f.AircraftID AND s.Seat_Class = tt.Type_Name
                       AND NOT EXISTS (SELECT 1 FROM Flight_Seat fl WHERE fl.FlightID = f.FlightID AND fl.SeatID = s.SeatID AND fl.Is_Booked = 1)
                    ) AS Free_Seats
             FROM Flight f
             INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
             INNER JOIN Ticket_Type tt ON tt.TicketTypeID = ?
             WHERE f.RouteID = ? AND f.FlightID <> ? AND fs.Status_Name = 'Scheduled' AND f.Departure_Time > NOW()
             HAVING Free_Seats > 0
             ORDER BY f.Departure_Time LIMIT 30`,
            [b.TicketTypeID, b.RouteID, b.FlightID]
        );
        res.json({ flights: rows });
    }));

    app.put('/api/bookings/:bookingId/change', authenticateToken, wrap(async (req, res) => {
        const bookingId = parseInt(req.params.bookingId, 10);
        const newFlightId = parseInt(req.body && req.body.flightId, 10);
        if (!Number.isInteger(bookingId) || !Number.isInteger(newFlightId)) throw new HttpError(400, 'Invalid booking or flight');

        let conn;
        try {
            conn = await pdb.getConnection();
            await conn.beginTransaction();
            const b = await ownedBooking(conn, bookingId, req.user, true);
            if (b.Booking_Status !== 'Confirmed') throw new HttpError(400, 'Only a confirmed booking can be changed');
            if (b.Checked_In) throw new HttpError(400, 'You are checked in. Cancel the booking instead of changing it.');
            if (new Date(b.Departure_Time) <= new Date()) throw new HttpError(400, 'This flight has already departed');
            if (newFlightId === b.FlightID) throw new HttpError(400, 'Pick a different flight');

            const [target] = await conn.query(
                `SELECT f.AircraftID, f.Departure_Time, f.RouteID, fs.Status_Name
                 FROM Flight f INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID WHERE f.FlightID = ?`, [newFlightId]);
            if (target.length === 0) throw new HttpError(404, 'Flight not found');
            if (target[0].RouteID !== b.RouteID) throw new HttpError(400, 'You can only move to a flight on the same route');
            if (target[0].Status_Name !== 'Scheduled' || new Date(target[0].Departure_Time) <= new Date()) {
                throw new HttpError(400, 'That flight is not open for booking');
            }

            const [cur] = await conn.query('SELECT bs.SeatID, s.Seat_Number, s.Seat_Class FROM Booking_Seat bs INNER JOIN Seat s ON bs.SeatID = s.SeatID WHERE bs.BookingID = ?', [bookingId]);
            if (cur.length === 0) throw new HttpError(400, 'This booking has no seat to move');

            // Same seat number if it is free on the new aircraft, otherwise the first free seat of the same class
            const [candidates] = await conn.query(
                `SELECT s.SeatID, s.Seat_Number FROM Seat s
                 WHERE s.AircraftID = ? AND s.Seat_Class = ?
                 ORDER BY (s.Seat_Number = ?) DESC, s.SeatID`, [target[0].AircraftID, cur[0].Seat_Class, cur[0].Seat_Number]);
            let chosen = null;
            for (const c of candidates) {
                await conn.query('INSERT IGNORE INTO Flight_Seat (FlightID, SeatID, Is_Booked) VALUES (?, ?, 0)', [newFlightId, c.SeatID]);
                const [lock] = await conn.query('SELECT Is_Booked FROM Flight_Seat WHERE FlightID = ? AND SeatID = ? FOR UPDATE', [newFlightId, c.SeatID]);
                if (!lock[0].Is_Booked) { chosen = c; break; }
            }
            if (!chosen) throw new HttpError(409, `No ${cur[0].Seat_Class} seats are left on that flight`);

            await conn.query('UPDATE Flight_Seat SET Is_Booked = 1 WHERE FlightID = ? AND SeatID = ?', [newFlightId, chosen.SeatID]);
            await conn.query('UPDATE Flight_Seat SET Is_Booked = 0 WHERE FlightID = ? AND SeatID = ?', [b.FlightID, cur[0].SeatID]);
            await conn.query('UPDATE Booking_Seat SET SeatID = ? WHERE BookingID = ?', [chosen.SeatID, bookingId]);
            await conn.query('UPDATE Booking SET FlightID = ?, Reminder_Sent = 0 WHERE BookingID = ?', [newFlightId, bookingId]);
            await conn.commit();

            const [ticket] = await loadTickets(pdb, [bookingId]);
            await logIfOnBehalf(req, b.PassengerEmail, 'Booking moved', `#${bookingId} to ${ticket.Flight_Number}, seat ${chosen.Seat_Number}`);
            if (app.locals.notifyWaitlist) app.locals.notifyWaitlist(b.FlightID);
            res.json({ message: `Moved to ${ticket.Flight_Number}, seat ${chosen.Seat_Number}.`, booking: ticket });
        } catch (err) {
            if (conn) await conn.rollback().catch(() => {});
            throw err;
        } finally {
            if (conn) conn.release();
        }
    }));

    // ---------------------------------------------------------------------------
    // Price calendar: cheapest fare per day for 7 days around the chosen date
    // ---------------------------------------------------------------------------
    app.get('/api/flights/prices', wrap(async (req, res) => {
        const { origin = '', destination = '', date = '', class: cls = '' } = req.query;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new HttpError(400, 'Date must be in YYYY-MM-DD format');
        const params = [date, date];
        let extra = '';
        if (String(origin).trim()) {
            extra += ' AND (orig.City LIKE ? OR orig.IATA_Code LIKE ? OR orig.Airport_Name LIKE ?)';
            params.push(...Array(3).fill(`%${String(origin).trim()}%`));
        }
        if (String(destination).trim()) {
            extra += ' AND (dest.City LIKE ? OR dest.IATA_Code LIKE ? OR dest.Airport_Name LIKE ?)';
            params.push(...Array(3).fill(`%${String(destination).trim()}%`));
        }
        if (String(cls).trim()) { extra += ' AND tt.Type_Name = ?'; params.push(String(cls).trim()); }

        const [rows] = await pdb.query(
            `SELECT DATE_FORMAT(f.Flight_Date, '%Y-%m-%d') AS Day, MIN(tt.Base_Fare) AS Fare, COUNT(DISTINCT f.FlightID) AS Flights
             FROM Flight f
             INNER JOIN Route r ON f.RouteID = r.RouteID
             INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
             INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
             INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
             CROSS JOIN Ticket_Type tt
             WHERE fs.Status_Name IN ('Scheduled', 'Boarding') AND f.Departure_Time > NOW()
               AND f.Flight_Date BETWEEN DATE_SUB(?, INTERVAL 3 DAY) AND DATE_ADD(?, INTERVAL 3 DAY)
               AND EXISTS (SELECT 1 FROM Seat st INNER JOIN Flight_Seat fls ON fls.SeatID = st.SeatID AND fls.FlightID = f.FlightID
                           WHERE st.AircraftID = f.AircraftID AND st.Seat_Class = tt.Type_Name AND fls.Is_Booked = 0)
               ${extra}
             GROUP BY Day`,
            params
        );
        const byDay = new Map(rows.map((r) => [r.Day, r]));
        const base = new Date(`${date}T00:00:00Z`);
        const days = [];
        for (let i = -3; i <= 3; i++) {
            const d = new Date(base.getTime() + i * 86400000).toISOString().slice(0, 10);
            const r = byDay.get(d);
            days.push({ date: d, fare: r ? Number(r.Fare) : null, flights: r ? r.Flights : 0 });
        }
        res.json({ days });
    }));

    // ---------------------------------------------------------------------------
    // Route map: every airport with a position and every route that has upcoming flights
    // ---------------------------------------------------------------------------
    app.get('/api/routes/map', wrap(async (req, res) => {
        const [routes] = await pdb.query(
            `SELECT orig.IATA_Code AS OriginCode, orig.City AS OriginCity, orig.Latitude AS OriginLat, orig.Longitude AS OriginLon,
                    dest.IATA_Code AS DestCode, dest.City AS DestCity, dest.Latitude AS DestLat, dest.Longitude AS DestLon,
                    COUNT(DISTINCT f.FlightID) AS Flights, MIN(f.Departure_Time) AS NextDeparture,
                    (SELECT MIN(Base_Fare) FROM Ticket_Type) AS FromFare
             FROM Flight f
             INNER JOIN Route r ON f.RouteID = r.RouteID
             INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
             INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
             INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
             WHERE fs.Status_Name IN ('Scheduled', 'Boarding') AND f.Departure_Time > NOW()
             GROUP BY orig.AirportID, dest.AirportID
             ORDER BY Flights DESC`
        );
        const [airports] = await pdb.query(
            'SELECT IATA_Code AS Code, City, Country, Airport_Name AS Name, Latitude AS Lat, Longitude AS Lon FROM Airport ORDER BY City'
        );
        res.json({ airports, routes });
    }));

    // ---------------------------------------------------------------------------
    // Seat upgrade: move to a higher class on the same flight and pay only the difference
    // ---------------------------------------------------------------------------
    async function upgradeContext(db, bookingId, user, lock) {
        const b = await ownedBooking(db, bookingId, user, lock);
        if (b.Booking_Status !== 'Confirmed') throw new HttpError(400, 'Only a confirmed booking can be upgraded');
        if (new Date(b.Departure_Time) <= new Date()) throw new HttpError(400, 'This flight has already departed');
        if (b.Flight_Status === 'Cancelled') throw new HttpError(400, 'This flight has been cancelled');
        const [[row]] = await db.query(
            `SELECT b.Discount_Amount, b.Total_Amount, f.AircraftID, tt.Base_Fare AS OldFare, tt.Type_Name AS OldClass
             FROM Booking b INNER JOIN Flight f ON b.FlightID = f.FlightID INNER JOIN Ticket_Type tt ON b.TicketTypeID = tt.TicketTypeID
             WHERE b.BookingID = ?`, [bookingId]);
        return { b, ...row };
    }

    // What the upgrade costs: the same discount percentage the booking got applies to the new fare
    function upgradePrice(ctx, newFare) {
        const oldFare = Number(ctx.OldFare);
        const pct = oldFare > 0 ? Number(ctx.Discount_Amount) / oldFare : 0;
        const newDiscount = Math.round(Number(newFare) * pct * 100) / 100;
        const diff = Math.round(((Number(newFare) - newDiscount) - (oldFare - Number(ctx.Discount_Amount))) * 100) / 100;
        return { newDiscount, diff };
    }

    app.get('/api/bookings/:bookingId/upgrade-options', authenticateToken, wrap(async (req, res) => {
        const bookingId = parseInt(req.params.bookingId, 10);
        if (!Number.isInteger(bookingId)) throw new HttpError(400, 'Invalid booking ID');
        const ctx = await upgradeContext(pdb, bookingId, req.user, false);
        const [classes] = await pdb.query(
            `SELECT tt.TicketTypeID, tt.Type_Name, tt.Base_Fare,
                    (SELECT COUNT(*) FROM Seat s WHERE s.AircraftID = ? AND s.Seat_Class = tt.Type_Name
                       AND NOT EXISTS (SELECT 1 FROM Flight_Seat fl WHERE fl.FlightID = ? AND fl.SeatID = s.SeatID AND fl.Is_Booked = 1)) AS Free_Seats
             FROM Ticket_Type tt WHERE tt.Base_Fare > ? ORDER BY tt.Base_Fare`,
            [ctx.AircraftID, ctx.b.FlightID, ctx.OldFare]
        );
        res.json({
            current: ctx.OldClass,
            options: classes.filter((c) => c.Free_Seats > 0).map((c) => ({
                ticketTypeId: c.TicketTypeID, className: c.Type_Name, freeSeats: c.Free_Seats,
                price: upgradePrice(ctx, c.Base_Fare).diff
            }))
        });
    }));

    app.put('/api/bookings/:bookingId/upgrade', authenticateToken, wrap(async (req, res) => {
        const bookingId = parseInt(req.params.bookingId, 10);
        const ticketTypeId = parseInt(req.body && req.body.ticketTypeId, 10);
        if (!Number.isInteger(bookingId) || !Number.isInteger(ticketTypeId)) throw new HttpError(400, 'Invalid booking or class');

        let conn;
        try {
            conn = await pdb.getConnection();
            await conn.beginTransaction();
            const ctx = await upgradeContext(conn, bookingId, req.user, true);
            const [[target]] = await conn.query('SELECT Type_Name, Base_Fare FROM Ticket_Type WHERE TicketTypeID = ?', [ticketTypeId]);
            if (!target) throw new HttpError(400, 'Unknown class');
            if (Number(target.Base_Fare) <= Number(ctx.OldFare)) throw new HttpError(400, 'Pick a higher class than your current one');

            const [cur] = await conn.query('SELECT SeatID FROM Booking_Seat WHERE BookingID = ?', [bookingId]);
            if (cur.length === 0) throw new HttpError(400, 'This booking has no seat to move');

            const [candidates] = await conn.query('SELECT SeatID, Seat_Number FROM Seat WHERE AircraftID = ? AND Seat_Class = ? ORDER BY SeatID', [ctx.AircraftID, target.Type_Name]);
            let chosen = null;
            for (const c of candidates) {
                await conn.query('INSERT IGNORE INTO Flight_Seat (FlightID, SeatID, Is_Booked) VALUES (?, ?, 0)', [ctx.b.FlightID, c.SeatID]);
                const [lock] = await conn.query('SELECT Is_Booked FROM Flight_Seat WHERE FlightID = ? AND SeatID = ? FOR UPDATE', [ctx.b.FlightID, c.SeatID]);
                if (!lock[0].Is_Booked) { chosen = c; break; }
            }
            if (!chosen) throw new HttpError(409, `No ${target.Type_Name} seats are left on this flight`);

            const { newDiscount, diff } = upgradePrice(ctx, target.Base_Fare);
            await conn.query('UPDATE Flight_Seat SET Is_Booked = 1 WHERE FlightID = ? AND SeatID = ?', [ctx.b.FlightID, chosen.SeatID]);
            await conn.query('UPDATE Flight_Seat SET Is_Booked = 0 WHERE FlightID = ? AND SeatID = ?', [ctx.b.FlightID, cur[0].SeatID]);
            await conn.query('UPDATE Booking_Seat SET SeatID = ? WHERE BookingID = ?', [chosen.SeatID, bookingId]);
            await conn.query(
                'UPDATE Booking SET TicketTypeID = ?, Total_Amount = Total_Amount + ?, Discount_Amount = ? WHERE BookingID = ?',
                [ticketTypeId, diff, newDiscount, bookingId]
            );
            // Demo payment: the difference is added to the booking's single payment record
            await conn.query('UPDATE Payment SET Amount = Amount + ? WHERE BookingID = ?', [diff, bookingId]);
            await conn.commit();

            const [ticket] = await loadTickets(pdb, [bookingId]);
            await logIfOnBehalf(req, ctx.b.PassengerEmail, 'Booking upgraded', `#${bookingId} to ${target.Type_Name}, seat ${chosen.Seat_Number}`);
            if (app.locals.notifyWaitlist) app.locals.notifyWaitlist(ctx.b.FlightID);
            res.json({ message: `Upgraded to ${target.Type_Name}, seat ${chosen.Seat_Number}. $${diff.toFixed(2)} charged.`, booking: ticket });
        } catch (err) {
            if (conn) await conn.rollback().catch(() => {});
            throw err;
        } finally {
            if (conn) conn.release();
        }
    }));

    // ---------------------------------------------------------------------------
    // Waitlist: join when a class is full, get an email when a seat frees up
    // ---------------------------------------------------------------------------
    const FREE_SEATS_SQL = `(SELECT COUNT(*) FROM Seat s WHERE s.AircraftID = f.AircraftID AND s.Seat_Class = tt.Type_Name
        AND NOT EXISTS (SELECT 1 FROM Flight_Seat fl WHERE fl.FlightID = f.FlightID AND fl.SeatID = s.SeatID AND fl.Is_Booked = 1))`;

    app.post('/api/waitlist', authenticateToken, wrap(async (req, res) => {
        const flightId = parseInt(req.body && req.body.flightId, 10);
        const ticketTypeId = parseInt(req.body && req.body.ticketTypeId, 10);
        if (!Number.isInteger(flightId) || !Number.isInteger(ticketTypeId)) throw new HttpError(400, 'Invalid flight or class');
        const [rows] = await pdb.query(
            `SELECT f.FlightID, f.Departure_Time, fs.Status_Name, ${FREE_SEATS_SQL} AS Free_Seats
             FROM Flight f INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
             INNER JOIN Ticket_Type tt ON tt.TicketTypeID = ? WHERE f.FlightID = ?`, [ticketTypeId, flightId]);
        if (rows.length === 0) throw new HttpError(404, 'Flight not found');
        const f = rows[0];
        if (f.Status_Name !== 'Scheduled' || new Date(f.Departure_Time) <= new Date()) throw new HttpError(400, 'This flight is not open for booking');
        if (f.Free_Seats > 0) throw new HttpError(400, 'There are seats available in that class, so you can book it now');
        try {
            await pdb.query('INSERT INTO Waitlist (Email, FlightID, TicketTypeID) VALUES (?, ?, ?)', [req.user.email, flightId, ticketTypeId]);
        } catch (err) {
            if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'You are already on the waitlist for this flight');
            throw err;
        }
        res.status(201).json({ message: 'You are on the waitlist. We will email you if a seat becomes free.' });
    }));

    app.get('/api/waitlist/mine', authenticateToken, wrap(async (req, res) => {
        const [rows] = await pdb.query(
            `SELECT w.WaitlistID, w.Notified_At, f.Flight_Number, f.Flight_Date, f.Departure_Time, tt.Type_Name,
                    orig.IATA_Code AS Origin, dest.IATA_Code AS Destination, orig.City AS OriginCity, dest.City AS DestCity,
                    ${FREE_SEATS_SQL} AS Free_Seats
             FROM Waitlist w
             INNER JOIN Flight f ON w.FlightID = f.FlightID
             INNER JOIN Ticket_Type tt ON w.TicketTypeID = tt.TicketTypeID
             INNER JOIN Route r ON f.RouteID = r.RouteID
             INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
             INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
             WHERE w.Email = ? AND f.Departure_Time > NOW() ORDER BY f.Departure_Time`, [req.user.email]);
        res.json({ waitlist: rows });
    }));

    app.delete('/api/waitlist/:id', authenticateToken, wrap(async (req, res) => {
        const [r] = await pdb.query('DELETE FROM Waitlist WHERE WaitlistID = ? AND Email = ?', [parseInt(req.params.id, 10), req.user.email]);
        if (r.affectedRows === 0) throw new HttpError(404, 'Not on your waitlist');
        res.json({ message: 'Removed from the waitlist' });
    }));

    /** After seats were freed on a flight: email the people who have waited longest, one per free seat. Never throws. */
    app.locals.notifyWaitlist = async (flightId) => {
        try {
            const [classes] = await pdb.query(
                `SELECT tt.TicketTypeID, ${FREE_SEATS_SQL} AS Free_Seats
                 FROM Flight f INNER JOIN Ticket_Type tt ON tt.TicketTypeID IN (SELECT DISTINCT TicketTypeID FROM Waitlist WHERE FlightID = f.FlightID)
                 WHERE f.FlightID = ?`, [flightId]);
            for (const c of classes) {
                if (c.Free_Seats < 1) continue;
                const [waiting] = await pdb.query(
                    `SELECT w.WaitlistID, w.Email, f.Flight_Number, f.Departure_Time, DATE_FORMAT(f.Flight_Date, '%Y-%m-%d') AS Day,
                            tt.Type_Name, orig.IATA_Code AS Origin, dest.IATA_Code AS Destination, orig.City AS OriginCity, dest.City AS DestCity
                     FROM Waitlist w INNER JOIN Flight f ON w.FlightID = f.FlightID
                     INNER JOIN Ticket_Type tt ON w.TicketTypeID = tt.TicketTypeID
                     INNER JOIN Route r ON f.RouteID = r.RouteID
                     INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
                     INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
                     WHERE w.FlightID = ? AND w.TicketTypeID = ? AND w.Notified_At IS NULL AND f.Departure_Time > NOW()
                     ORDER BY w.Created_At LIMIT ?`, [flightId, c.TicketTypeID, Number(c.Free_Seats)]);
                for (const w of waiting) {
                    const url = `${process.env.FRONTEND_URL || ''}/booking/booking.html?origin=${encodeURIComponent(w.OriginCity)}&destination=${encodeURIComponent(w.DestCity)}&date=${w.Day}&class=${encodeURIComponent(w.Type_Name)}`;
                    await pdb.query('UPDATE Waitlist SET Notified_At = NOW() WHERE WaitlistID = ?', [w.WaitlistID]);
                    await sendWaitlistEmail(w, w.Email, url);
                }
            }
        } catch (err) {
            console.error('Waitlist notification failed:', err.message);
        }
    };

    // ---------------------------------------------------------------------------
    // Public flight status: look up a flight by number, or see the next departures
    // ---------------------------------------------------------------------------
    const STATUS_SELECT = `SELECT f.Flight_Number, DATE_FORMAT(f.Flight_Date, '%Y-%m-%d') AS Flight_Date, f.Departure_Time, f.Arrival_Time,
            f.Gate_Number, fs.Status_Name AS Status,
            orig.IATA_Code AS Origin, orig.City AS OriginCity, dest.IATA_Code AS Destination, dest.City AS DestCity
        FROM Flight f
        INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
        INNER JOIN Route r ON f.RouteID = r.RouteID
        INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
        INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID`;

    // Boarding opens 45 minutes before departure (the same time printed on the boarding pass)
    const withBoarding = (rows) => rows.map((r) => ({ ...r, Boarding_Time: new Date(new Date(r.Departure_Time).getTime() - 45 * 60000) }));

    app.get('/api/flight-status', wrap(async (req, res) => {
        const number = String(req.query.flight || '').trim().toUpperCase();
        if (!/^[A-Z0-9]{2,8}$/.test(number)) throw new HttpError(400, 'Enter a flight number like MS100');
        // Flights from yesterday onwards: people check on flights that just left or landed too
        const [rows] = await pdb.query(
            `${STATUS_SELECT} WHERE UPPER(f.Flight_Number) = ? AND f.Arrival_Time > DATE_SUB(NOW(), INTERVAL 1 DAY)
             ORDER BY f.Departure_Time LIMIT 10`, [number]);
        res.json({ flights: withBoarding(rows) });
    }));

    app.get('/api/flight-status/board', wrap(async (req, res) => {
        const [rows] = await pdb.query(
            `${STATUS_SELECT} WHERE f.Departure_Time > DATE_SUB(NOW(), INTERVAL 3 HOUR) ORDER BY f.Departure_Time LIMIT 12`);
        res.json({ flights: withBoarding(rows) });
    }));

    // ---------------------------------------------------------------------------
    // Flights: cancel everything on a flight, tell the passengers
    // ---------------------------------------------------------------------------

    /** Cancels every open booking of a flight, frees the seats, marks the payments refunded. Returns the booking IDs. */
    async function cancelBookingsOfFlight(flightId) {
        let conn;
        try {
            conn = await pdb.getConnection();
            await conn.beginTransaction();
            const [rows] = await conn.query(
                "SELECT BookingID FROM Booking WHERE FlightID = ? AND Booking_Status IN ('Confirmed','Pending') FOR UPDATE",
                [flightId]
            );
            const ids = rows.map((r) => r.BookingID);
            if (ids.length) {
                await conn.query("UPDATE Booking SET Booking_Status = 'Cancelled', Refund_Amount = Total_Amount WHERE BookingID IN (?)", [ids]);
                await conn.query("UPDATE Payment SET Payment_Status = 'Refunded' WHERE BookingID IN (?)", [ids]);
                await conn.query(
                    'UPDATE Flight_Seat SET Is_Booked = 0 WHERE FlightID = ? AND SeatID IN (SELECT SeatID FROM Booking_Seat WHERE BookingID IN (?))',
                    [flightId, ids]
                );
            }
            await conn.commit();
            return ids;
        } catch (err) {
            if (conn) await conn.rollback().catch(() => {});
            throw err;
        } finally {
            if (conn) conn.release();
        }
    }

    /** Emails each account (one mail per account, listing all its tickets) about a change. Never throws. */
    async function notifyPassengers(bookingIds, change, details) {
        try {
            if (!bookingIds.length) return 0;
            const tickets = await loadTickets(pdb, bookingIds);
            const byEmail = new Map();
            tickets.forEach((t) => {
                const key = String(t.Email || '').toLowerCase();
                if (!key) return;
                if (!byEmail.has(key)) byEmail.set(key, []);
                byEmail.get(key).push(t);
            });
            let sent = 0;
            for (const [email, list] of byEmail) {
                if (await sendFlightChangeEmail(list, email, change, details)) sent++;
            }
            return sent;
        } catch (err) {
            console.error('Could not notify passengers:', err.message);
            return 0;
        }
    }

    /**
     * Called by the admin "edit flight" route after a successful save.
     * Cancelling the flight cancels its bookings; a new time or a delay notifies the passengers.
     */
    app.locals.afterFlightUpdate = async ({ flightId, oldDeparture, newDeparture, oldStatus, newStatus }) => {
        if (newStatus === 'Cancelled' && oldStatus !== 'Cancelled') {
            const ids = await cancelBookingsOfFlight(flightId);
            notifyPassengers(ids, 'cancelled');
            return { cancelled: ids.length };
        }
        const moved = Math.abs(new Date(newDeparture) - new Date(oldDeparture)) >= 60 * 1000;
        const delayed = newStatus === 'Delayed' && oldStatus !== 'Delayed';
        if ((moved || delayed) && newStatus !== 'Cancelled') {
            const [rows] = await pdb.query("SELECT BookingID FROM Booking WHERE FlightID = ? AND Booking_Status = 'Confirmed'", [flightId]);
            // Reminders are sent relative to the new time, so allow one again
            await pdb.query("UPDATE Booking SET Reminder_Sent = 0 WHERE FlightID = ? AND Booking_Status = 'Confirmed'", [flightId]);
            notifyPassengers(rows.map((r) => r.BookingID), 'rescheduled', { oldDeparture, newDeparture });
            return { notified: rows.length };
        }
        return {};
    };

    // ---------------------------------------------------------------------------
    // Admin: who is on this flight, as JSON or CSV; cancel the whole flight
    // ---------------------------------------------------------------------------
    async function flightManifest(flightId) {
        const [rows] = await pdb.query(
            `SELECT b.BookingID, b.Booking_Status, b.Checked_In, b.Baggage_Kg, b.Meal, b.Total_Amount,
                    p.Fname, p.Lname, p.Email, p.Phone, p.Passport_Number, p.Nationality,
                    s.Seat_Number, tt.Type_Name
             FROM Booking b
             INNER JOIN Passenger p ON b.PassengerID = p.PassengerID
             INNER JOIN Ticket_Type tt ON b.TicketTypeID = tt.TicketTypeID
             LEFT JOIN Booking_Seat bs ON b.BookingID = bs.BookingID
             LEFT JOIN Seat s ON bs.SeatID = s.SeatID
             WHERE b.FlightID = ?
             ORDER BY FIELD(b.Booking_Status, 'Confirmed', 'Pending', 'Completed', 'Cancelled'), s.Seat_Number, b.BookingID`,
            [flightId]
        );
        return rows;
    }

    // A cell that starts with = + - @ can run as a formula when the CSV is opened in Excel, so defuse it.
    const csvCell = (v) => {
        let s = String(v ?? '');
        if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    app.get('/api/admin/flights/:flightId/passengers', authenticateToken, requireAdmin, wrap(async (req, res) => {
        const flightId = parseInt(req.params.flightId, 10);
        if (!Number.isInteger(flightId)) throw new HttpError(400, 'Invalid flight ID');
        const [flight] = await pdb.query(
            `SELECT f.Flight_Number, f.Flight_Date, f.Departure_Time, orig.IATA_Code AS Origin, dest.IATA_Code AS Destination
             FROM Flight f INNER JOIN Route r ON f.RouteID = r.RouteID
             INNER JOIN Airport orig ON r.Origin_AirportID = orig.AirportID
             INNER JOIN Airport dest ON r.Destination_AirportID = dest.AirportID
             WHERE f.FlightID = ?`, [flightId]);
        if (flight.length === 0) throw new HttpError(404, 'Flight not found');
        const rows = await flightManifest(flightId);

        if (req.query.format === 'csv') {
            const head = ['Booking', 'Status', 'Seat', 'Class', 'First name', 'Last name', 'Passport', 'Nationality', 'Email', 'Phone', 'Checked in', 'Extra baggage (kg)', 'Meal', 'Amount'];
            const lines = [head.join(',')].concat(rows.map((r) => [
                r.BookingID, r.Booking_Status, r.Seat_Number, r.Type_Name, r.Fname, r.Lname, r.Passport_Number, r.Nationality,
                r.Email, r.Phone, r.Checked_In ? 'Yes' : 'No', r.Baggage_Kg, r.Meal, Number(r.Total_Amount).toFixed(2)
            ].map(csvCell).join(',')));
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="passengers-${flight[0].Flight_Number}.csv"`);
            return res.send('\ufeff' + lines.join('\r\n') + '\r\n');
        }
        res.json({ flight: flight[0], passengers: rows });
    }));

    app.post('/api/admin/flights/:flightId/cancel', authenticateToken, requireAdmin, wrap(async (req, res) => {
        const flightId = parseInt(req.params.flightId, 10);
        if (!Number.isInteger(flightId)) throw new HttpError(400, 'Invalid flight ID');
        const [[status]] = await pdb.query("SELECT FlightStatusID FROM Flight_Status WHERE Status_Name = 'Cancelled'");
        if (!status) throw new HttpError(500, 'The "Cancelled" flight status is missing');
        const [result] = await pdb.query('UPDATE Flight SET FlightStatusID = ? WHERE FlightID = ?', [status.FlightStatusID, flightId]);
        if (result.affectedRows === 0) throw new HttpError(404, 'Flight not found');
        const ids = await cancelBookingsOfFlight(flightId);
        notifyPassengers(ids, 'cancelled');
        const [[flight]] = await pdb.query("SELECT Flight_Number, DATE_FORMAT(Flight_Date, '%Y-%m-%d') AS day FROM Flight WHERE FlightID = ?", [flightId]);
        await logAdmin(req, 'Flight cancelled', `${flight.Flight_Number} on ${flight.day}, ${ids.length} booking(s) cancelled`);
        res.json({ message: ids.length ? `Flight cancelled. ${ids.length} booking(s) cancelled and passengers notified.` : 'Flight cancelled. It had no bookings.', cancelledBookings: ids.length });
    }));

    // ---------------------------------------------------------------------------
    // Trip reminders: about 24 hours before departure, once per booking
    // ---------------------------------------------------------------------------
    async function sendDueReminders() {
        if (!isEmailConfigured()) return;
        const [due] = await pdb.query(
            `SELECT b.BookingID, p.Email
             FROM Booking b
             INNER JOIN Passenger p ON b.PassengerID = p.PassengerID
             INNER JOIN Flight f ON b.FlightID = f.FlightID
             INNER JOIN Flight_Status fs ON f.FlightStatusID = fs.FlightStatusID
             WHERE b.Booking_Status = 'Confirmed' AND b.Reminder_Sent = 0 AND fs.Status_Name <> 'Cancelled'
               AND f.Departure_Time > NOW() AND f.Departure_Time <= DATE_ADD(NOW(), INTERVAL ? HOUR)`,
            [CHECKIN_OPENS_HOURS]
        );
        const byEmail = new Map();
        due.forEach((r) => {
            const key = String(r.Email || '').toLowerCase();
            if (!key) return;
            if (!byEmail.has(key)) byEmail.set(key, []);
            byEmail.get(key).push(r.BookingID);
        });
        for (const [email, ids] of byEmail) {
            const tickets = await loadTickets(pdb, ids);
            const url = `${process.env.FRONTEND_URL || ''}/ticket/ticket.html?ids=${ids.join(',')}`;
            if (await sendReminderEmail(tickets, email, url)) {
                await pdb.query('UPDATE Booking SET Reminder_Sent = 1 WHERE BookingID IN (?)', [ids]);
            }
        }
    }
    app.locals.startReminderJob = () => {
        const run = () => sendDueReminders().catch((e) => console.error('Reminder job failed:', e.message));
        setTimeout(run, 20 * 1000);                 // shortly after start-up, then every 15 minutes
        setInterval(run, 15 * 60 * 1000).unref();
    };
    app.locals.sendDueReminders = sendDueReminders;
}

module.exports = { registerFeatureRoutes, checkInWindow, CHECKIN_OPENS_HOURS, CHECKIN_CLOSES_MINUTES };
