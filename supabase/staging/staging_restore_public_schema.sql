--
-- PostgreSQL database dump
--

\restrict 5gfnlVVGbYxhFOrX7qbHe9bZYkAOdKzP9EwfCeK6cMPizwQrRp9mfrepIemNFaD

-- Dumped from database version 17.6
-- Dumped by pg_dump version 17.12

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
-- Staging restore: ensure extensions schema is resolvable (e.g. extensions.gist_date_ops)
SELECT pg_catalog.set_config('search_path', 'public, extensions', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--



--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA public IS 'standard public schema';


--
-- Name: analytics_event_allowed(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.analytics_event_allowed(p_name text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    AS $$
  select p_name in (
    'page_view',
    'booking_started',
    'booking_completed',
    'booking_abandoned',
    'login',
    'signup',
    'appointment_created',
    'payment_submitted',
    'video_joined',
    'video_ended',
    'product_view',
    'order_placed'
  );
$$;


--
-- Name: analytics_user_class(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.analytics_user_class(OUT user_type text, OUT user_role text, OUT user_id uuid) RETURNS record
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  user_id := auth.uid();
  if user_id is null then
    user_type := 'guest';
    user_role := 'guest';
    return;
  end if;
  select coalesce(role, 'patient'),
         case coalesce(role, 'patient')
           when 'admin' then 'staff'
           when 'doctor' then 'staff'
           else 'patient'
         end
  into user_role, user_type
  from public.profiles where id = user_id;
  if user_role is null then
    user_type := 'patient';
    user_role := 'patient';
  end if;
end;
$$;


--
-- Name: booked_slots(date); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.booked_slots(p_date date) RETURNS TABLE(slot text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  select to_char(a.time, 'HH24:MI') as slot
  from appointments a
  where a.date = p_date
    and a.status not in ('cancelled', 'rejected')
  order by a.time;
$$;


--
-- Name: booked_slots_with_duration(date); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.booked_slots_with_duration(p_date date) RETURNS TABLE(slot text, duration_minutes integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  select to_char(a.time, 'HH24:MI') as slot, coalesce(s.duration_minutes, 0) as duration_minutes
  from appointments a
  join services s on s.id = a.service_id
  where a.date = p_date
    and a.time is not null
    and a.status not in ('cancelled', 'rejected', 'no_show')
  order by a.time;
$$;


--
-- Name: consultation_ensure_for_appointment(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.consultation_ensure_for_appointment() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_conversation_id uuid;
  v_doctor_id uuid;
BEGIN
  IF new.patient_id IS NULL THEN
    RETURN new;
  END IF;

  SELECT id INTO v_conversation_id
  FROM public.consultation_conversations
  WHERE appointment_id = new.id;

  IF v_conversation_id IS NULL THEN
    INSERT INTO public.consultation_conversations (appointment_id, status, started_at)
    VALUES (new.id, 'active', now())
    RETURNING id INTO v_conversation_id;

    INSERT INTO public.consultation_events
      (conversation_id, actor_id, actor_role, event_type, metadata)
    VALUES (v_conversation_id, null, 'system',
            'conversation_created', jsonb_build_object('source', 'appointment'));
  END IF;

  INSERT INTO public.consultation_participants (conversation_id, user_id, role)
  VALUES (v_conversation_id, new.patient_id, 'patient')
  ON CONFLICT (conversation_id, user_id) DO NOTHING;

  -- Prefer the configured doctor from doctor_profile (single source of truth)
  SELECT dp.user_id INTO v_doctor_id
  FROM public.doctor_profile dp
  WHERE dp.id = 1 AND dp.user_id IS NOT NULL;

  -- Fallback: pick the first doctor or admin profile (legacy heuristic)
  IF v_doctor_id IS NULL THEN
    SELECT id INTO v_doctor_id
    FROM public.profiles
    WHERE role IN ('doctor', 'admin')
    ORDER BY (CASE WHEN role = 'doctor' THEN 0 ELSE 1 END), created_at
    LIMIT 1;
  END IF;

  IF v_doctor_id IS NOT NULL THEN
    INSERT INTO public.consultation_participants (conversation_id, user_id, role)
    VALUES (v_conversation_id, v_doctor_id, 'doctor')
    ON CONFLICT (conversation_id, user_id) DO NOTHING;
  END IF;

  RETURN new;
END;
$$;


--
-- Name: consultation_history_for_staff(text, text, date, date, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.consultation_history_for_staff(p_search text DEFAULT NULL::text, p_status text DEFAULT NULL::text, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date, p_has_attachments boolean DEFAULT NULL::boolean) RETURNS TABLE(conversation_id uuid, appointment_id uuid, appointment_no text, status text, started_at timestamp with time zone, ended_at timestamp with time zone, last_message_at timestamp with time zone, appointment_date date, appointment_time time without time zone, service_name text, is_video boolean, vc_no text, video_status text, patient_name text, patient_phone text, patient_email text, unread_count bigint, last_body text, last_sender_role text, has_attachments boolean, message_count bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  if public.is_admin() = false then
    raise exception 'forbidden';
  end if;

  return query
  with base as (
    select
      c.id as conversation_id,
      c.appointment_id,
      a.appointment_no,
      c.status,
      c.started_at,
      c.ended_at,
      c.last_message_at,
      a.date as appointment_date,
      a.time as appointment_time,
      s.name as service_name,
      (s.name is not null and lower(s.name) like '%video consultation%') as is_video,
      vs.vc_no,
      vs.status as video_status,
      pr.full_name as patient_name,
      pr.phone as patient_phone,
      a.patient_email as patient_email,
      c.id as cid
    from public.consultation_conversations c
    join public.appointments a on a.id = c.appointment_id
    left join public.services s on s.id = a.service_id
    left join public.profiles pr on pr.id = a.patient_id
    left join lateral (
      select v.vc_no, v.status
      from public.video_sessions v
      where v.appointment_id = a.id
      order by v.created_at desc
      limit 1
    ) vs on true
    where (p_search is null or p_search = ''
        or pr.full_name ilike '%' || p_search || '%'
        or pr.phone ilike '%' || p_search || '%'
        or a.patient_email ilike '%' || p_search || '%'
        or a.appointment_no ilike '%' || p_search || '%'
        or s.name ilike '%' || p_search || '%')
      and (p_status is null or c.status = p_status)
      and (p_from is null or a.date >= p_from)
      and (p_to is null or a.date <= p_to)
  )
  select
    b.conversation_id,
    b.appointment_id,
    b.appointment_no,
    b.status,
    b.started_at,
    b.ended_at,
    b.last_message_at,
    b.appointment_date,
    b.appointment_time,
    b.service_name,
    b.is_video,
    b.vc_no,
    b.video_status,
    b.patient_name,
    b.patient_phone,
    b.patient_email,
    (
      select count(*)::bigint
      from public.consultation_messages m
      join public.consultation_participants mp
        on mp.conversation_id = b.cid and mp.role = 'patient'
      where m.conversation_id = b.cid
        and m.deleted_at is null
        and (mp.last_read_at is null or m.created_at > mp.last_read_at)
    ) as unread_count,
    (
      select m.body
      from public.consultation_messages m
      where m.conversation_id = b.cid and m.deleted_at is null
      order by m.created_at desc limit 1
    ) as last_body,
    (
      select m.sender_role
      from public.consultation_messages m
      where m.conversation_id = b.cid and m.deleted_at is null
      order by m.created_at desc limit 1
    ) as last_sender_role,
    exists (
      select 1 from public.consultation_attachments f
      where f.conversation_id = b.cid and f.deleted_at is null
    ) as has_attachments,
    (
      select count(*)::bigint
      from public.consultation_messages m
      where m.conversation_id = b.cid and m.deleted_at is null
    ) as message_count
  from base b
  where (p_has_attachments is null or
         exists (
           select 1 from public.consultation_attachments f
           where f.conversation_id = b.cid and f.deleted_at is null
         ) = p_has_attachments)
  order by b.last_message_at desc;
end;
$$;


--
-- Name: consultation_history_for_staff(text, text, date, date, boolean, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.consultation_history_for_staff(p_search text DEFAULT NULL::text, p_status text DEFAULT NULL::text, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date, p_has_attachments boolean DEFAULT NULL::boolean, p_viewer_id uuid DEFAULT NULL::uuid) RETURNS TABLE(conversation_id uuid, appointment_id uuid, appointment_no text, status text, started_at timestamp with time zone, ended_at timestamp with time zone, last_message_at timestamp with time zone, appointment_date date, appointment_time time without time zone, service_name text, is_video boolean, vc_no text, video_status text, patient_name text, patient_phone text, patient_email text, unread_count bigint, last_body text, last_sender_role text, has_attachments boolean, message_count bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  if public.is_admin() = false then
    raise exception 'forbidden';
  end if;

  return query
  with base as (
    select
      c.id as conversation_id,
      c.appointment_id,
      a.appointment_no,
      c.status,
      c.started_at,
      c.ended_at,
      c.last_message_at,
      a.date as appointment_date,
      a.time as appointment_time,
      s.name as service_name,
      (s.name is not null and lower(s.name) like '%video consultation%') as is_video,
      vs.vc_no,
      vs.status as video_status,
      pr.full_name as patient_name,
      pr.phone as patient_phone,
      a.patient_email as patient_email,
      me.last_read_at as viewer_last_read_at,
      c.id as cid
    from public.consultation_conversations c
    join public.appointments a on a.id = c.appointment_id
    left join public.services s on s.id = a.service_id
    left join public.profiles pr on pr.id = a.patient_id
    left join public.consultation_participants me
      on me.conversation_id = c.id and me.user_id = p_viewer_id
    left join lateral (
      select v.vc_no, v.status
      from public.video_sessions v
      where v.appointment_id = a.id
      order by v.created_at desc
      limit 1
    ) vs on true
    where (p_search is null or p_search = ''
        or pr.full_name ilike '%' || p_search || '%'
        or pr.phone ilike '%' || p_search || '%'
        or a.patient_email ilike '%' || p_search || '%'
        or a.appointment_no ilike '%' || p_search || '%'
        or s.name ilike '%' || p_search || '%')
      and (p_status is null or c.status = p_status)
      and (p_from is null or a.date >= p_from)
      and (p_to is null or a.date <= p_to)
  )
  select
    b.conversation_id,
    b.appointment_id,
    b.appointment_no,
    b.status,
    b.started_at,
    b.ended_at,
    b.last_message_at,
    b.appointment_date,
    b.appointment_time,
    b.service_name,
    b.is_video,
    b.vc_no,
    b.video_status,
    b.patient_name,
    b.patient_phone,
    b.patient_email,
    (
      select count(*)::bigint
      from public.consultation_messages m
      where m.conversation_id = b.cid
        and m.deleted_at is null
        and m.sender_id <> p_viewer_id
        and p_viewer_id is not null
        and (b.viewer_last_read_at is null or m.created_at > b.viewer_last_read_at)
    ) as unread_count,
    (
      select m.body
      from public.consultation_messages m
      where m.conversation_id = b.cid and m.deleted_at is null
      order by m.created_at desc limit 1
    ) as last_body,
    (
      select m.sender_role
      from public.consultation_messages m
      where m.conversation_id = b.cid and m.deleted_at is null
      order by m.created_at desc limit 1
    ) as last_sender_role,
    exists (
      select 1 from public.consultation_attachments f
      where f.conversation_id = b.cid and f.deleted_at is null
    ) as has_attachments,
    (
      select count(*)::bigint
      from public.consultation_messages m
      where m.conversation_id = b.cid and m.deleted_at is null
    ) as message_count
  from base b
  where (p_has_attachments is null or
         exists (
           select 1 from public.consultation_attachments f
           where f.conversation_id = b.cid and f.deleted_at is null
         ) = p_has_attachments)
  order by b.last_message_at desc;
end;
$$;


--
-- Name: consultation_history_for_user(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.consultation_history_for_user(p_user_id uuid) RETURNS TABLE(conversation_id uuid, appointment_id uuid, appointment_no text, status text, started_at timestamp with time zone, ended_at timestamp with time zone, last_message_at timestamp with time zone, appointment_date date, appointment_time time without time zone, service_name text, is_video boolean, vc_no text, video_status text, patient_name text, patient_phone text, patient_email text, unread_count bigint, last_body text, last_sender_role text, has_attachments boolean)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  select
    c.id as conversation_id,
    c.appointment_id,
    a.appointment_no,
    c.status,
    c.started_at,
    c.ended_at,
    c.last_message_at,
    a.date as appointment_date,
    a.time as appointment_time,
    s.name as service_name,
    (s.name is not null and lower(s.name) like '%video consultation%') as is_video,
    vs.vc_no,
    vs.status as video_status,
    pr.full_name as patient_name,
    pr.phone as patient_phone,
    a.patient_email as patient_email,
    (
      select count(*)::bigint
      from public.consultation_messages m
      where m.conversation_id = c.id
        and m.deleted_at is null
        and m.sender_id <> p_user_id
        and (mp.last_read_at is null or m.created_at > mp.last_read_at)
    ) as unread_count,
    (
      select m.body
      from public.consultation_messages m
      where m.conversation_id = c.id and m.deleted_at is null
      order by m.created_at desc limit 1
    ) as last_body,
    (
      select m.sender_role
      from public.consultation_messages m
      where m.conversation_id = c.id and m.deleted_at is null
      order by m.created_at desc limit 1
    ) as last_sender_role,
    exists (
      select 1 from public.consultation_attachments f
      where f.conversation_id = c.id and f.deleted_at is null
    ) as has_attachments
  from public.consultation_conversations c
  join public.appointments a on a.id = c.appointment_id
  left join public.services s on s.id = a.service_id
  left join public.profiles pr on pr.id = a.patient_id
  left join public.consultation_participants mp
    on mp.conversation_id = c.id and mp.user_id = p_user_id
  left join lateral (
    select v.vc_no, v.status
    from public.video_sessions v
    where v.appointment_id = a.id
    order by v.created_at desc
    limit 1
  ) vs on true
  where a.patient_id = p_user_id
  order by c.last_message_at desc;
$$;


--
-- Name: consultation_notify_patient(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.consultation_notify_patient() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_patient_id uuid;
  v_status text;
  v_appointment_no text;
  v_doctor_name text;
begin
  if new.sender_role <> 'doctor' then
    return new;
  end if;

  select p.user_id into v_patient_id
  from public.consultation_participants p
  where p.conversation_id = new.conversation_id
    and p.role = 'patient'
  limit 1;

  select c.status into v_status
  from public.consultation_conversations c
  where c.id = new.conversation_id;

  if v_patient_id is null or v_status <> 'active' then
    return new;
  end if;

  select a.appointment_no into v_appointment_no
  from public.appointments a
  inner join public.consultation_conversations c on c.appointment_id = a.id
  where c.id = new.conversation_id;

  select coalesce(
           nullif(btrim(doctor.full_name), ''),
           nullif(btrim(sender.full_name), ''),
           'the doctor'
         )
    into v_doctor_name
  from public.consultation_conversations cc
  left join lateral (
    select p.full_name
    from public.consultation_participants part
    join public.profiles p on p.id = part.user_id
    where part.conversation_id = cc.id
      and part.role = 'doctor'
    order by part.created_at
    limit 1
  ) doctor on true
  left join public.profiles sender on sender.id = new.sender_id
  where cc.id = new.conversation_id
  limit 1;

  -- Per-conversation debounce: only ONE doctor-message notification per
  -- conversation inside any 10-minute window. The link encodes the
  -- conversation id, so matching on it scopes the guard correctly.
  if not exists (
    select 1 from public.patient_notifications n
    where n.user_id = v_patient_id
      and n.type = 'consultation_message'
      and n.link = '/patient/consultations/' || new.conversation_id::text
      and n.created_at > now() - interval '10 minutes'
  ) then
    insert into public.patient_notifications (user_id, type, title, body, link)
    values (
      v_patient_id,
      'consultation_message',
      case
        when v_appointment_no is not null
          then 'New message from ' || v_doctor_name || ' (' || v_appointment_no || ')'
        else 'New message from ' || v_doctor_name
      end,
      case
        when length(btrim(coalesce(new.body, ''))) > 0 then left(new.body, 140)
        else 'sent a file'
      end,
      '/patient/consultations/' || new.conversation_id::text
    );
  end if;

  return new;
end;
$$;


--
-- Name: consultation_touch_conversation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.consultation_touch_conversation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  if (tg_op = 'INSERT') then
    update public.consultation_conversations
       set last_message_at = greatest(consultation_conversations.last_message_at, new.created_at),
           updated_at = now()
     where id = new.conversation_id;
  end if;
  return new;
end;
$$;


--
-- Name: consultation_unread_for_user(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.consultation_unread_for_user(p_user_id uuid) RETURNS bigint
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  select count(*)::bigint
  from public.consultation_messages m
  join public.consultation_conversations c
    on c.id = m.conversation_id
  join public.appointments a
    on a.id = c.appointment_id
  left join public.consultation_participants mp
    on mp.conversation_id = c.id
   and mp.user_id = p_user_id
  where a.patient_id = p_user_id
    and m.deleted_at is null
    and m.sender_id <> p_user_id
    and (
      mp.last_read_at is null
      or m.created_at > mp.last_read_at
    );
$$;


--
-- Name: handle_new_user(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_new_user() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_full_name text;
begin
  insert into public.profiles (id, full_name, phone, gender, role)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    coalesce(new.raw_user_meta_data ->> 'phone', ''),
    nullif(new.raw_user_meta_data ->> 'gender', ''),
    'patient'
  );

  v_full_name := coalesce(nullif(new.raw_user_meta_data ->> 'full_name', ''), '');

  -- Best-effort broadcast admin notification for the new account.
  begin
    insert into public.admin_notifications (recipient_id, type, title, body, link, dedup_key)
    values (
      null,
      'new_patient',
      'New patient registration',
      case
        when v_full_name <> '' then
          'A new patient account was created for ' || v_full_name || '.'
        else
          'A new patient account was created.'
      end,
      '/admin?focus=patient&id=' || new.id::text,
      'registration:' || new.id::text
    )
    on conflict (dedup_key) where dedup_key is not null and recipient_id is null do nothing;
  exception
    when others then null;
  end;

  return new;
end;
$$;


--
-- Name: handle_realtime_appointment(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_realtime_appointment() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  if tg_op = 'INSERT' then
    -- Skip events for staff-created rows (their own UI already invalidates).
    if not public.is_admin() then
      insert into public.realtime_events (kind, entity_id, entity_no, scope, payload)
      values (
        'new_appointment',
        new.id::text,
        new.appointment_no,
        'admin',
        jsonb_build_object('status', new.status, 'date', new.date, 'time', new.time)
      );
    end if;
  elsif tg_op = 'UPDATE' then
    if new.status is distinct from old.status then
      insert into public.realtime_events (kind, entity_id, entity_no, scope, payload)
      values (
        'appointment_update',
        new.id::text,
        new.appointment_no,
        'admin',
        jsonb_build_object('status', new.status, 'prev_status', old.status)
      );
      if new.patient_id is not null then
        insert into public.realtime_events (kind, entity_id, entity_no, scope, user_id, payload)
        values (
          'appointment_update',
          new.id::text,
          new.appointment_no,
          'patient',
          new.patient_id,
          jsonb_build_object('status', new.status, 'prev_status', old.status)
        );
      end if;
    end if;
    if new.payment_status is distinct from old.payment_status then
      insert into public.realtime_events (kind, entity_id, entity_no, scope, payload)
      values (
        'payment_update',
        new.id::text,
        new.appointment_no,
        'admin',
        jsonb_build_object('payment_status', new.payment_status)
      );
      if new.patient_id is not null then
        insert into public.realtime_events (kind, entity_id, entity_no, scope, user_id, payload)
        values (
          'payment_update',
          new.id::text,
          new.appointment_no,
          'patient',
          new.patient_id,
          jsonb_build_object('payment_status', new.payment_status)
        );
      end if;
    end if;
    if new.date is distinct from old.date or new.time is distinct from old.time then
      insert into public.realtime_events (kind, entity_id, entity_no, scope, payload)
      values (
        'appointment_update',
        new.id::text,
        new.appointment_no,
        'admin',
        jsonb_build_object('rescheduled', true, 'date', new.date, 'time', new.time)
      );
      if new.patient_id is not null then
        insert into public.realtime_events (kind, entity_id, entity_no, scope, user_id, payload)
        values (
          'appointment_update',
          new.id::text,
          new.appointment_no,
          'patient',
          new.patient_id,
          jsonb_build_object('rescheduled', true, 'date', new.date, 'time', new.time)
        );
      end if;
    end if;
  end if;
  return null;
end;
$$;


--
-- Name: handle_realtime_order(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_realtime_order() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  if tg_op = 'INSERT' then
    if not public.is_admin() then
      insert into public.realtime_events (kind, entity_id, entity_no, scope, payload)
      values (
        'new_order',
        new.id::text,
        new.order_no,
        'admin',
        jsonb_build_object('status', new.status, 'total', new.total)
      );
    end if;
  elsif tg_op = 'UPDATE' then
    if new.status is distinct from old.status
       or new.payment_status is distinct from old.payment_status
       or new.payment_verified_at is distinct from old.payment_verified_at then
      insert into public.realtime_events (kind, entity_id, entity_no, scope, payload)
      values (
        'order_update',
        new.id::text,
        new.order_no,
        'admin',
        jsonb_build_object('status', new.status, 'payment_status', new.payment_status)
      );
      if new.patient_id is not null then
        insert into public.realtime_events (kind, entity_id, entity_no, scope, user_id, payload)
        values (
          'order_update',
          new.id::text,
          new.order_no,
          'patient',
          new.patient_id,
          jsonb_build_object('status', new.status, 'payment_status', new.payment_status)
        );
      end if;
    end if;
  end if;
  return null;
end;
$$;


--
-- Name: handle_realtime_review(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_realtime_review() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  if tg_op = 'INSERT' and not public.is_admin() then
    insert into public.realtime_events (kind, entity_id, entity_no, scope, payload)
    values (
      'new_review',
      new.id::text,
      null,
      'admin',
      jsonb_build_object('status', new.status)
    );
  end if;
  return null;
end;
$$;


--
-- Name: handle_realtime_support_message(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_realtime_support_message() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  -- Skip when the author is staff (their own reply already invalidates).
  if tg_op = 'INSERT' and not public.is_admin() then
    insert into public.realtime_events (kind, entity_id, entity_no, scope, payload)
    values (
      'new_support_message',
      new.id::text,
      null,
      'admin',
      jsonb_build_object('status', new.status)
    );
  end if;
  return null;
end;
$$;


--
-- Name: handle_realtime_video_session(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_realtime_video_session() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  apt_patient uuid;
begin
  if tg_op = 'INSERT' then
    select patient_id into apt_patient
    from public.appointments
    where id = new.appointment_id;

    insert into public.realtime_events (kind, entity_id, entity_no, scope, payload)
    values (
      'video_ready',
      new.id::text,
      new.vc_no,
      'admin',
      jsonb_build_object('status', new.status)
    );

    if apt_patient is not null then
      insert into public.realtime_events (kind, entity_id, entity_no, scope, user_id, payload)
      values (
        'video_ready',
        new.id::text,
        new.vc_no,
        'patient',
        apt_patient,
        jsonb_build_object('status', new.status)
      );
    end if;
  end if;
  return null;
end;
$$;


--
-- Name: heartbeat_presence(text, text, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.heartbeat_presence(p_session_id text, p_path text DEFAULT NULL::text, p_device text DEFAULT NULL::text, p_referrer text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_class record;
begin
  select * into v_class from public.analytics_user_class();

  insert into public.live_sessions
    (session_id, user_id, user_type, role, path, device, referrer)
  values (
    left(p_session_id, 100),
    v_class.user_id,
    v_class.user_type,
    v_class.user_role,
    left(coalesce(p_path, '/'), 255),
    left(p_device, 80),
    left(p_referrer, 255)
  )
  on conflict (session_id) do update set
    last_seen_at = now(),
    path = coalesce(excluded.path, live_sessions.path),
    device = coalesce(excluded.device, live_sessions.device),
    referrer = coalesce(excluded.referrer, live_sessions.referrer),
    user_id = coalesce(excluded.user_id, live_sessions.user_id),
    user_type = coalesce(excluded.user_type, live_sessions.user_type),
    role = coalesce(excluded.role, live_sessions.role);

  -- Keep the table small: each heartbeat has a 5% chance of sweeping stale
  -- sessions (2+ minutes without a heartbeat). The dashboard also calls
  -- purge_stale_sessions on load.
  if random() < 0.05 then
    perform public.purge_stale_sessions(2);
  end if;
end;
$$;


--
-- Name: is_admin(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.is_admin() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  select exists (
    select 1 from profiles
    where id = auth.uid()
      and role in ('admin', 'doctor')
  );
$$;


--
-- Name: is_admin_or_doctor(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.is_admin_or_doctor() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid()
      AND role IN ('doctor', 'admin')
  );
$$;

--
-- Staging-only patch (audited): add missing fixed search_path for SECURITY DEFINER function
--
ALTER FUNCTION public.is_admin_or_doctor()
SET search_path TO 'public';


--
-- Name: is_guest_appointment(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.is_guest_appointment(aid uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.appointments
    WHERE id = aid
      AND patient_id IS NULL
  );
$$;


--
-- Name: is_guest_session(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.is_guest_session(sid uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  select exists (
    select 1
    from video_sessions s
    join appointments a on a.id = s.appointment_id
    where s.id = sid
      and a.patient_id is null
  );
$$;


--
-- Name: purge_stale_sessions(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.purge_stale_sessions(p_minutes integer DEFAULT 120) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_deleted int;
begin
  delete from public.live_sessions
  where last_seen_at < now() - make_interval(mins => p_minutes);
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;


--
-- Name: realtime_events_purge(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.realtime_events_purge() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  if random() < 0.01 then
    delete from public.realtime_events
    where created_at < now() - interval '30 days';
  end if;
  return null;
end;
$$;


--
-- Name: record_analytics_event(text, text, text, text, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.record_analytics_event(p_event_name text, p_session_id text, p_path text DEFAULT NULL::text, p_referrer text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_class record;
  v_clean jsonb := '{}'::jsonb;
  v_key text;
  v_val jsonb;
  v_allowed constant text[] :=
    array['channel', 'service', 'serviceId', 'amount', 'vc', 'status',
          'source', 'productId', 'qty', 'step'];
begin
  if not public.analytics_event_allowed(p_event_name) then
    return;
  end if;

  if jsonb_typeof(p_metadata) = 'object' then
    for v_key, v_val in select * from jsonb_each(p_metadata)
    loop
      if v_key = any(v_allowed)
         and jsonb_typeof(v_val) in ('string', 'number', 'boolean') then
        if jsonb_typeof(v_val) = 'string' then
          v_val := to_jsonb(left(v_val #>> '{}', 80));
        end if;
        v_clean := jsonb_set(v_clean, array[v_key], v_val);
      end if;
    end loop;
  end if;

  select * into v_class from public.analytics_user_class();

  insert into public.website_events
    (event_name, session_id, user_type, user_id, path, referrer, metadata)
  values (
    p_event_name,
    left(p_session_id, 100),
    v_class.user_type,
    v_class.user_id,
    left(coalesce(p_path, '/'), 255),
    left(p_referrer, 255),
    v_clean
  );
end;
$$;


--
-- Name: refresh_product_rating(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.refresh_product_rating() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  agg record;
  p_id uuid;
begin
  p_id := coalesce(new.product_id, old.product_id);
  select avg(rating)::numeric(3,2) as avg_rating, count(*) as cnt
    into agg
    from public.product_reviews
    where product_id = p_id
      and status = 'approved'
      and is_active = true;
  update public.products
     set rating_avg = agg.avg_rating,
         rating_count = agg.cnt
   where id = p_id;
  return coalesce(new, old);
end;
$$;


--
-- Name: rls_auto_enable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.rls_auto_enable() RETURNS event_trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table','partitioned table')
  LOOP
     IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
      BEGIN
        EXECUTE format('alter table if exists %s enable row level security', cmd.object_identity);
        RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
     ELSE
        RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     END IF;
  END LOOP;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: admin_notifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    recipient_id uuid,
    type text DEFAULT 'general'::text NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    link text,
    read_at timestamp with time zone,
    dedup_key text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: appointments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.appointments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    patient_id uuid,
    service_id uuid,
    date date NOT NULL,
    "time" time without time zone,
    status text DEFAULT 'pending'::text,
    notes text,
    created_at timestamp with time zone DEFAULT now(),
    patient_name text,
    patient_phone text,
    patient_email text,
    appointment_no text,
    payment_status text DEFAULT 'payment_pending'::text NOT NULL,
    payment_method text,
    payment_reference text,
    payment_payer_name text,
    payment_submitted_at timestamp with time zone,
    payment_verified_at timestamp with time zone,
    duration_minutes integer,
    slot_range tsrange GENERATED ALWAYS AS (
CASE
    WHEN ("time" IS NULL) THEN NULL::tsrange
    WHEN (duration_minutes IS NULL) THEN tsrange((date + "time"), ((date + "time") + '00:30:00'::interval), '[)'::text)
    ELSE tsrange((date + "time"), ((date + "time") + make_interval(mins => duration_minutes)), '[)'::text)
END) STORED,
    payment_amount numeric,
    offer_id uuid,
    payment_receipt_url text,
    reschedule_status text DEFAULT 'none'::text NOT NULL,
    reschedule_requested_by text,
    reschedule_date date,
    reschedule_time time without time zone,
    reschedule_requested_at timestamp with time zone,
    last_rescheduled_at timestamp with time zone,
    CONSTRAINT appointments_payment_status_check CHECK ((payment_status = ANY (ARRAY['payment_pending'::text, 'payment_submitted'::text, 'payment_verified'::text, 'payment_failed'::text, 'refunded'::text, 'waived'::text]))),
    CONSTRAINT appointments_reschedule_status_check CHECK ((reschedule_status = ANY (ARRAY['none'::text, 'pending'::text]))),
    CONSTRAINT appointments_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'confirmed'::text, 'rejected'::text, 'completed'::text, 'cancelled'::text, 'arrived'::text, 'no_show'::text])))
);


--
-- Name: availability; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.availability (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    day_of_week integer,
    start_time time without time zone NOT NULL,
    end_time time without time zone NOT NULL,
    is_available boolean DEFAULT true,
    CONSTRAINT availability_day_of_week_check CHECK (((day_of_week >= 0) AND (day_of_week <= 6)))
);


--
-- Name: chat_usage; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.chat_usage (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid,
    client_id text NOT NULL,
    user_type text DEFAULT 'guest'::text NOT NULL,
    status text NOT NULL,
    model text DEFAULT ''::text NOT NULL,
    message text DEFAULT ''::text NOT NULL,
    error text DEFAULT ''::text NOT NULL,
    input_tokens integer DEFAULT 0 NOT NULL,
    output_tokens integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chat_usage_status_check CHECK ((status = ANY (ARRAY['success'::text, 'failed'::text, 'rate_limited'::text, 'spam'::text]))),
    CONSTRAINT chat_usage_user_type_check CHECK ((user_type = ANY (ARRAY['guest'::text, 'user'::text])))
);


--
-- Name: conditions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.conditions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    category text DEFAULT 'homeopathic'::text NOT NULL,
    title text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT conditions_category_check CHECK ((category = ANY (ARRAY['homeopathic'::text, 'physiotherapy'::text])))
);


--
-- Name: consultation_attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.consultation_attachments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    message_id uuid,
    uploaded_by uuid,
    storage_path text NOT NULL,
    file_name text NOT NULL,
    mime_type text DEFAULT 'application/octet-stream'::text NOT NULL,
    file_size bigint DEFAULT 0 NOT NULL,
    attachment_type text DEFAULT 'document'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT consultation_attachments_attachment_type_check CHECK ((attachment_type = ANY (ARRAY['medical_report'::text, 'lab_result'::text, 'prescription'::text, 'image'::text, 'xray'::text, 'document'::text])))
);


--
-- Name: consultation_conversations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.consultation_conversations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    appointment_id uuid NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    last_message_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT consultation_conversations_status_check CHECK ((status = ANY (ARRAY['active'::text, 'read_only'::text])))
);

ALTER TABLE ONLY public.consultation_conversations REPLICA IDENTITY FULL;


--
-- Name: consultation_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.consultation_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    actor_id uuid,
    actor_role text,
    event_type text NOT NULL,
    message_id uuid,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: consultation_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.consultation_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    sender_id uuid DEFAULT auth.uid(),
    sender_role text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    message_type text DEFAULT 'text'::text NOT NULL,
    reply_to_id uuid,
    is_pinned boolean DEFAULT false NOT NULL,
    pinned_at timestamp with time zone,
    edited_at timestamp with time zone,
    deleted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT consultation_messages_message_type_check CHECK ((message_type = ANY (ARRAY['text'::text, 'file'::text, 'system'::text]))),
    CONSTRAINT consultation_messages_sender_role_check CHECK ((sender_role = ANY (ARRAY['patient'::text, 'doctor'::text])))
);

ALTER TABLE ONLY public.consultation_messages REPLICA IDENTITY FULL;


--
-- Name: consultation_participants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.consultation_participants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    last_read_at timestamp with time zone DEFAULT now() NOT NULL,
    joined_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT consultation_participants_role_check CHECK ((role = ANY (ARRAY['patient'::text, 'doctor'::text, 'admin'::text])))
);

ALTER TABLE ONLY public.consultation_participants REPLICA IDENTITY FULL;


--
-- Name: consultation_summaries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.consultation_summaries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    appointment_id uuid,
    doctor_id uuid,
    chief_concern text DEFAULT ''::text NOT NULL,
    symptoms text DEFAULT ''::text NOT NULL,
    diagnosis text DEFAULT ''::text NOT NULL,
    doctor_notes text DEFAULT ''::text NOT NULL,
    advice text DEFAULT ''::text NOT NULL,
    prescription text DEFAULT ''::text NOT NULL,
    follow_up_date date,
    additional_notes text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT consultation_summaries_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'final'::text])))
);


--
-- Name: custom_availability; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_availability (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    doctor_id uuid,
    specific_date date NOT NULL,
    start_time time without time zone NOT NULL,
    end_time time without time zone NOT NULL,
    is_available boolean DEFAULT true NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT custom_availability_valid_range CHECK ((end_time > start_time))
);


--
-- Name: delivery_areas; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.delivery_areas (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    delivery_charge numeric DEFAULT 0 NOT NULL,
    free_delivery_threshold numeric,
    is_active boolean DEFAULT true NOT NULL,
    delivery_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT delivery_areas_charge_check CHECK ((delivery_charge >= (0)::numeric)),
    CONSTRAINT delivery_areas_free_threshold_check CHECK (((free_delivery_threshold IS NULL) OR (free_delivery_threshold >= (0)::numeric)))
);


--
-- Name: TABLE delivery_areas; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.delivery_areas IS 'Admin/doctor-managed delivery zones (charge, optional free threshold, active/inactive, note).';


--
-- Name: doctor_profile; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.doctor_profile (
    id integer DEFAULT 1 NOT NULL,
    full_name text DEFAULT 'Dr. Naseem Ahmed Khan'::text NOT NULL,
    title text DEFAULT 'Homeopath & Physiotherapist'::text NOT NULL,
    tagline text DEFAULT ''::text NOT NULL,
    bio text DEFAULT ''::text NOT NULL,
    credentials text DEFAULT ''::text NOT NULL,
    education text DEFAULT ''::text NOT NULL,
    experience_years integer DEFAULT 0 NOT NULL,
    languages text DEFAULT ''::text NOT NULL,
    specialties text DEFAULT ''::text NOT NULL,
    photo_url text,
    phone text,
    email text,
    address text,
    social_links jsonb DEFAULT '{}'::jsonb NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid,
    CONSTRAINT doctor_profile_id_check CHECK ((id = 1))
);


--
-- Name: documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    patient_id uuid NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    file_name text NOT NULL,
    file_url text NOT NULL,
    file_type text DEFAULT ''::text NOT NULL,
    file_size integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    shared_with_doctor boolean DEFAULT false NOT NULL,
    shared_at timestamp with time zone,
    status text DEFAULT 'available'::text NOT NULL,
    CONSTRAINT documents_status_check CHECK ((status = ANY (ARRAY['available'::text, 'sent_to_doctor'::text, 'received'::text])))
);


--
-- Name: faqs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.faqs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    category text DEFAULT 'general'::text NOT NULL,
    question text NOT NULL,
    answer text DEFAULT ''::text NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: live_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.live_sessions (
    session_id text NOT NULL,
    user_id uuid,
    user_type text DEFAULT 'guest'::text NOT NULL,
    role text DEFAULT 'guest'::text NOT NULL,
    path text DEFAULT '/'::text NOT NULL,
    device text,
    referrer text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT live_sessions_user_type_check CHECK ((user_type = ANY (ARRAY['guest'::text, 'patient'::text, 'staff'::text])))
);


--
-- Name: order_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.order_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_id uuid,
    product_id uuid,
    quantity integer DEFAULT 1,
    price numeric(10,2),
    product_name text DEFAULT ''::text NOT NULL
);


--
-- Name: order_requests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.order_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_id uuid NOT NULL,
    patient_id uuid,
    kind text NOT NULL,
    message text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'new'::text NOT NULL,
    admin_notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    CONSTRAINT order_requests_kind_check CHECK ((kind = ANY (ARRAY['query'::text, 'cancel'::text, 'return'::text, 'complaint'::text, 'replacement'::text]))),
    CONSTRAINT order_requests_status_check CHECK ((status = ANY (ARRAY['new'::text, 'in_progress'::text, 'resolved'::text, 'closed'::text])))
);


--
-- Name: order_status_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.order_status_history (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_id uuid NOT NULL,
    status text NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: orders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    patient_id uuid,
    status text DEFAULT 'pending'::text,
    total numeric(10,2),
    created_at timestamp with time zone DEFAULT now(),
    order_no text,
    name text DEFAULT ''::text NOT NULL,
    phone text DEFAULT ''::text NOT NULL,
    email text,
    address text DEFAULT ''::text NOT NULL,
    notes text DEFAULT ''::text NOT NULL,
    payment_status text DEFAULT 'payment_pending'::text NOT NULL,
    payment_method text,
    payment_reference text,
    payment_payer_name text,
    payment_submitted_at timestamp with time zone,
    payment_verified_at timestamp with time zone,
    payment_amount numeric,
    payment_receipt_url text,
    payment_payer_phone text,
    payment_payer_email text,
    subtotal numeric,
    delivery_charge numeric DEFAULT 0 NOT NULL,
    delivery_area_id uuid,
    delivery_area_name text,
    delivery_charge_override numeric,
    CONSTRAINT orders_delivery_charge_check CHECK ((delivery_charge >= (0)::numeric)),
    CONSTRAINT orders_payment_status_check CHECK ((payment_status = ANY (ARRAY['payment_pending'::text, 'payment_submitted'::text, 'payment_verified'::text, 'payment_failed'::text, 'refunded'::text, 'waived'::text]))),
    CONSTRAINT orders_status_check CHECK ((status = ANY (ARRAY['placed'::text, 'pending'::text, 'confirmed'::text, 'processing'::text, 'shipped'::text, 'delivered'::text, 'cancelled'::text]))),
    CONSTRAINT orders_subtotal_check CHECK (((subtotal IS NULL) OR (subtotal >= (0)::numeric)))
);


--
-- Name: patient_notifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.patient_notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    type text DEFAULT 'general'::text NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    link text,
    read_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    dedup_key text
);


--
-- Name: payment_methods; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payment_methods (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    instructions text DEFAULT ''::text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    account_holder_name text,
    bank_name text,
    account_number text,
    iban text,
    mobile_number text
);


--
-- Name: product_images; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.product_images (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    product_id uuid NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    url text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: product_reviews; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.product_reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    product_id uuid NOT NULL,
    patient_id uuid,
    name text DEFAULT ''::text NOT NULL,
    rating integer DEFAULT 5 NOT NULL,
    comment text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    is_active boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT product_reviews_rating_check CHECK (((rating >= 1) AND (rating <= 5))),
    CONSTRAINT product_reviews_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


--
-- Name: products; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.products (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    price numeric(10,2),
    image_url text,
    in_stock boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    category text DEFAULT 'general'::text NOT NULL,
    stock_quantity integer,
    discount_price numeric,
    rating_avg numeric,
    rating_count integer DEFAULT 0 NOT NULL,
    offer_is_active boolean DEFAULT false NOT NULL,
    offer_title text,
    offer_percent numeric,
    offer_start_date date,
    offer_end_date date,
    pack_size text,
    product_condition text,
    delivery_estimate text
);


--
-- Name: profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.profiles (
    id uuid NOT NULL,
    full_name text,
    phone text,
    role text DEFAULT 'patient'::text,
    created_at timestamp with time zone DEFAULT now(),
    date_of_birth date,
    gender text,
    address text,
    CONSTRAINT profiles_role_check CHECK ((role = ANY (ARRAY['patient'::text, 'doctor'::text, 'admin'::text])))
);


--
-- Name: realtime_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.realtime_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    entity_id text,
    entity_no text,
    scope text NOT NULL,
    user_id uuid,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT realtime_events_scope_check CHECK ((scope = ANY (ARRAY['admin'::text, 'patient'::text])))
);

ALTER TABLE ONLY public.realtime_events REPLICA IDENTITY FULL;


--
-- Name: recurring_availability; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.recurring_availability (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    doctor_id uuid,
    day_of_week integer NOT NULL,
    start_time time without time zone NOT NULL,
    end_time time without time zone NOT NULL,
    is_available boolean DEFAULT true NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT recurring_availability_day_of_week_check CHECK (((day_of_week >= 0) AND (day_of_week <= 6))),
    CONSTRAINT recurring_availability_valid_range CHECK ((end_time > start_time))
);


--
-- Name: reminders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reminders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    appointment_id uuid,
    channel text DEFAULT 'email'::text NOT NULL,
    remind_at timestamp with time zone NOT NULL,
    status text DEFAULT 'scheduled'::text NOT NULL,
    sent_at timestamp with time zone,
    error text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT reminders_channel_check CHECK ((channel = ANY (ARRAY['email'::text, 'sms'::text, 'whatsapp'::text]))),
    CONSTRAINT reminders_status_check CHECK ((status = ANY (ARRAY['scheduled'::text, 'processing'::text, 'sent'::text, 'failed'::text, 'cancelled'::text])))
);


--
-- Name: reviews; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    rating integer DEFAULT 5 NOT NULL,
    text text DEFAULT ''::text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    patient_id uuid,
    status text DEFAULT 'approved'::text NOT NULL,
    CONSTRAINT reviews_rating_check CHECK (((rating >= 1) AND (rating <= 5))),
    CONSTRAINT reviews_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


--
-- Name: services; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.services (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    duration_minutes integer DEFAULT 30,
    price numeric(10,2),
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now()
);


--
-- Name: store_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.store_settings (
    id integer DEFAULT 1 NOT NULL,
    delivery_charge numeric DEFAULT 0 NOT NULL,
    free_delivery_threshold numeric,
    delivery_is_active boolean DEFAULT false NOT NULL,
    delivery_note text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT store_settings_delivery_charge_check CHECK ((delivery_charge >= (0)::numeric)),
    CONSTRAINT store_settings_free_threshold_check CHECK (((free_delivery_threshold IS NULL) OR (free_delivery_threshold >= (0)::numeric))),
    CONSTRAINT store_settings_single_row CHECK ((id = 1))
);


--
-- Name: support_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.support_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    email text,
    phone text,
    subject text DEFAULT ''::text NOT NULL,
    message text NOT NULL,
    status text DEFAULT 'new'::text NOT NULL,
    admin_notes text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    admin_reply text DEFAULT ''::text NOT NULL,
    replied_at timestamp with time zone,
    patient_id uuid,
    related_order_id uuid,
    related_appointment_id uuid,
    CONSTRAINT support_messages_status_check CHECK ((status = ANY (ARRAY['new'::text, 'in_progress'::text, 'resolved'::text, 'closed'::text])))
);


--
-- Name: test_recommendations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.test_recommendations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    patient_id uuid NOT NULL,
    test_name text NOT NULL,
    notes text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT test_recommendations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text])))
);


--
-- Name: video_offer_usage; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_offer_usage (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    offer_id uuid NOT NULL,
    appointment_id uuid,
    patient_name text,
    patient_phone text,
    patient_email text,
    used_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: video_offers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_offers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    offer_type text NOT NULL,
    discount_percent integer,
    discount_amount numeric,
    start_date date DEFAULT CURRENT_DATE NOT NULL,
    end_date date,
    is_active boolean DEFAULT true NOT NULL,
    eligibility text DEFAULT 'all'::text NOT NULL,
    terms text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT video_offers_check CHECK (((offer_type <> 'percent'::text) OR (discount_percent IS NOT NULL))),
    CONSTRAINT video_offers_check1 CHECK (((offer_type <> 'fixed'::text) OR (discount_amount IS NOT NULL))),
    CONSTRAINT video_offers_discount_amount_check CHECK (((discount_amount IS NULL) OR (discount_amount >= (0)::numeric))),
    CONSTRAINT video_offers_discount_percent_check CHECK (((discount_percent IS NULL) OR ((discount_percent >= 1) AND (discount_percent <= 100)))),
    CONSTRAINT video_offers_eligibility_check CHECK ((eligibility = ANY (ARRAY['all'::text, 'new_patients'::text]))),
    CONSTRAINT video_offers_offer_type_check CHECK ((offer_type = ANY (ARRAY['waive'::text, 'percent'::text, 'fixed'::text])))
);


--
-- Name: video_session_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_session_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    participant_role text NOT NULL,
    joined_at timestamp with time zone DEFAULT now() NOT NULL,
    left_at timestamp with time zone,
    CONSTRAINT video_session_events_participant_role_check CHECK ((participant_role = ANY (ARRAY['patient'::text, 'doctor'::text])))
);


--
-- Name: video_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    appointment_id uuid,
    room_name text NOT NULL,
    status text DEFAULT 'scheduled'::text,
    started_at timestamp with time zone,
    ended_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    duration_minutes integer DEFAULT 30 NOT NULL,
    vc_no text,
    meet_url text,
    meet_space_id text,
    translation_enabled boolean DEFAULT false NOT NULL,
    patient_language text,
    CONSTRAINT video_sessions_status_check CHECK ((status = ANY (ARRAY['scheduled'::text, 'active'::text, 'completed'::text])))
);


--
-- Name: videos; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.videos (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text NOT NULL,
    description text,
    thumbnail_url text,
    video_url text,
    duration text,
    is_published boolean DEFAULT false,
    created_at timestamp with time zone DEFAULT now()
);


--
-- Name: website_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.website_events (
    id bigint NOT NULL,
    event_name text NOT NULL,
    session_id text NOT NULL,
    user_type text DEFAULT 'guest'::text NOT NULL,
    user_id uuid,
    path text,
    referrer text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT website_events_user_type_check CHECK ((user_type = ANY (ARRAY['guest'::text, 'patient'::text, 'staff'::text])))
);


--
-- Name: website_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.website_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.website_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: admin_notifications admin_notifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_notifications
    ADD CONSTRAINT admin_notifications_pkey PRIMARY KEY (id);


--
-- Name: appointments appointments_overlap_excl; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.appointments
    ADD CONSTRAINT appointments_overlap_excl EXCLUDE USING gist (date WITH =, slot_range WITH &&) WHERE ((status <> ALL (ARRAY['cancelled'::text, 'rejected'::text])));


--
-- Name: appointments appointments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.appointments
    ADD CONSTRAINT appointments_pkey PRIMARY KEY (id);


--
-- Name: availability availability_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.availability
    ADD CONSTRAINT availability_pkey PRIMARY KEY (id);


--
-- Name: chat_usage chat_usage_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_usage
    ADD CONSTRAINT chat_usage_pkey PRIMARY KEY (id);


--
-- Name: conditions conditions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.conditions
    ADD CONSTRAINT conditions_pkey PRIMARY KEY (id);


--
-- Name: consultation_attachments consultation_attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_attachments
    ADD CONSTRAINT consultation_attachments_pkey PRIMARY KEY (id);


--
-- Name: consultation_conversations consultation_conversations_appointment_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_conversations
    ADD CONSTRAINT consultation_conversations_appointment_id_key UNIQUE (appointment_id);


--
-- Name: consultation_conversations consultation_conversations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_conversations
    ADD CONSTRAINT consultation_conversations_pkey PRIMARY KEY (id);


--
-- Name: consultation_events consultation_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_events
    ADD CONSTRAINT consultation_events_pkey PRIMARY KEY (id);


--
-- Name: consultation_messages consultation_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_messages
    ADD CONSTRAINT consultation_messages_pkey PRIMARY KEY (id);


--
-- Name: consultation_participants consultation_participants_conversation_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_participants
    ADD CONSTRAINT consultation_participants_conversation_id_user_id_key UNIQUE (conversation_id, user_id);


--
-- Name: consultation_participants consultation_participants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_participants
    ADD CONSTRAINT consultation_participants_pkey PRIMARY KEY (id);


--
-- Name: consultation_summaries consultation_summaries_conversation_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_summaries
    ADD CONSTRAINT consultation_summaries_conversation_id_key UNIQUE (conversation_id);


--
-- Name: consultation_summaries consultation_summaries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_summaries
    ADD CONSTRAINT consultation_summaries_pkey PRIMARY KEY (id);


--
-- Name: custom_availability custom_availability_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_availability
    ADD CONSTRAINT custom_availability_pkey PRIMARY KEY (id);


--
-- Name: custom_availability custom_availability_unique_slot; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_availability
    ADD CONSTRAINT custom_availability_unique_slot UNIQUE (doctor_id, specific_date, start_time, end_time);


--
-- Name: delivery_areas delivery_areas_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.delivery_areas
    ADD CONSTRAINT delivery_areas_pkey PRIMARY KEY (id);


--
-- Name: doctor_profile doctor_profile_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.doctor_profile
    ADD CONSTRAINT doctor_profile_pkey PRIMARY KEY (id);


--
-- Name: documents documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.documents
    ADD CONSTRAINT documents_pkey PRIMARY KEY (id);


--
-- Name: faqs faqs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.faqs
    ADD CONSTRAINT faqs_pkey PRIMARY KEY (id);


--
-- Name: live_sessions live_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_sessions
    ADD CONSTRAINT live_sessions_pkey PRIMARY KEY (session_id);


--
-- Name: order_items order_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_pkey PRIMARY KEY (id);


--
-- Name: order_requests order_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_requests
    ADD CONSTRAINT order_requests_pkey PRIMARY KEY (id);


--
-- Name: order_status_history order_status_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_status_history
    ADD CONSTRAINT order_status_history_pkey PRIMARY KEY (id);


--
-- Name: orders orders_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);


--
-- Name: patient_notifications patient_notifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patient_notifications
    ADD CONSTRAINT patient_notifications_pkey PRIMARY KEY (id);


--
-- Name: payment_methods payment_methods_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_methods
    ADD CONSTRAINT payment_methods_pkey PRIMARY KEY (id);


--
-- Name: product_images product_images_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_images
    ADD CONSTRAINT product_images_pkey PRIMARY KEY (id);


--
-- Name: product_images product_images_product_position_uidx; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_images
    ADD CONSTRAINT product_images_product_position_uidx UNIQUE (product_id, "position");


--
-- Name: product_reviews product_reviews_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_reviews
    ADD CONSTRAINT product_reviews_pkey PRIMARY KEY (id);


--
-- Name: products products_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT products_pkey PRIMARY KEY (id);


--
-- Name: profiles profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_pkey PRIMARY KEY (id);


--
-- Name: realtime_events realtime_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.realtime_events
    ADD CONSTRAINT realtime_events_pkey PRIMARY KEY (id);


--
-- Name: recurring_availability recurring_availability_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recurring_availability
    ADD CONSTRAINT recurring_availability_pkey PRIMARY KEY (id);


--
-- Name: recurring_availability recurring_availability_unique_slot; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recurring_availability
    ADD CONSTRAINT recurring_availability_unique_slot UNIQUE (doctor_id, day_of_week, start_time, end_time);


--
-- Name: reminders reminders_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reminders
    ADD CONSTRAINT reminders_pkey PRIMARY KEY (id);


--
-- Name: reviews reviews_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reviews
    ADD CONSTRAINT reviews_pkey PRIMARY KEY (id);


--
-- Name: services services_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.services
    ADD CONSTRAINT services_pkey PRIMARY KEY (id);


--
-- Name: store_settings store_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.store_settings
    ADD CONSTRAINT store_settings_pkey PRIMARY KEY (id);


--
-- Name: support_messages support_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_messages
    ADD CONSTRAINT support_messages_pkey PRIMARY KEY (id);


--
-- Name: test_recommendations test_recommendations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.test_recommendations
    ADD CONSTRAINT test_recommendations_pkey PRIMARY KEY (id);


--
-- Name: video_offer_usage video_offer_usage_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_offer_usage
    ADD CONSTRAINT video_offer_usage_pkey PRIMARY KEY (id);


--
-- Name: video_offers video_offers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_offers
    ADD CONSTRAINT video_offers_pkey PRIMARY KEY (id);


--
-- Name: video_session_events video_session_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_session_events
    ADD CONSTRAINT video_session_events_pkey PRIMARY KEY (id);


--
-- Name: video_sessions video_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_sessions
    ADD CONSTRAINT video_sessions_pkey PRIMARY KEY (id);


--
-- Name: video_sessions video_sessions_room_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_sessions
    ADD CONSTRAINT video_sessions_room_name_key UNIQUE (room_name);


--
-- Name: videos videos_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.videos
    ADD CONSTRAINT videos_pkey PRIMARY KEY (id);


--
-- Name: website_events website_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_events
    ADD CONSTRAINT website_events_pkey PRIMARY KEY (id);


--
-- Name: admin_notifications_broadcast_dedup_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX admin_notifications_broadcast_dedup_uidx ON public.admin_notifications USING btree (dedup_key) WHERE ((dedup_key IS NOT NULL) AND (recipient_id IS NULL));


--
-- Name: admin_notifications_broadcast_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_notifications_broadcast_idx ON public.admin_notifications USING btree (created_at DESC) WHERE (recipient_id IS NULL);


--
-- Name: admin_notifications_dedup_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX admin_notifications_dedup_uidx ON public.admin_notifications USING btree (recipient_id, dedup_key) WHERE ((dedup_key IS NOT NULL) AND (recipient_id IS NOT NULL));


--
-- Name: admin_notifications_recipient_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_notifications_recipient_idx ON public.admin_notifications USING btree (recipient_id, created_at DESC) WHERE (recipient_id IS NOT NULL);


--
-- Name: admin_notifications_unread_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_notifications_unread_idx ON public.admin_notifications USING btree (recipient_id, read_at) WHERE ((read_at IS NULL) AND (recipient_id IS NOT NULL));


--
-- Name: appointments_appointment_no_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX appointments_appointment_no_uidx ON public.appointments USING btree (appointment_no) WHERE (appointment_no IS NOT NULL);


--
-- Name: appointments_reschedule_pending_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX appointments_reschedule_pending_idx ON public.appointments USING btree (reschedule_requested_at) WHERE (reschedule_status = 'pending'::text);


--
-- Name: appointments_slot_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX appointments_slot_uidx ON public.appointments USING btree (date, "time") WHERE (status <> ALL (ARRAY['cancelled'::text, 'rejected'::text]));


--
-- Name: chat_usage_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX chat_usage_created_at_idx ON public.chat_usage USING btree (created_at DESC);


--
-- Name: chat_usage_identity_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX chat_usage_identity_idx ON public.chat_usage USING btree (user_id, client_id);


--
-- Name: chat_usage_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX chat_usage_status_idx ON public.chat_usage USING btree (status);


--
-- Name: chat_usage_user_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX chat_usage_user_type_idx ON public.chat_usage USING btree (user_type);


--
-- Name: consultation_attachments_conversation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consultation_attachments_conversation_idx ON public.consultation_attachments USING btree (conversation_id, created_at DESC);


--
-- Name: consultation_attachments_message_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consultation_attachments_message_idx ON public.consultation_attachments USING btree (message_id);


--
-- Name: consultation_conversations_last_message_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consultation_conversations_last_message_idx ON public.consultation_conversations USING btree (last_message_at DESC);


--
-- Name: consultation_events_conversation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consultation_events_conversation_idx ON public.consultation_events USING btree (conversation_id, created_at DESC);


--
-- Name: consultation_messages_conversation_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consultation_messages_conversation_created_idx ON public.consultation_messages USING btree (conversation_id, created_at DESC);


--
-- Name: consultation_messages_pinned_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consultation_messages_pinned_idx ON public.consultation_messages USING btree (conversation_id, is_pinned) WHERE (is_pinned = true);


--
-- Name: consultation_messages_sender_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consultation_messages_sender_idx ON public.consultation_messages USING btree (sender_id, created_at DESC);


--
-- Name: consultation_participants_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX consultation_participants_user_idx ON public.consultation_participants USING btree (user_id, conversation_id);


--
-- Name: custom_availability_date_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_availability_date_idx ON public.custom_availability USING btree (specific_date);


--
-- Name: delivery_areas_name_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX delivery_areas_name_key ON public.delivery_areas USING btree (name) WHERE is_active;


--
-- Name: documents_patient_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX documents_patient_idx ON public.documents USING btree (patient_id, created_at DESC);


--
-- Name: faqs_sort_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX faqs_sort_idx ON public.faqs USING btree (category, sort_order);


--
-- Name: idx_appointments_date_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_appointments_date_time ON public.appointments USING btree (date, "time");


--
-- Name: idx_appointments_patient_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_appointments_patient_id ON public.appointments USING btree (patient_id);


--
-- Name: idx_appointments_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_appointments_status ON public.appointments USING btree (status);


--
-- Name: live_sessions_last_seen_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_sessions_last_seen_idx ON public.live_sessions USING btree (last_seen_at DESC);


--
-- Name: live_sessions_user_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_sessions_user_type_idx ON public.live_sessions USING btree (user_type);


--
-- Name: order_items_order_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_items_order_idx ON public.order_items USING btree (order_id);


--
-- Name: order_requests_order_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_requests_order_idx ON public.order_requests USING btree (order_id);


--
-- Name: order_requests_patient_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_requests_patient_idx ON public.order_requests USING btree (patient_id, created_at DESC);


--
-- Name: order_requests_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_requests_status_idx ON public.order_requests USING btree (status, created_at DESC);


--
-- Name: order_status_history_order_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_status_history_order_idx ON public.order_status_history USING btree (order_id, created_at);


--
-- Name: orders_order_no_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX orders_order_no_uidx ON public.orders USING btree (order_no) WHERE (order_no IS NOT NULL);


--
-- Name: orders_patient_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX orders_patient_idx ON public.orders USING btree (patient_id, created_at DESC);


--
-- Name: orders_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX orders_status_idx ON public.orders USING btree (status, created_at DESC);


--
-- Name: patient_notifications_dedup_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX patient_notifications_dedup_uidx ON public.patient_notifications USING btree (user_id, dedup_key) WHERE (dedup_key IS NOT NULL);


--
-- Name: patient_notifications_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX patient_notifications_user_idx ON public.patient_notifications USING btree (user_id, created_at DESC);


--
-- Name: product_images_product_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX product_images_product_idx ON public.product_images USING btree (product_id, "position");


--
-- Name: product_reviews_product_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX product_reviews_product_idx ON public.product_reviews USING btree (product_id, created_at DESC);


--
-- Name: product_reviews_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX product_reviews_status_idx ON public.product_reviews USING btree (status, created_at DESC);


--
-- Name: realtime_events_kind_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX realtime_events_kind_idx ON public.realtime_events USING btree (kind);


--
-- Name: realtime_events_scope_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX realtime_events_scope_created_idx ON public.realtime_events USING btree (scope, created_at DESC);


--
-- Name: realtime_events_user_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX realtime_events_user_created_idx ON public.realtime_events USING btree (user_id, created_at DESC);


--
-- Name: recurring_availability_day_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX recurring_availability_day_idx ON public.recurring_availability USING btree (day_of_week);


--
-- Name: reminders_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX reminders_due_idx ON public.reminders USING btree (status, remind_at);


--
-- Name: reminders_processing_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX reminders_processing_due_idx ON public.reminders USING btree (updated_at) WHERE (status = 'processing'::text);


--
-- Name: support_messages_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX support_messages_created_idx ON public.support_messages USING btree (created_at DESC);


--
-- Name: support_messages_patient_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX support_messages_patient_idx ON public.support_messages USING btree (patient_id, created_at DESC);


--
-- Name: support_messages_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX support_messages_status_idx ON public.support_messages USING btree (status, created_at DESC);


--
-- Name: test_recommendations_patient_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX test_recommendations_patient_idx ON public.test_recommendations USING btree (patient_id, created_at DESC);


--
-- Name: video_offer_usage_appointment_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_offer_usage_appointment_idx ON public.video_offer_usage USING btree (appointment_id);


--
-- Name: video_offer_usage_patient_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_offer_usage_patient_idx ON public.video_offer_usage USING btree (patient_phone, patient_email);


--
-- Name: video_session_events_joined_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_session_events_joined_idx ON public.video_session_events USING btree (joined_at);


--
-- Name: video_session_events_session_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_session_events_session_idx ON public.video_session_events USING btree (session_id);


--
-- Name: video_sessions_meet_url_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_sessions_meet_url_idx ON public.video_sessions USING btree (meet_url) WHERE (meet_url IS NOT NULL);


--
-- Name: video_sessions_vc_no_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX video_sessions_vc_no_uidx ON public.video_sessions USING btree (vc_no) WHERE (vc_no IS NOT NULL);


--
-- Name: website_events_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX website_events_created_idx ON public.website_events USING btree (created_at DESC);


--
-- Name: website_events_name_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX website_events_name_created_idx ON public.website_events USING btree (event_name, created_at DESC);


--
-- Name: website_events_path_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX website_events_path_created_idx ON public.website_events USING btree (path, created_at DESC);


--
-- Name: website_events_session_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX website_events_session_idx ON public.website_events USING btree (session_id, created_at DESC);


--
-- Name: appointments consultation_ensure_on_appointment; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER consultation_ensure_on_appointment AFTER INSERT ON public.appointments FOR EACH ROW EXECUTE FUNCTION public.consultation_ensure_for_appointment();


--
-- Name: consultation_messages consultation_notify_patient; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER consultation_notify_patient AFTER INSERT ON public.consultation_messages FOR EACH ROW EXECUTE FUNCTION public.consultation_notify_patient();


--
-- Name: consultation_messages consultation_touch_conversation; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER consultation_touch_conversation AFTER INSERT ON public.consultation_messages FOR EACH ROW EXECUTE FUNCTION public.consultation_touch_conversation();


--
-- Name: product_reviews product_reviews_refresh_rating; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER product_reviews_refresh_rating AFTER INSERT OR DELETE OR UPDATE ON public.product_reviews FOR EACH ROW EXECUTE FUNCTION public.refresh_product_rating();


--
-- Name: appointments realtime_appointment_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER realtime_appointment_trg AFTER INSERT OR UPDATE ON public.appointments FOR EACH ROW EXECUTE FUNCTION public.handle_realtime_appointment();


--
-- Name: realtime_events realtime_events_purge_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER realtime_events_purge_trg AFTER INSERT ON public.realtime_events FOR EACH STATEMENT EXECUTE FUNCTION public.realtime_events_purge();


--
-- Name: orders realtime_order_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER realtime_order_trg AFTER INSERT OR UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.handle_realtime_order();


--
-- Name: reviews realtime_review_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER realtime_review_trg AFTER INSERT ON public.reviews FOR EACH ROW EXECUTE FUNCTION public.handle_realtime_review();


--
-- Name: support_messages realtime_support_message_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER realtime_support_message_trg AFTER INSERT ON public.support_messages FOR EACH ROW EXECUTE FUNCTION public.handle_realtime_support_message();


--
-- Name: video_sessions realtime_video_session_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER realtime_video_session_trg AFTER INSERT ON public.video_sessions FOR EACH ROW EXECUTE FUNCTION public.handle_realtime_video_session();


--
-- Name: admin_notifications admin_notifications_recipient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_notifications
    ADD CONSTRAINT admin_notifications_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: appointments appointments_offer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.appointments
    ADD CONSTRAINT appointments_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES public.video_offers(id) ON DELETE SET NULL;


--
-- Name: appointments appointments_patient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.appointments
    ADD CONSTRAINT appointments_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: appointments appointments_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.appointments
    ADD CONSTRAINT appointments_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id);


--
-- Name: chat_usage chat_usage_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.chat_usage
    ADD CONSTRAINT chat_usage_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: consultation_attachments consultation_attachments_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_attachments
    ADD CONSTRAINT consultation_attachments_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.consultation_conversations(id) ON DELETE CASCADE;


--
-- Name: consultation_attachments consultation_attachments_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_attachments
    ADD CONSTRAINT consultation_attachments_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.consultation_messages(id) ON DELETE SET NULL;


--
-- Name: consultation_attachments consultation_attachments_uploaded_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_attachments
    ADD CONSTRAINT consultation_attachments_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: consultation_conversations consultation_conversations_appointment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_conversations
    ADD CONSTRAINT consultation_conversations_appointment_id_fkey FOREIGN KEY (appointment_id) REFERENCES public.appointments(id) ON DELETE CASCADE;


--
-- Name: consultation_events consultation_events_actor_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_events
    ADD CONSTRAINT consultation_events_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: consultation_events consultation_events_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_events
    ADD CONSTRAINT consultation_events_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.consultation_conversations(id) ON DELETE CASCADE;


--
-- Name: consultation_events consultation_events_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_events
    ADD CONSTRAINT consultation_events_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.consultation_messages(id) ON DELETE SET NULL;


--
-- Name: consultation_messages consultation_messages_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_messages
    ADD CONSTRAINT consultation_messages_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.consultation_conversations(id) ON DELETE CASCADE;


--
-- Name: consultation_messages consultation_messages_reply_to_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_messages
    ADD CONSTRAINT consultation_messages_reply_to_id_fkey FOREIGN KEY (reply_to_id) REFERENCES public.consultation_messages(id) ON DELETE SET NULL;


--
-- Name: consultation_messages consultation_messages_sender_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_messages
    ADD CONSTRAINT consultation_messages_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: consultation_participants consultation_participants_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_participants
    ADD CONSTRAINT consultation_participants_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.consultation_conversations(id) ON DELETE CASCADE;


--
-- Name: consultation_participants consultation_participants_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_participants
    ADD CONSTRAINT consultation_participants_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: consultation_summaries consultation_summaries_appointment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_summaries
    ADD CONSTRAINT consultation_summaries_appointment_id_fkey FOREIGN KEY (appointment_id) REFERENCES public.appointments(id) ON DELETE CASCADE;


--
-- Name: consultation_summaries consultation_summaries_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_summaries
    ADD CONSTRAINT consultation_summaries_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.consultation_conversations(id) ON DELETE CASCADE;


--
-- Name: consultation_summaries consultation_summaries_doctor_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.consultation_summaries
    ADD CONSTRAINT consultation_summaries_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: custom_availability custom_availability_doctor_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_availability
    ADD CONSTRAINT custom_availability_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: doctor_profile doctor_profile_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.doctor_profile
    ADD CONSTRAINT doctor_profile_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: documents documents_patient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.documents
    ADD CONSTRAINT documents_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: live_sessions live_sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_sessions
    ADD CONSTRAINT live_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: order_items order_items_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;


--
-- Name: order_items order_items_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id);


--
-- Name: order_requests order_requests_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_requests
    ADD CONSTRAINT order_requests_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;


--
-- Name: order_requests order_requests_patient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_requests
    ADD CONSTRAINT order_requests_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: order_status_history order_status_history_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_status_history
    ADD CONSTRAINT order_status_history_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;


--
-- Name: orders orders_delivery_area_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_delivery_area_id_fkey FOREIGN KEY (delivery_area_id) REFERENCES public.delivery_areas(id);


--
-- Name: orders orders_patient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES public.profiles(id);


--
-- Name: patient_notifications patient_notifications_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patient_notifications
    ADD CONSTRAINT patient_notifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: product_images product_images_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_images
    ADD CONSTRAINT product_images_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE CASCADE;


--
-- Name: product_reviews product_reviews_patient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_reviews
    ADD CONSTRAINT product_reviews_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: product_reviews product_reviews_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_reviews
    ADD CONSTRAINT product_reviews_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE CASCADE;


--
-- Name: profiles profiles_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: realtime_events realtime_events_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.realtime_events
    ADD CONSTRAINT realtime_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: recurring_availability recurring_availability_doctor_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recurring_availability
    ADD CONSTRAINT recurring_availability_doctor_id_fkey FOREIGN KEY (doctor_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: reminders reminders_appointment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reminders
    ADD CONSTRAINT reminders_appointment_id_fkey FOREIGN KEY (appointment_id) REFERENCES public.appointments(id) ON DELETE CASCADE;


--
-- Name: reviews reviews_patient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reviews
    ADD CONSTRAINT reviews_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: support_messages support_messages_patient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_messages
    ADD CONSTRAINT support_messages_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: support_messages support_messages_related_appointment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_messages
    ADD CONSTRAINT support_messages_related_appointment_id_fkey FOREIGN KEY (related_appointment_id) REFERENCES public.appointments(id) ON DELETE SET NULL;


--
-- Name: support_messages support_messages_related_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_messages
    ADD CONSTRAINT support_messages_related_order_id_fkey FOREIGN KEY (related_order_id) REFERENCES public.orders(id) ON DELETE SET NULL;


--
-- Name: test_recommendations test_recommendations_patient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.test_recommendations
    ADD CONSTRAINT test_recommendations_patient_id_fkey FOREIGN KEY (patient_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: video_offer_usage video_offer_usage_appointment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_offer_usage
    ADD CONSTRAINT video_offer_usage_appointment_id_fkey FOREIGN KEY (appointment_id) REFERENCES public.appointments(id) ON DELETE CASCADE;


--
-- Name: video_offer_usage video_offer_usage_offer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_offer_usage
    ADD CONSTRAINT video_offer_usage_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES public.video_offers(id) ON DELETE CASCADE;


--
-- Name: video_session_events video_session_events_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_session_events
    ADD CONSTRAINT video_session_events_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.video_sessions(id) ON DELETE CASCADE;


--
-- Name: video_sessions video_sessions_appointment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_sessions
    ADD CONSTRAINT video_sessions_appointment_id_fkey FOREIGN KEY (appointment_id) REFERENCES public.appointments(id);


--
-- Name: website_events website_events_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_events
    ADD CONSTRAINT website_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: availability Anyone can view availability; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can view availability" ON public.availability FOR SELECT USING (true);


--
-- Name: products Anyone can view products; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can view products" ON public.products FOR SELECT USING (true);


--
-- Name: services Anyone can view services; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can view services" ON public.services FOR SELECT USING (true);


--
-- Name: videos Anyone can view videos; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can view videos" ON public.videos FOR SELECT USING (true);


--
-- Name: appointments Doctors and admins manage appointments; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Doctors and admins manage appointments" ON public.appointments TO authenticated USING (public.is_admin_or_doctor()) WITH CHECK (public.is_admin_or_doctor());


--
-- Name: availability Doctors and admins manage availability; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Doctors and admins manage availability" ON public.availability TO authenticated USING (public.is_admin_or_doctor()) WITH CHECK (public.is_admin_or_doctor());


--
-- Name: order_items Doctors and admins manage order items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Doctors and admins manage order items" ON public.order_items TO authenticated USING (public.is_admin_or_doctor()) WITH CHECK (public.is_admin_or_doctor());


--
-- Name: orders Doctors and admins manage orders; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Doctors and admins manage orders" ON public.orders TO authenticated USING (public.is_admin_or_doctor()) WITH CHECK (public.is_admin_or_doctor());


--
-- Name: products Doctors and admins manage products; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Doctors and admins manage products" ON public.products TO authenticated USING (public.is_admin_or_doctor()) WITH CHECK (public.is_admin_or_doctor());


--
-- Name: video_sessions Doctors and admins manage video sessions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Doctors and admins manage video sessions" ON public.video_sessions TO authenticated USING (public.is_admin_or_doctor()) WITH CHECK (public.is_admin_or_doctor());


--
-- Name: videos Doctors and admins manage videos; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Doctors and admins manage videos" ON public.videos TO authenticated USING (public.is_admin_or_doctor()) WITH CHECK (public.is_admin_or_doctor());


--
-- Name: appointments Patients can create appointments; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Patients can create appointments" ON public.appointments FOR INSERT TO authenticated WITH CHECK ((auth.uid() = patient_id));


--
-- Name: orders Patients can create orders; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Patients can create orders" ON public.orders FOR INSERT TO authenticated WITH CHECK ((patient_id = auth.uid()));


--
-- Name: order_items Patients can view own order items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Patients can view own order items" ON public.order_items FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.orders
  WHERE ((orders.id = order_items.order_id) AND (orders.patient_id = auth.uid())))));


