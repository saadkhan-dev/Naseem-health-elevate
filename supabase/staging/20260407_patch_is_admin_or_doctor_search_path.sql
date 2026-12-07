-- Staging-only review patch (DO NOT run against production)
-- Target: public.is_admin_or_doctor()
-- Purpose: add missing fixed search_path to match other SECURITY DEFINER functions in the production schema dump.
-- Source audit: local production public schema dump (is_admin_or_doctor, lines 958-967; missing SET search_path)

BEGIN;

ALTER FUNCTION public.is_admin_or_doctor()
SET search_path TO 'public';

-- Post-apply verification (run manually in staging after review/apply):
-- SELECT
--   n.nspname AS schema,
--   p.proname AS function_name,
--   p.prosecdef AS security_definer,
--   p.provolatile AS volatility, -- 's' = STABLE
--   p.proconfig AS config         -- should include "search_path=public"
-- FROM pg_proc p
-- JOIN pg_namespace n ON n.oid = p.pronamespace
-- WHERE n.nspname = 'public'
--   AND p.proname = 'is_admin_or_doctor'
--   AND pg_get_function_identity_arguments(p.oid) = '';

COMMIT;
