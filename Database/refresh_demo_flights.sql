-- Moves every sample flight forward so the earliest one departs 7 days from
-- today. Run it whenever the demo flights are in the past (search and booking
-- only accept flights that have not departed yet). Keeps the gaps between flights.
--
--   mysql -u root -p airlines_aid < Database/refresh_demo_flights.sql

SET @shift = DATEDIFF(CURDATE(), (SELECT MIN(Flight_Date) FROM Flight)) + 7;

UPDATE Flight
SET Flight_Date    = Flight_Date    + INTERVAL @shift DAY,
    Departure_Time = Departure_Time + INTERVAL @shift DAY,
    Arrival_Time   = Arrival_Time   + INTERVAL @shift DAY
WHERE @shift > 7;