--
-- Name: orders Patients can view own orders; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Patients can view own orders" ON public.orders FOR SELECT TO authenticated USING ((patient_id = auth.uid()));


--
-- Name: video_sessions Patients can view own video sessions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Patients can view own video sessions" ON public.video_sessions FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.appointments
  WHERE ((appointments.id = video_sessions.appointment_id) AND (appointments.patient_id = auth.uid())))));


--
-- Name: appointments Patients can view their own appointments; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Patients can view their own appointments" ON public.appointments FOR SELECT TO authenticated USING ((patient_id = auth.uid()));


--
-- Name: profiles Users can insert their own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can insert their own profile" ON public.profiles FOR INSERT TO authenticated WITH CHECK ((auth.uid() = id));


--
-- Name: profiles Users can update their own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update their own profile" ON public.profiles FOR UPDATE TO authenticated USING ((auth.uid() = id)) WITH CHECK ((auth.uid() = id));


--
-- Name: profiles Users can view their own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own profile" ON public.profiles FOR SELECT TO authenticated USING ((auth.uid() = id));


--
-- Name: admin_notifications; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.admin_notifications ENABLE ROW LEVEL SECURITY;

--
-- Name: admin_notifications admin_notifications_read_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY admin_notifications_read_admin ON public.admin_notifications FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: admin_notifications admin_notifications_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY admin_notifications_read_own ON public.admin_notifications FOR SELECT TO authenticated USING ((recipient_id = auth.uid()));


