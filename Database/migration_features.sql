-- Columns needed by check-in, extras (baggage / meal), reminders and the route map.
--
-- You normally do NOT need to run this file: the API adds any missing column by itself
-- when it starts (Backend/schema.js). It is here for people who prefer to run SQL by hand.
-- Run it once; MySQL has no "ADD COLUMN IF NOT EXISTS", so a second run reports duplicate columns.

ALTER TABLE Booking
    ADD COLUMN Checked_In     TINYINT(1)    NOT NULL DEFAULT 0,
    ADD COLUMN Checked_In_At  DATETIME      NULL,
    ADD COLUMN Baggage_Kg     INT           NOT NULL DEFAULT 0,
    ADD COLUMN Meal           VARCHAR(20)   NOT NULL DEFAULT 'Standard',
    ADD COLUMN Extras_Amount  DECIMAL(10,2) NOT NULL DEFAULT 0,
    ADD COLUMN Reminder_Sent  TINYINT(1)    NOT NULL DEFAULT 0;

ALTER TABLE Airport
    ADD COLUMN Latitude  DECIMAL(9,6) NULL,
    ADD COLUMN Longitude DECIMAL(9,6) NULL;

-- Positions for the sample airports (the API fills many more on start)
UPDATE Airport SET Latitude = 30.1219,  Longitude = 31.4056  WHERE IATA_Code = 'CAI';
UPDATE Airport SET Latitude = 30.9177,  Longitude = 29.6964  WHERE IATA_Code = 'HBE';
UPDATE Airport SET Latitude = 25.2532,  Longitude = 55.3657  WHERE IATA_Code = 'DXB';
UPDATE Airport SET Latitude = 21.6796,  Longitude = 39.1565  WHERE IATA_Code = 'JED';
UPDATE Airport SET Latitude = 51.4700,  Longitude = -0.4543  WHERE IATA_Code = 'LHR';
UPDATE Airport SET Latitude = 40.6413,  Longitude = -73.7781 WHERE IATA_Code = 'JFK';
UPDATE Airport SET Latitude = 49.0097,  Longitude = 2.5479   WHERE IATA_Code = 'CDG';

-- Promo codes, loyalty discounts, refunds, waitlist (also added automatically by the API)
ALTER TABLE Booking
    ADD COLUMN Discount_Amount DECIMAL(10,2) NOT NULL DEFAULT 0,
    ADD COLUMN Promo_Code      VARCHAR(30)    NULL,
    ADD COLUMN Refund_Amount   DECIMAL(10,2)  NULL;

CREATE TABLE IF NOT EXISTS Promo_Code (
    PromoID     INT AUTO_INCREMENT PRIMARY KEY,
    Code        VARCHAR(30) NOT NULL UNIQUE,
    Percent_Off INT NOT NULL,
    Expires_At  DATE NULL,
    Max_Uses    INT NULL,
    Used_Count  INT NOT NULL DEFAULT 0,
    Active      TINYINT(1) NOT NULL DEFAULT 1,
    Created_At  DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS Waitlist (
    WaitlistID   INT AUTO_INCREMENT PRIMARY KEY,
    Email        VARCHAR(100) NOT NULL,
    FlightID     INT NOT NULL,
    TicketTypeID INT NOT NULL,
    Created_At   DATETIME DEFAULT CURRENT_TIMESTAMP,
    Notified_At  DATETIME NULL,
    UNIQUE KEY uq_waitlist (Email, FlightID, TicketTypeID)
);

CREATE TABLE IF NOT EXISTS Admin_Log (
    LogID       INT AUTO_INCREMENT PRIMARY KEY,
    Admin_Email VARCHAR(100) NOT NULL,
    Action      VARCHAR(40) NOT NULL,
    Details     VARCHAR(500) NOT NULL,
    Created_At  DATETIME DEFAULT CURRENT_TIMESTAMP
);
