-- recorded_at becomes "best known time of the sound" for every firmware.
--
-- Firmware 1.1's clock drifts up to ~36 min a day, so the ingester now sets
-- recorded_at from boot time + uptime for it (mqtt-ingester/clock.ts) and keeps
-- the device's own stamp here. NULL means recorded_at IS the device's stamp:
-- firmware 1.2 and later, and every row stored before this migration.
--
-- Nullable with no default: a catalog change only, no table rewrite.
ALTER TABLE "readings" ADD COLUMN IF NOT EXISTS "device_recorded_at" TIMESTAMPTZ(3);