--
-- Name: admin_notifications admin_notifications_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY admin_notifications_update_own ON public.admin_notifications FOR UPDATE TO authenticated USING ((recipient_id = auth.uid())) WITH CHECK ((recipient_id = auth.uid()));


--
-- Name: appointments; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;

--
-- Name: appointments appointments_admin_delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY appointments_admin_delete ON public.appointments FOR DELETE TO authenticated USING (public.is_admin());


--
-- Name: appointments appointments_admin_update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY appointments_admin_update ON public.appointments FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: appointments appointments_insert_guest; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY appointments_insert_guest ON public.appointments FOR INSERT TO anon WITH CHECK ((patient_id IS NULL));


--
-- Name: appointments appointments_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY appointments_insert_own ON public.appointments FOR INSERT TO authenticated WITH CHECK ((patient_id = auth.uid()));


--
-- Name: appointments appointments_read_all_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY appointments_read_all_admin ON public.appointments FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: appointments appointments_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY appointments_read_own ON public.appointments FOR SELECT TO authenticated USING ((patient_id = auth.uid()));


--
-- Name: availability; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.availability ENABLE ROW LEVEL SECURITY;

--
-- Name: availability availability_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY availability_admin_write ON public.availability TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: availability availability_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY availability_read_public ON public.availability FOR SELECT TO authenticated, anon USING (true);


