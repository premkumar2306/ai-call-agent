-- Per-business switch: send a WhatsApp message after every call (off by default).
ALTER TABLE wa_business_settings ADD COLUMN every_call_whatsapp INTEGER NOT NULL DEFAULT 0;
