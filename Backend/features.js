// features.js – check-in, flight changes, price calendar, route map and admin flight tools.
// Registered from server.js with the helpers it needs, so this file stays focused on the features.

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
    const { pdb, authenticateToken, requireAdmin, HttpError, isAdmin, sameEmail, loadTickets, wrap } = deps;

    // Owner or admin may act on a booking; everyone else gets the same "not found".
    async function ownedBooking(db, bookingId, user, lock = false) {
        const [rows] = await db.query(
            `SELECT b.BookingID, b.FlightID, b.Booking_Status, b.Checked_In, b.TicketTypeID, p.Email AS PassengerEmail,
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
        const [ticket] = await loadTickets(pdb, [bookingId]);
        res.json({ message: 'You are checked in. Have a good flight!', booking: ticket });
    }));
}

module.exports = { registerFeatureRoutes, checkInWindow, CHECKIN_OPENS_HOURS, CHECKIN_CLOSES_MINUTES };