--
-- Name: chat_usage; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.chat_usage ENABLE ROW LEVEL SECURITY;

--
-- Name: chat_usage chat_usage_admin_select; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY chat_usage_admin_select ON public.chat_usage FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: conditions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.conditions ENABLE ROW LEVEL SECURITY;

--
-- Name: conditions conditions_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY conditions_admin_write ON public.conditions TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: conditions conditions_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY conditions_read_public ON public.conditions FOR SELECT TO authenticated, anon USING (true);


--
-- Name: consultation_attachments; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.consultation_attachments ENABLE ROW LEVEL SECURITY;

--
-- Name: consultation_attachments consultation_attachments_delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_attachments_delete ON public.consultation_attachments FOR DELETE TO authenticated USING (public.is_admin());


--
-- Name: consultation_attachments consultation_attachments_insert; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_attachments_insert ON public.consultation_attachments FOR INSERT TO authenticated WITH CHECK (((uploaded_by = auth.uid()) AND (EXISTS ( SELECT 1
   FROM public.consultation_participants p
  WHERE ((p.conversation_id = consultation_attachments.conversation_id) AND (p.user_id = auth.uid())))) AND (EXISTS ( SELECT 1
   FROM public.consultation_conversations c
  WHERE ((c.id = consultation_attachments.conversation_id) AND (c.status = 'active'::text))))));


