-- Sunday automation must only process the Monday immediately ahead. A week
-- without trips is a school break, not a reason to jump to another week.
-- The two existing Sunday cron schedules remain in place.

create or replace function public.scheduled_carpool_weeks(p_sunday date)
returns setof public.weeks
language sql
stable
set search_path = public
as $$
  select w.*
  from public.weeks w
  where w.starts_on = p_sunday + 1
    and exists (select 1 from public.trips t where t.week_id = w.id);
$$;

revoke all on function public.scheduled_carpool_weeks(date) from public, anon, authenticated;

create or replace function public.generate_schedule_cron()
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_secret text;
  v_base_url text;
  v_week record;
begin
  select decrypted_secret into v_secret
  from vault.decrypted_secrets where name = 'cron_secret' limit 1;
  if v_secret is null then return; end if;

  select decrypted_secret into v_base_url
  from vault.decrypted_secrets where name = 'cron_edge_base_url' limit 1;
  if v_base_url is null then return; end if;

  for v_week in
    select w.id as week_id, w.group_id
    from public.scheduled_carpool_weeks((now() at time zone 'America/Los_Angeles')::date) w
    where now() >= coalesce(w.checkin_deadline,
      (w.starts_on - 2 + time '23:59') at time zone 'America/Los_Angeles')
  loop
    perform net.http_post(
      url := v_base_url || '/generate-schedule',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_secret
      ),
      body := jsonb_build_object('weekId', v_week.week_id, 'source', 'cron'),
      timeout_milliseconds := 120000
    );
  end loop;
end;
$$;

revoke all on function public.generate_schedule_cron() from public, authenticated;

create or replace function public.auto_publish_sunday()
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_secret text;
  v_base_url text;
  v_week record;
  v_version record;
  v_result jsonb;
begin
  select decrypted_secret into v_secret
  from vault.decrypted_secrets where name = 'cron_secret' limit 1;
  if v_secret is null then return; end if;

  select decrypted_secret into v_base_url
  from vault.decrypted_secrets where name = 'cron_edge_base_url' limit 1;
  if v_base_url is null then return; end if;

  for v_week in
    select w.id as week_id, w.group_id,
      coalesce(w.checkin_deadline,
        (w.starts_on - 2 + time '23:59') at time zone 'America/Los_Angeles') as checkin_deadline
    from public.scheduled_carpool_weeks((now() at time zone 'America/Los_Angeles')::date) w
    where now() >= coalesce(w.confirmation_deadline,
      (w.starts_on - 1 + time '19:00') at time zone 'America/Los_Angeles')
  loop
    select id, status, generated_at into v_version
    from public.schedule_versions
    where week_id = v_week.week_id and group_id = v_week.group_id
    order by version_number desc
    limit 1;

    -- A failed generation must not cause an old or partially written draft
    -- to be published. The generator records schedule_generated at completion.
    if not found or v_version.status <> 'draft'
      or v_version.generated_at < v_week.checkin_deadline
      or not exists (
        select 1 from public.audit_events a
        where a.group_id = v_week.group_id
          and a.entity_type = 'schedule_version'
          and a.entity_id = v_version.id::text
          and a.action = 'schedule_generated'
      ) then
      continue;
    end if;

    select public.publish_schedule_internal(v_week.group_id, v_version.id, null) into v_result;
    if v_result->>'success' is distinct from 'true' then
      raise notice 'Automatic publication failed for week %', v_week.week_id;
      continue;
    end if;

    perform net.http_post(
      url := v_base_url || '/send-push',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_secret
      ),
      body := jsonb_build_object('type', 'published', 'version_id', v_version.id),
      timeout_milliseconds := 120000
    );
  end loop;
end;
$$;

revoke all on function public.auto_publish_sunday() from public, authenticated;

-- The check-in reminder jobs already run on Saturdays. Gate the shared
-- dispatch as well so a fully closed week produces no notification even
-- before an updated send-push is deployed. The Edge Function separately
-- filters weeks per group for groups with different school calendars.
create or replace function public.send_school_week_checkin_reminder(p_title text, p_body text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_secret text;
  v_base_url text;
begin
  if not exists (
    select 1 from public.scheduled_carpool_weeks((now() at time zone 'America/Los_Angeles')::date + 1)
  ) then
    return;
  end if;

  select decrypted_secret into v_secret
  from vault.decrypted_secrets where name = 'cron_secret' limit 1;
  if v_secret is null then return; end if;

  select decrypted_secret into v_base_url
  from vault.decrypted_secrets where name = 'cron_edge_base_url' limit 1;
  if v_base_url is null then return; end if;

  perform net.http_post(
    url := v_base_url || '/send-push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_secret
    ),
    body := jsonb_build_object('type', 'checkin_reminder', 'title', p_title, 'body', p_body),
    timeout_milliseconds := 120000
  );
end;
$$;

revoke all on function public.send_school_week_checkin_reminder(text, text) from public, anon, authenticated;

create or replace function public.send_checkin_reminder_9am()
returns void language sql security definer set search_path = public, extensions
as $$
  select public.send_school_week_checkin_reminder('Time to check in for next week',
    'Check in for next week — deadline Saturday midnight.');
$$;

create or replace function public.send_checkin_reminder_6pm()
returns void language sql security definer set search_path = public, extensions
as $$
  select public.send_school_week_checkin_reminder('Check-in deadline tonight',
    'Submit your check-in by Saturday midnight.');
$$;

create or replace function public.send_checkin_reminder_11pm()
returns void language sql security definer set search_path = public, extensions
as $$
  select public.send_school_week_checkin_reminder('1 hour left to check in',
    'Submit your check-in now — deadline in 1 hour.');
$$;

revoke all on function public.send_checkin_reminder_9am() from public, authenticated;
revoke all on function public.send_checkin_reminder_6pm() from public, authenticated;
revoke all on function public.send_checkin_reminder_11pm() from public, authenticated;
