-- Adds email verification to the User table.
-- Safe to run once on an existing database. Existing users are marked as
-- verified so nobody gets locked out of an account they already use.

ALTER TABLE `User`
    ADD COLUMN Email_Verified TINYINT(1) NOT NULL DEFAULT 0,
    ADD COLUMN VerifyToken VARCHAR(255) NULL,
    ADD COLUMN VerifyExpires DATETIME NULL;

UPDATE `User` SET Email_Verified = 1;