--
-- Name: consultation_attachments consultation_attachments_select; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_attachments_select ON public.consultation_attachments FOR SELECT TO authenticated USING ((public.is_admin() OR (EXISTS ( SELECT 1
   FROM public.consultation_participants p
  WHERE ((p.conversation_id = consultation_attachments.conversation_id) AND (p.user_id = auth.uid()))))));


--
-- Name: consultation_attachments consultation_attachments_update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_attachments_update ON public.consultation_attachments FOR UPDATE TO authenticated USING ((public.is_admin() OR ((uploaded_by = auth.uid()) AND (deleted_at IS NULL)))) WITH CHECK ((public.is_admin() OR ((uploaded_by = auth.uid()) AND (deleted_at IS NULL))));


--
-- Name: consultation_conversations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.consultation_conversations ENABLE ROW LEVEL SECURITY;

--
-- Name: consultation_conversations consultation_conversations_select_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_conversations_select_admin ON public.consultation_conversations FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: consultation_conversations consultation_conversations_select_participant; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_conversations_select_participant ON public.consultation_conversations FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.consultation_participants p
  WHERE ((p.conversation_id = consultation_conversations.id) AND (p.user_id = auth.uid())))));


--
-- Name: consultation_conversations consultation_conversations_update_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_conversations_update_admin ON public.consultation_conversations FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK ((status = ANY (ARRAY['active'::text, 'read_only'::text])));


