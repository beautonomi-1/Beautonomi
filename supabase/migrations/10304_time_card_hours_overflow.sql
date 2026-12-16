-- A shift left open for more than 999.99 hours (about 42 days) could not be
-- closed: the hours column is NUMERIC(5,2) and the clock-out trigger wrote
-- the full span, so the update failed and the person stayed clocked in.
-- Close the shift anyway. Leave hours empty when the span is negative or
-- does not fit, so pay is not given a made-up total. Recalculate when the
-- clock times change. A notes-only edit keeps a total that was already stored.

CREATE OR REPLACE FUNCTION public.calculate_time_card_hours()
RETURNS TRIGGER AS $$
DECLARE
  span numeric;
BEGIN
  IF NEW.clock_out_time IS NULL THEN
    NEW.total_hours := NULL;
    RETURN NEW;
  END IF;
  IF NEW.clock_in_time IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.total_hours IS NOT NULL
     AND OLD.clock_in_time IS NOT DISTINCT FROM NEW.clock_in_time
     AND OLD.clock_out_time IS NOT DISTINCT FROM NEW.clock_out_time THEN
    RETURN NEW;
  END IF;
  span := EXTRACT(EPOCH FROM (NEW.clock_out_time - NEW.clock_in_time)) / 3600.0;
  IF span IS NULL OR span < 0 OR span > 999.99 THEN
    NEW.total_hours := NULL;
  ELSE
    NEW.total_hours := round(span, 2);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
