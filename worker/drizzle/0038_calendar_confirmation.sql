-- Booking confirmation with an "add to calendar" link on WhatsApp, per business.
-- 0 (default) = the confirmation that goes out today.
ALTER TABLE wa_business_settings ADD COLUMN calendar_confirmation INTEGER NOT NULL DEFAULT 0;