--
-- Name: consultation_events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.consultation_events ENABLE ROW LEVEL SECURITY;

--
-- Name: consultation_events consultation_events_insert_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_events_insert_admin ON public.consultation_events FOR INSERT TO authenticated WITH CHECK (public.is_admin());


--
-- Name: consultation_events consultation_events_select; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_events_select ON public.consultation_events FOR SELECT TO authenticated USING ((public.is_admin() OR (EXISTS ( SELECT 1
   FROM public.consultation_participants p
  WHERE ((p.conversation_id = consultation_events.conversation_id) AND (p.user_id = auth.uid()))))));


--
-- Name: consultation_messages; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.consultation_messages ENABLE ROW LEVEL SECURITY;

--
-- Name: consultation_messages consultation_messages_delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_messages_delete ON public.consultation_messages FOR DELETE TO authenticated USING (public.is_admin());


--
-- Name: consultation_messages consultation_messages_insert; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_messages_insert ON public.consultation_messages FOR INSERT TO authenticated WITH CHECK (((sender_id = auth.uid()) AND (message_type = ANY (ARRAY['text'::text, 'file'::text])) AND ((message_type <> 'text'::text) OR (length(btrim(body)) > 0)) AND (sender_role = ( SELECT
        CASE
            WHEN (pr.role = 'patient'::text) THEN 'patient'::text
            ELSE 'doctor'::text
        END AS "case"
   FROM public.profiles pr
  WHERE (pr.id = auth.uid()))) AND (EXISTS ( SELECT 1
   FROM public.consultation_participants p
  WHERE ((p.conversation_id = consultation_messages.conversation_id) AND (p.user_id = auth.uid())))) AND (EXISTS ( SELECT 1
   FROM public.consultation_conversations c
  WHERE ((c.id = consultation_messages.conversation_id) AND (c.status = 'active'::text))))));


--
-- Name: consultation_messages consultation_messages_select; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_messages_select ON public.consultation_messages FOR SELECT TO authenticated USING ((public.is_admin() OR (EXISTS ( SELECT 1
   FROM public.consultation_participants p
  WHERE ((p.conversation_id = consultation_messages.conversation_id) AND (p.user_id = auth.uid()))))));


--
-- Name: consultation_messages consultation_messages_update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_messages_update ON public.consultation_messages FOR UPDATE TO authenticated USING ((public.is_admin() OR ((sender_id = auth.uid()) AND (deleted_at IS NULL)))) WITH CHECK ((public.is_admin() OR ((sender_id = auth.uid()) AND (deleted_at IS NULL))));


--
-- Name: consultation_participants; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.consultation_participants ENABLE ROW LEVEL SECURITY;

--
-- Name: consultation_participants consultation_participants_select; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_participants_select ON public.consultation_participants FOR SELECT TO authenticated USING (((user_id = auth.uid()) OR public.is_admin()));


--
-- Name: consultation_participants consultation_participants_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_participants_update_own ON public.consultation_participants FOR UPDATE TO authenticated USING ((user_id = auth.uid())) WITH CHECK ((user_id = auth.uid()));


--
-- Name: consultation_summaries; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.consultation_summaries ENABLE ROW LEVEL SECURITY;

--
-- Name: consultation_summaries consultation_summaries_delete_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_summaries_delete_admin ON public.consultation_summaries FOR DELETE TO authenticated USING (public.is_admin());


--
-- Name: consultation_summaries consultation_summaries_insert_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_summaries_insert_admin ON public.consultation_summaries FOR INSERT TO authenticated WITH CHECK (public.is_admin());


--
-- Name: consultation_summaries consultation_summaries_select; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_summaries_select ON public.consultation_summaries FOR SELECT TO authenticated USING ((public.is_admin() OR (EXISTS ( SELECT 1
   FROM public.consultation_participants p
  WHERE ((p.conversation_id = consultation_summaries.conversation_id) AND (p.user_id = auth.uid()))))));


--
-- Name: consultation_summaries consultation_summaries_update_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY consultation_summaries_update_admin ON public.consultation_summaries FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK ((status = ANY (ARRAY['draft'::text, 'final'::text])));


--
-- Name: custom_availability; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_availability ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_availability custom_availability_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY custom_availability_admin_write ON public.custom_availability TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: custom_availability custom_availability_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY custom_availability_read_public ON public.custom_availability FOR SELECT TO authenticated, anon USING (true);


--
-- Name: delivery_areas; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.delivery_areas ENABLE ROW LEVEL SECURITY;

--
-- Name: delivery_areas delivery_areas_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY delivery_areas_admin_write ON public.delivery_areas TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: delivery_areas delivery_areas_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY delivery_areas_read_public ON public.delivery_areas FOR SELECT TO authenticated, anon USING (true);


--
-- Name: doctor_profile; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.doctor_profile ENABLE ROW LEVEL SECURITY;

--
-- Name: doctor_profile doctor_profile_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY doctor_profile_admin_write ON public.doctor_profile TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: doctor_profile doctor_profile_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY doctor_profile_read_public ON public.doctor_profile FOR SELECT TO authenticated, anon USING (true);


--
-- Name: documents; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;

--
-- Name: documents documents_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY documents_delete_own ON public.documents FOR DELETE TO authenticated USING ((patient_id = auth.uid()));


--
-- Name: documents documents_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY documents_insert_own ON public.documents FOR INSERT TO authenticated WITH CHECK ((patient_id = auth.uid()));


--
-- Name: documents documents_read_all_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY documents_read_all_admin ON public.documents FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: documents documents_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY documents_read_own ON public.documents FOR SELECT TO authenticated USING ((patient_id = auth.uid()));


--
-- Name: faqs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.faqs ENABLE ROW LEVEL SECURITY;

--
-- Name: faqs faqs_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY faqs_admin_write ON public.faqs TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: faqs faqs_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY faqs_read_public ON public.faqs FOR SELECT TO authenticated, anon USING (true);


--
-- Name: live_sessions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.live_sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: live_sessions live_sessions_read_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY live_sessions_read_admin ON public.live_sessions FOR SELECT USING (public.is_admin());


--
-- Name: order_items; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;

--
-- Name: order_items order_items_admin_all; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY order_items_admin_all ON public.order_items TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: order_items order_items_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY order_items_read_own ON public.order_items FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.id = order_items.order_id) AND (o.patient_id = auth.uid())))));


--
-- Name: order_requests; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.order_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: order_requests order_requests_admin_all; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY order_requests_admin_all ON public.order_requests TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: order_requests order_requests_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY order_requests_insert_own ON public.order_requests FOR INSERT TO authenticated WITH CHECK ((patient_id = auth.uid()));


--
-- Name: order_requests order_requests_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY order_requests_read_own ON public.order_requests FOR SELECT TO authenticated USING ((patient_id = auth.uid()));


--
-- Name: order_status_history; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.order_status_history ENABLE ROW LEVEL SECURITY;

--
-- Name: order_status_history order_status_history_admin_all; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY order_status_history_admin_all ON public.order_status_history TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: order_status_history order_status_history_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY order_status_history_read_own ON public.order_status_history FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.orders o
  WHERE ((o.id = order_status_history.order_id) AND (o.patient_id = auth.uid())))));


--
-- Name: orders; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

--
-- Name: orders orders_admin_all; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY orders_admin_all ON public.orders TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: orders orders_read_all_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY orders_read_all_admin ON public.orders FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: orders orders_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY orders_read_own ON public.orders FOR SELECT TO authenticated USING ((patient_id = auth.uid()));


--
-- Name: patient_notifications; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.patient_notifications ENABLE ROW LEVEL SECURITY;

--
-- Name: patient_notifications patient_notifications_delete_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY patient_notifications_delete_own ON public.patient_notifications FOR DELETE TO authenticated USING ((user_id = auth.uid()));


--
-- Name: patient_notifications patient_notifications_read_all_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY patient_notifications_read_all_admin ON public.patient_notifications FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: patient_notifications patient_notifications_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY patient_notifications_read_own ON public.patient_notifications FOR SELECT TO authenticated USING ((user_id = auth.uid()));


--
-- Name: patient_notifications patient_notifications_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY patient_notifications_update_own ON public.patient_notifications FOR UPDATE TO authenticated USING ((user_id = auth.uid())) WITH CHECK ((user_id = auth.uid()));


--
-- Name: payment_methods; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.payment_methods ENABLE ROW LEVEL SECURITY;

--
-- Name: payment_methods payment_methods_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY payment_methods_admin_write ON public.payment_methods TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: payment_methods payment_methods_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY payment_methods_read_public ON public.payment_methods FOR SELECT TO authenticated, anon USING (true);


--
-- Name: product_images; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.product_images ENABLE ROW LEVEL SECURITY;

--
-- Name: product_images product_images_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY product_images_admin_write ON public.product_images USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: product_images product_images_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY product_images_read_public ON public.product_images FOR SELECT USING (true);


--
-- Name: product_reviews; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.product_reviews ENABLE ROW LEVEL SECURITY;

--
-- Name: product_reviews product_reviews_admin_all; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY product_reviews_admin_all ON public.product_reviews TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: product_reviews product_reviews_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY product_reviews_insert_own ON public.product_reviews FOR INSERT TO authenticated WITH CHECK (((patient_id = auth.uid()) AND (status = 'pending'::text) AND (is_active = false)));


--
-- Name: product_reviews product_reviews_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY product_reviews_read_own ON public.product_reviews FOR SELECT TO authenticated USING ((patient_id = auth.uid()));


--
-- Name: product_reviews product_reviews_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY product_reviews_read_public ON public.product_reviews FOR SELECT TO authenticated, anon USING (((is_active = true) AND (status = 'approved'::text)));


--
-- Name: products; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;

--
-- Name: products products_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY products_admin_write ON public.products TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: products products_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY products_read_public ON public.products FOR SELECT TO authenticated, anon USING (true);


--
-- Name: profiles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

--
-- Name: profiles profiles_insert_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY profiles_insert_own ON public.profiles FOR INSERT TO authenticated WITH CHECK (((id = auth.uid()) AND ((role IS NULL) OR (role = 'patient'::text))));


--
-- Name: profiles profiles_read_all_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY profiles_read_all_admin ON public.profiles FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: profiles profiles_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY profiles_read_own ON public.profiles FOR SELECT TO authenticated USING ((id = auth.uid()));


--
-- Name: profiles profiles_update_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY profiles_update_own ON public.profiles FOR UPDATE TO authenticated USING ((id = auth.uid())) WITH CHECK (((id = auth.uid()) AND ((role IS NULL) OR (role = 'patient'::text) OR public.is_admin())));


--
-- Name: realtime_events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.realtime_events ENABLE ROW LEVEL SECURITY;

--
-- Name: realtime_events realtime_events_read_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY realtime_events_read_admin ON public.realtime_events FOR SELECT USING (public.is_admin());


--
-- Name: realtime_events realtime_events_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY realtime_events_read_own ON public.realtime_events FOR SELECT TO authenticated USING (((scope = 'patient'::text) AND (user_id = auth.uid())));


--
-- Name: recurring_availability; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.recurring_availability ENABLE ROW LEVEL SECURITY;

--
-- Name: recurring_availability recurring_availability_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY recurring_availability_admin_write ON public.recurring_availability TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: recurring_availability recurring_availability_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY recurring_availability_read_public ON public.recurring_availability FOR SELECT TO authenticated, anon USING (true);


--
-- Name: reminders; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.reminders ENABLE ROW LEVEL SECURITY;

--
-- Name: reminders reminders_admin_all; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reminders_admin_all ON public.reminders TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: reviews; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.reviews ENABLE ROW LEVEL SECURITY;

--
-- Name: reviews reviews_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reviews_admin_write ON public.reviews TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: reviews reviews_insert_patient; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reviews_insert_patient ON public.reviews FOR INSERT TO authenticated WITH CHECK (((patient_id = auth.uid()) AND (status = 'pending'::text) AND (is_active = false)));


--
-- Name: reviews reviews_read_all_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reviews_read_all_admin ON public.reviews FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: reviews reviews_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY reviews_read_public ON public.reviews FOR SELECT TO authenticated, anon USING (((is_active = true) AND (status = 'approved'::text)));


--
-- Name: services; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.services ENABLE ROW LEVEL SECURITY;

--
-- Name: services services_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY services_admin_write ON public.services TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: services services_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY services_read_public ON public.services FOR SELECT TO authenticated, anon USING (true);


--
-- Name: store_settings; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.store_settings ENABLE ROW LEVEL SECURITY;

--
-- Name: store_settings store_settings_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY store_settings_admin_write ON public.store_settings TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: store_settings store_settings_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY store_settings_read_public ON public.store_settings FOR SELECT TO authenticated, anon USING (true);


--
-- Name: support_messages; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.support_messages ENABLE ROW LEVEL SECURITY;

--
-- Name: support_messages support_messages_admin_all; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY support_messages_admin_all ON public.support_messages TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: support_messages support_messages_insert_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY support_messages_insert_public ON public.support_messages FOR INSERT TO authenticated, anon WITH CHECK (((patient_id IS NULL) OR ((auth.role() <> 'anon'::text) AND (patient_id = auth.uid()))));


--
-- Name: support_messages support_messages_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY support_messages_read_own ON public.support_messages FOR SELECT TO authenticated USING (((patient_id IS NOT NULL) AND (patient_id = auth.uid())));


--
-- Name: test_recommendations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.test_recommendations ENABLE ROW LEVEL SECURITY;

--
-- Name: test_recommendations test_recommendations_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY test_recommendations_admin_write ON public.test_recommendations TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: test_recommendations test_recommendations_read_all_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY test_recommendations_read_all_admin ON public.test_recommendations FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: test_recommendations test_recommendations_read_own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY test_recommendations_read_own ON public.test_recommendations FOR SELECT TO authenticated USING ((patient_id = auth.uid()));


--
-- Name: video_offer_usage; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.video_offer_usage ENABLE ROW LEVEL SECURITY;

--
-- Name: video_offer_usage video_offer_usage_admin_all; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY video_offer_usage_admin_all ON public.video_offer_usage TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: video_offers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.video_offers ENABLE ROW LEVEL SECURITY;

--
-- Name: video_offers video_offers_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY video_offers_admin_write ON public.video_offers TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: video_offers video_offers_read_public; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY video_offers_read_public ON public.video_offers FOR SELECT TO authenticated, anon USING (true);


--
-- Name: video_session_events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.video_session_events ENABLE ROW LEVEL SECURITY;

--
-- Name: video_sessions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.video_sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: video_sessions video_sessions_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY video_sessions_admin_write ON public.video_sessions TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: video_sessions video_sessions_read_all_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY video_sessions_read_all_admin ON public.video_sessions FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: video_sessions video_sessions_read_patient; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY video_sessions_read_patient ON public.video_sessions FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM public.appointments a
  WHERE ((a.id = video_sessions.appointment_id) AND (a.patient_id = auth.uid())))));


--
-- Name: videos; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.videos ENABLE ROW LEVEL SECURITY;

--
-- Name: videos videos_admin_write; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY videos_admin_write ON public.videos TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());


--
-- Name: videos videos_read_all_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY videos_read_all_admin ON public.videos FOR SELECT TO authenticated USING (public.is_admin());


--
-- Name: videos videos_read_published; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY videos_read_published ON public.videos FOR SELECT TO authenticated, anon USING ((is_published = true));


--
-- Name: website_events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.website_events ENABLE ROW LEVEL SECURITY;

--
-- Name: website_events website_events_read_admin; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY website_events_read_admin ON public.website_events FOR SELECT USING (public.is_admin());


--
-- PostgreSQL database dump complete
--

\unrestrict 5gfnlVVGbYxhFOrX7qbHe9bZYkAOdKzP9EwfCeK6cMPizwQrRp9mfrepIemNFaD

