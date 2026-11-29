# Connecting MathSprint to Supabase and the Mawari CMS

A step-by-step guide for saving student scores from MathSprint to the Mawari Supabase database
and viewing them in the Mawari CMS.

**Decisions this guide is built on**

| Topic | Decision |
|---|---|
| Linking a phone to a student | A teacher creates a one-time **link code** in the CMS, and the student types it once in MathSprint |
| Data saved | **Daily totals**, **every answer**, **reward redemptions** |
| Official point total | **The server recalculates** points (including the 400/day limit). The phone only reports what happened |
| Offline | MathSprint keeps working offline and uploads when back online |

---

## 0. The big picture

```
CMS (staff, logged in)              Supabase (Postgres)                     MathSprint (student phone, no login)
──────────────────────              ───────────────────                     ────────────────────────────────────
Siswa → "Hubungkan Math Sprint" ──► create_math_sprint_link_code()
shows code  ABCD-2345                 stores only a hash, valid 15 min
                                                                            Data & Profil → types ABCD-2345
                                      link_math_sprint_device(code)   ◄──── (once)
                                      → returns a device token        ────► token saved on the phone
                                                                            every answer → outbox (offline OK)
                                      sync_math_sprint(token, …)      ◄──── uploads the outbox when online
                                      • token → which student
                                      • skips duplicates (retry-safe)
                                      • recalculates points + 400/day cap
                                      • returns the official total    ────► phone shows the server's total
Math Sprint page  ◄── reads tables with normal staff RLS
(rankings, daily chart, every answer, honesty flags, redemptions, devices)
```

**Three rules keep this safe, even though the MathSprint code is public:**

1. **The phone never touches tables.** It can only call two database functions, `link_math_sprint_device` and
   `sync_math_sprint`, using the *publishable* key. RLS blocks everything else for anonymous callers.
2. **Secrets are stored only as hashes.** Link codes and device tokens are saved as SHA-256 hashes, so even
   someone who can read the tables can't reuse them.
3. **The server decides the points.** A tampered phone can at most report fake answers, and the 400/day limit
   is enforced on the server, so the damage stays limited. The teacher's 5-question Tes Verifikasi remains the
   honesty check.

> **In the real world:** this is how most mobile games and learning apps with leaderboards work. The app is a
> "witness" that reports events, and the server is the "referee" that turns events into scores. Banks use the
> same idea: your banking app asks for a transfer, and the bank's server decides whether it happens.

### Build order

1. **Database:** add one migration file to `mawari-cms` and run it in the Supabase SQL editor (Section 1).
2. **Test it in the SQL editor** before writing any app code (Section 2).
3. **CMS:** add the link code button and the Math Sprint page (Section 3).
4. **MathSprint:** add linking, the outbox, and sync (Section 4).
5. **Pilot:** try it with one student and one teacher for a week, then roll it out (Section 5).

---

## 1. Database (in `mawari-cms`)

Following the CMS conventions in its `CLAUDE.md`: add a **new** file (never edit an applied one) and run it by
hand in the Supabase SQL editor.

**File:** `supabase/migrations/20261129000000_math_sprint.sql`

> **Concepts used here**
> - **RLS (Row Level Security):** rules inside Postgres that decide who can read or write each row. *Real world:*
>   it's how one Supabase database safely serves both staff and the public. Each request is checked by the
>   database itself, not only by the app.
> - **`security definer` function:** runs with the function owner's rights, so it can write to tables the
>   caller can't. It's the database version of a bank teller: you can't walk into the vault, but the teller can,
>   following strict rules. Always set `search_path = ''` and check every input.
> - **Idempotency key:** each answer gets an `id` (UUID) created on the phone. If the upload is retried after a
>   bad connection, the server sees the same `id` and skips it. *Real world:* payment systems like Stripe use
>   this so a double-tapped "Pay" button never charges twice.

```sql
-- Math Sprint: scores from the MathSprint student app (public, no login).
-- Run after 20261013100000_payment_statuses.sql.
--
-- The student app never reads or writes these tables. With the publishable
-- (anon) key it can only call:
--   link_math_sprint_device(code)                 one-time code -> device token
--   sync_math_sprint(token, answers, redemptions) upload; server recalculates points
-- Staff (authenticated) read everything with the usual "signed-in can select"
-- policies. Codes and tokens are stored only as SHA-256 hashes.

create extension if not exists pgcrypto with schema extensions;

-- Link codes ---------------------------------------------------------------

create table public.math_sprint_link_codes (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.students (id) on delete cascade,
  code_hash text not null unique,
  created_by uuid not null references public.profiles (id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index math_sprint_link_codes_student_id_idx
  on public.math_sprint_link_codes (student_id);

-- Devices (one row per linked phone) ---------------------------------------

create table public.math_sprint_devices (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.students (id) on delete cascade,
  token_hash text not null unique,
  linked_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  last_sync_at timestamptz,
  revoked_at timestamptz
);

create index math_sprint_devices_student_id_idx
  on public.math_sprint_devices (student_id);

-- Running totals per student (the official balance) ------------------------

create table public.math_sprint_progress (
  student_id uuid primary key references public.students (id) on delete cascade,
  points integer not null default 0 check (points >= 0),
  streak integer not null default 0,
  best_streak integer not null default 0,
  total_answered integer not null default 0,
  total_correct integer not null default 0,
  last_answer_at timestamptz,
  updated_at timestamptz not null default now()
);

-- Every practice answer ----------------------------------------------------

create table public.math_sprint_answers (
  -- Generated on the phone, so retried uploads are skipped, not double counted.
  id uuid primary key,
  student_id uuid not null references public.students (id) on delete cascade,
  device_id uuid not null references public.math_sprint_devices (id) on delete cascade,
  answered_at timestamptz not null,
  -- WIB calendar day; the 400/day cap is per play_date.
  play_date date not null,
  tier smallint not null check (tier between 1 and 4),
  topic text not null check (char_length(topic) <= 60),
  question text not null check (char_length(question) <= 80),
  correct_answer numeric not null,
  -- null = time ran out.
  given_answer numeric,
  is_correct boolean not null,
  time_sec numeric(4, 1) not null check (time_sec between 0 and 15),
  -- Calculated by sync_math_sprint, never taken from the phone.
  points smallint not null default 0,
  created_at timestamptz not null default now()
);

create index math_sprint_answers_student_date_idx
  on public.math_sprint_answers (student_id, play_date);
create index math_sprint_answers_student_answered_idx
  on public.math_sprint_answers (student_id, answered_at desc);

-- Reward redemptions (approved on the phone with the teacher PIN) ----------

create table public.math_sprint_redemptions (
  id uuid primary key,
  student_id uuid not null references public.students (id) on delete cascade,
  device_id uuid not null references public.math_sprint_devices (id) on delete cascade,
  reward_name text not null check (char_length(btrim(reward_name)) between 1 and 100),
  reward_icon text not null default '' check (char_length(reward_icon) <= 8),
  cost integer not null check (cost > 0),
  redeemed_at timestamptz not null,
  -- rejected = the server balance was too low (worth a teacher's look).
  status text not null check (status in ('accepted', 'rejected')),
  created_at timestamptz not null default now()
);

create index math_sprint_redemptions_student_idx
  on public.math_sprint_redemptions (student_id, redeemed_at desc);

-- Daily totals (a view, so it can never drift from the answers) -------------

create view public.math_sprint_daily
with (security_invoker = true) as
select
  student_id,
  play_date,
  count(*)::int as answered,
  (count(*) filter (where is_correct))::int as correct,
  coalesce(sum(points), 0)::int as points,
  round(avg(time_sec), 1) as avg_time_sec,
  (count(*) filter (where is_correct and time_sec < 1.4))::int as ultra_fast,
  (count(*) filter (
    where extract(hour from answered_at at time zone 'Asia/Jakarta') >= 22
       or extract(hour from answered_at at time zone 'Asia/Jakarta') < 5
  ))::int as late_night
from public.math_sprint_answers
group by student_id, play_date;

-- RLS ----------------------------------------------------------------------

alter table public.math_sprint_link_codes enable row level security;
alter table public.math_sprint_devices enable row level security;
alter table public.math_sprint_progress enable row level security;
alter table public.math_sprint_answers enable row level security;
alter table public.math_sprint_redemptions enable row level security;

-- Link codes: no policies at all. Only the functions below touch them.

create policy "Signed-in users read math sprint devices"
  on public.math_sprint_devices for select to authenticated using (true);
create policy "Admins update math sprint devices"
  on public.math_sprint_devices for update to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));

create policy "Signed-in users read math sprint progress"
  on public.math_sprint_progress for select to authenticated using (true);

create policy "Signed-in users read math sprint answers"
  on public.math_sprint_answers for select to authenticated using (true);

create policy "Signed-in users read math sprint redemptions"
  on public.math_sprint_redemptions for select to authenticated using (true);

-- 1. Staff create a link code ------------------------------------------------
-- Any signed-in staff member (admin or teacher) can link a student, because
-- teachers are the ones sitting with the student. Returns the plain code once;
-- only its hash is stored. Creating a new code cancels older unused ones.

create function public.create_math_sprint_link_code(p_student_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- No 0/O, 1/I/L: easy to read aloud and type on a phone.
  v_alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_bytes bytea := extensions.gen_random_bytes(8);
  v_code text := '';
  i integer;
begin
  if not exists (select 1 from public.profiles where id = (select auth.uid())) then
    raise exception 'Only staff can create link codes' using errcode = '42501';
  end if;
  if not exists (select 1 from public.students where id = p_student_id) then
    raise exception 'Student not found' using errcode = 'P0002';
  end if;

  for i in 0..7 loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % length(v_alphabet)) + 1, 1);
  end loop;

  update public.math_sprint_link_codes
  set used_at = now()
  where student_id = p_student_id and used_at is null;

  insert into public.math_sprint_link_codes (student_id, code_hash, created_by, expires_at)
  values (
    p_student_id,
    encode(extensions.digest(v_code, 'sha256'), 'hex'),
    (select auth.uid()),
    now() + interval '15 minutes'
  );

  return v_code;
end;
$$;

revoke execute on function public.create_math_sprint_link_code(uuid) from anon, public;
grant execute on function public.create_math_sprint_link_code(uuid) to authenticated;

-- 2. The phone exchanges the code for a device token -------------------------

create function public.link_math_sprint_device(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code_id uuid;
  v_student_id uuid;
  v_linked_by uuid;
  v_token text := encode(extensions.gen_random_bytes(32), 'hex');
  v_student record;
begin
  select id, student_id, created_by
  into v_code_id, v_student_id, v_linked_by
  from public.math_sprint_link_codes
  where code_hash = encode(
          extensions.digest(upper(replace(btrim(coalesce(p_code, '')), '-', '')), 'sha256'),
          'hex')
    and used_at is null
    and expires_at > now()
  for update;

  if v_code_id is null then
    raise exception 'Invalid or expired code' using errcode = '22023';
  end if;

  update public.math_sprint_link_codes set used_at = now() where id = v_code_id;

  insert into public.math_sprint_devices (student_id, token_hash, linked_by)
  values (v_student_id, encode(extensions.digest(v_token, 'sha256'), 'hex'), v_linked_by);

  insert into public.math_sprint_progress (student_id)
  values (v_student_id)
  on conflict (student_id) do nothing;

  select s.code, s.name, g.name as grade_name
  into v_student
  from public.students s
  left join public.school_grades g on g.id = s.grade_id
  where s.id = v_student_id;

  return jsonb_build_object(
    'token', v_token,
    'student_code', v_student.code,
    'student_name', v_student.name,
    'grade_name', v_student.grade_name,
    'points', (select points from public.math_sprint_progress where student_id = v_student_id)
  );
end;
$$;

revoke execute on function public.link_math_sprint_device(text) from public;
grant execute on function public.link_math_sprint_device(text) to anon, authenticated;

-- 3. The phone uploads answers and redemptions --------------------------------
-- Every item is checked on its own. Result counts: "accepted" = saved (a
-- redemption saved with status 'rejected' counts here), "skipped" = already
-- saved earlier, "rejected" = invalid and not saved. The rest of the batch
-- still goes through. The phone can delete everything it sent once
-- this returns successfully (accepted, skipped and rejected are all final).

create function public.sync_math_sprint(
  p_token text,
  p_answers jsonb default '[]'::jsonb,
  p_redemptions jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_daily_cap constant integer := 400;
  c_max_batch constant integer := 300;
  c_offline_window constant interval := interval '3 days';
  v_device public.math_sprint_devices%rowtype;
  v_progress public.math_sprint_progress%rowtype;
  v_item jsonb;
  v_id uuid;
  v_at timestamptz;
  v_date date;
  v_tier integer;
  v_time numeric;
  v_given numeric;
  v_correct_answer numeric;
  v_is_correct boolean;
  v_streak integer;
  v_points integer;
  v_earned integer;
  v_cost integer;
  v_status text;
  v_accepted integer := 0;
  v_skipped integer := 0;
  v_rejected integer := 0;
begin
  select * into v_device
  from public.math_sprint_devices
  where token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex')
    and revoked_at is null;
  if not found then
    raise exception 'Device not linked' using errcode = '42501';
  end if;

  if jsonb_typeof(p_answers) is distinct from 'array'
     or jsonb_typeof(p_redemptions) is distinct from 'array'
     or jsonb_array_length(p_answers) + jsonb_array_length(p_redemptions) > c_max_batch then
    raise exception 'Invalid batch' using errcode = '22023';
  end if;

  insert into public.math_sprint_progress (student_id)
  values (v_device.student_id)
  on conflict (student_id) do nothing;

  -- Lock the student's totals so two uploads can't interleave.
  select * into v_progress
  from public.math_sprint_progress
  where student_id = v_device.student_id
  for update;

  -- Answers, oldest first (ISO-8601 UTC strings sort chronologically).
  for v_item in
    select value from jsonb_array_elements(p_answers) order by value ->> 'answered_at'
  loop
    begin
      v_id := (v_item ->> 'id')::uuid;
      if exists (select 1 from public.math_sprint_answers where id = v_id) then
        v_skipped := v_skipped + 1;
        continue;
      end if;

      v_at := (v_item ->> 'answered_at')::timestamptz;
      v_tier := (v_item ->> 'tier')::integer;
      v_time := round((v_item ->> 'time_sec')::numeric, 1);
      v_correct_answer := (v_item ->> 'correct_answer')::numeric;
      v_given := (v_item ->> 'given_answer')::numeric;
      v_is_correct := v_given is not null and abs(v_given - v_correct_answer) < 0.0001;

      if v_at > now() + interval '5 minutes'
         or v_at < now() - c_offline_window
         or (v_progress.last_answer_at is not null and v_at < v_progress.last_answer_at)
         or v_tier is null or v_tier not between 1 and 4
         or v_time is null or v_time < 0.3 or v_time > 15 then
        v_rejected := v_rejected + 1;
        continue;
      end if;

      v_date := (v_at at time zone 'Asia/Jakarta')::date;
      v_points := 0;
      if v_is_correct then
        v_streak := v_progress.streak + 1;
        -- Same rules as the app: +10, +5 if answered in the first half of the
        -- time (10 s for tiers 1-2, 12 s for tiers 3-4), +15 every 5th and
        -- +40 every 10th correct answer in a row.
        v_points := 10
          + case when v_time <= case when v_tier <= 2 then 5 else 6 end then 5 else 0 end
          + case when v_streak % 10 = 0 then 40 when v_streak % 5 = 0 then 15 else 0 end;
        select coalesce(sum(points), 0) into v_earned
        from public.math_sprint_answers
        where student_id = v_device.student_id and play_date = v_date;
        v_points := least(v_points, greatest(0, c_daily_cap - v_earned));
      else
        v_streak := 0;
      end if;

      insert into public.math_sprint_answers (
        id, student_id, device_id, answered_at, play_date, tier, topic, question,
        correct_answer, given_answer, is_correct, time_sec, points
      ) values (
        v_id, v_device.student_id, v_device.id, v_at, v_date, v_tier,
        left(coalesce(v_item ->> 'topic', ''), 60), left(coalesce(v_item ->> 'question', ''), 80),
        v_correct_answer, v_given, v_is_correct, v_time, v_points
      );

      -- Only update the running totals once the row is safely inserted.
      v_progress.streak := v_streak;
      v_progress.best_streak := greatest(v_progress.best_streak, v_streak);
      v_progress.total_answered := v_progress.total_answered + 1;
      v_progress.total_correct := v_progress.total_correct + case when v_is_correct then 1 else 0 end;
      v_progress.points := v_progress.points + v_points;
      v_progress.last_answer_at := v_at;
      v_accepted := v_accepted + 1;
    exception when others then
      v_rejected := v_rejected + 1;
    end;
  end loop;

  -- Redemptions, after answers so newly earned points count.
  for v_item in
    select value from jsonb_array_elements(p_redemptions) order by value ->> 'redeemed_at'
  loop
    begin
      v_id := (v_item ->> 'id')::uuid;
      if exists (select 1 from public.math_sprint_redemptions where id = v_id) then
        v_skipped := v_skipped + 1;
        continue;
      end if;

      v_cost := (v_item ->> 'cost')::integer;
      v_status := case when v_cost > 0 and v_progress.points >= v_cost then 'accepted' else 'rejected' end;

      insert into public.math_sprint_redemptions (
        id, student_id, device_id, reward_name, reward_icon, cost, redeemed_at, status
      ) values (
        v_id, v_device.student_id, v_device.id,
        left(coalesce(nullif(btrim(v_item ->> 'reward_name'), ''), 'Hadiah'), 100),
        left(coalesce(v_item ->> 'reward_icon', ''), 8),
        v_cost, (v_item ->> 'redeemed_at')::timestamptz, v_status
      );

      if v_status = 'accepted' then
        v_progress.points := v_progress.points - v_cost;
      end if;
      v_accepted := v_accepted + 1;
    exception when others then
      v_rejected := v_rejected + 1;
    end;
  end loop;

  update public.math_sprint_progress
  set points = v_progress.points,
      streak = v_progress.streak,
      best_streak = v_progress.best_streak,
      total_answered = v_progress.total_answered,
      total_correct = v_progress.total_correct,
      last_answer_at = v_progress.last_answer_at,
      updated_at = now()
  where student_id = v_device.student_id;

  update public.math_sprint_devices set last_sync_at = now() where id = v_device.id;

  select coalesce(sum(points), 0) into v_earned
  from public.math_sprint_answers
  where student_id = v_device.student_id
    and play_date = (now() at time zone 'Asia/Jakarta')::date;

  return jsonb_build_object(
    'accepted', v_accepted,
    'skipped', v_skipped,
    'rejected', v_rejected,
    'points', v_progress.points,
    'streak', v_progress.streak,
    'best_streak', v_progress.best_streak,
    'earned_today', v_earned
  );
end;
$$;

revoke execute on function public.sync_math_sprint(text, jsonb, jsonb) from public;
grant execute on function public.sync_math_sprint(text, jsonb, jsonb) to anon, authenticated;
```

**Limits you can tune** are the constants at the top of `sync_math_sprint`:
- `c_daily_cap` (400) should match `DAILY_CAP_MAX` in MathSprint.
- `c_offline_window` (3 days): older answers are rejected. Increase it if students are often offline longer.
- `c_max_batch` (300 items per upload): MathSprint should send in chunks of this size.

**Also update** `src/types/database.ts` by hand (the CMS can't generate it). Add the 5 tables, the
`math_sprint_daily` view and the 3 functions, including `Relationships` entries, for example
`math_sprint_progress.student_id → students.id` with `isOneToOne: true`. That makes embedded selects like
`students(..., progress:math_sprint_progress(points))` typed.

---

## 2. Test the database in the SQL editor (before any app code)

> The migration and every check below were tested on PostgreSQL 16 on top of all current `mawari-cms`
> migrations, using a stand-in for Supabase's `anon`/`authenticated` roles and `auth.uid()`. Still run these
> steps on your real project, because Supabase's own setup can differ in small ways.

Use a **test student**. Run each step as its own query and copy the output into the next step.

**Step A: create a link code as a staff member.** Replace `<YOUR_PROFILE_ID>` (Supabase dashboard →
Authentication → your user's UID) and `<STUDENT_ID>`.

```sql
begin;
select set_config('request.jwt.claims',
  json_build_object('sub', '<YOUR_PROFILE_ID>', 'role', 'authenticated')::text, true);
set local role authenticated;
select public.create_math_sprint_link_code('<STUDENT_ID>');   -- copy the code, e.g. 'K7QPR3XW'
commit;
```

**Step B: link a "phone" as an anonymous caller.**

```sql
begin;
set local role anon;
select public.link_math_sprint_device('K7QP-R3XW');   -- dash and lower case are fine; copy "token"
commit;
```

**Step C: upload two answers and one redemption.**

```sql
begin;
set local role anon;
select public.sync_math_sprint(
  '<TOKEN>',
  jsonb_build_array(
    jsonb_build_object('id', gen_random_uuid(), 'answered_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'tier', 1, 'topic', 'Penjumlahan SD', 'question', '12 + 8 = ?',
      'correct_answer', 20, 'given_answer', 20, 'time_sec', 3.2),
    jsonb_build_object('id', gen_random_uuid(), 'answered_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'tier', 1, 'topic', 'Pengurangan SD', 'question', '30 − 9 = ?',
      'correct_answer', 21, 'given_answer', null, 'time_sec', 10)
  ),
  jsonb_build_array(
    jsonb_build_object('id', gen_random_uuid(), 'reward_name', 'Permen / Stiker', 'reward_icon', '🍬',
      'cost', 300, 'redeemed_at', now())
  )
);
commit;
-- Expect: accepted 3 (2 answers + 1 redemption saved), points 15, earned_today 15.
-- The redemption is saved with status 'rejected' because 15 < 300. It still counts as "accepted"
-- (= saved). The response's "rejected" only counts items that were invalid and NOT saved.
```

**Step D: check the checks still work.** Each of these should fail or be rejected:

```sql
set role anon;
select * from public.math_sprint_answers;                        -- 0 rows: anon can't read
select public.sync_math_sprint('wrong-token', '[]', '[]');       -- error 42501 "Device not linked"
select public.link_math_sprint_device('K7QPR3XW');               -- error 22023: code already used
reset role;
```

**Clean up the test data:**

```sql
delete from public.math_sprint_devices where student_id = '<STUDENT_ID>';   -- cascades answers + redemptions
delete from public.math_sprint_progress where student_id = '<STUDENT_ID>';
delete from public.math_sprint_link_codes where student_id = '<STUDENT_ID>';
```

---

## 3. CMS changes (in `mawari-cms`)

Follow the CMS `CLAUDE.md`: server actions return `FormState`, async data goes behind `<Suspense>`, there's no
`new Date()` during render, and `refresh()` runs after mutations. Check with `npm run lint`,
`npm run typecheck` and `npm run build`.

### 3.1 Files to add or change

| File | What |
|---|---|
| `supabase/migrations/20261129000000_math_sprint.sql` | Section 1 |
| `src/types/database.ts` | New tables, view, functions, relationships |
| `src/config/nav.ts` | Add `{ title: "Math Sprint", href: "/math-sprint", icon: ZapIcon }` under **Kegiatan** (all staff) |
| `src/lib/math-sprint.ts` | `server-only` queries (overview list, one student's details) |
| `src/app/(dashboard)/math-sprint/page.tsx` | Page shell + `<Suspense>` + data table |
| `src/app/(dashboard)/math-sprint/math-sprint-view.tsx` | Client table, filters, student detail sheet |
| `src/app/(dashboard)/math-sprint/actions.ts` | `createLinkCode(studentId)`, `revokeDevice(deviceId)` |
| `src/app/(dashboard)/siswa/students-view.tsx` | Row menu item **"Hubungkan Math Sprint"** that opens the code dialog |

### 3.2 Link code action (sketch)

```ts
// src/app/(dashboard)/math-sprint/actions.ts
"use server";

import { getCurrentUser } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

export async function createLinkCode(studentId: string) {
  await getCurrentUser(); // any signed-in staff; the SQL function checks again
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("create_math_sprint_link_code", {
    p_student_id: studentId,
  });
  if (error) {
    return { status: "error" as const, message: "Gagal membuat kode. Coba lagi." };
  }
  // Show as ABCD-2345. The dialog counts down 15 minutes on the client (no new Date() during render).
  return { status: "success" as const, code: `${data.slice(0, 4)}-${data.slice(4)}` };
}
```

`revokeDevice` should call `requireAdmin()`, then
`supabase.from("math_sprint_devices").update({ revoked_at: new Date().toISOString() }).eq("id", deviceId)`
(RLS allows admins only), then `refresh()`.

### 3.3 What the Math Sprint page shows

**Overview table** (one row per student; filter by cabang and date range in the URL, like `event-filters.ts`):

| Kode | Nama | Cabang | Poin (saldo) | Poin hari ini | Poin 7 hari | Akurasi | Rata-rata waktu | Rekor combo | Terakhir aktif | Tanda |
|---|---|---|---|---|---|---|---|---|---|---|

- Poin, Rekor combo and Terakhir aktif come from `math_sprint_progress`.
- Poin hari ini, Poin 7 hari, Akurasi and Rata-rata waktu come from the `math_sprint_daily` view, filtered by `play_date`.
- **Tanda** (honesty flags) uses the same rule as the app: over the last 5 days, `ultra_fast ≥ 3` or
  `late_night ≥ 5` → ⚠️, plus any `rejected` redemptions.

**Student detail sheet** (click a row):
- A daily points/accuracy chart (Recharts, as on the dashboard) from `math_sprint_daily`.
- The latest 50 answers from `math_sprint_answers`, with ⚡ for very fast and 🌙 for late night.
- Redemptions, with *Ditolak* (rejected) highlighted.
- Linked devices with "Terakhir sinkron" and, for admins, a **Cabut** (revoke) button.

### 3.4 Example query

```ts
// src/lib/math-sprint.ts
import "server-only";
import { createClient } from "@/lib/supabase/server";

export async function listMathSprintOverview(from: string, to: string) {
  const supabase = await createClient();
  const [students, daily] = await Promise.all([
    supabase
      .from("students")
      .select("id, code, name, branch:branches(name), progress:math_sprint_progress(points, best_streak, last_answer_at)")
      .order("name"),
    supabase
      .from("math_sprint_daily")
      .select("student_id, play_date, answered, correct, points, avg_time_sec, ultra_fast, late_night")
      .gte("play_date", from)
      .lte("play_date", to),
  ]);
  // Merge daily rows into each student in TypeScript (small data; one query each).
  return { students: students.data ?? [], daily: daily.data ?? [] };
}
```

---

## 4. MathSprint changes (in this repo, `index.html`)

Keep the rules in `AGENTS.md`: one owner function per state machine, read-only `data-*` attributes, and a test
for every new flow.

> **Concept: outbox pattern.** Each answer is written to a local queue first (the "outbox") and uploaded
> later. *Real world:* WhatsApp works this way. A message sent without signal shows a 🕓 clock, then ✓ once
> the server confirms. Practice never waits for the network.

### 4.1 Configuration (safe to commit to a public repo)

```js
// Supabase → Project Settings → API Keys → Publishable key. Never the secret key.
const SUPABASE_URL = 'https://<project-ref>.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_...';
```

The publishable key is *meant* to be public: it only lets callers do what RLS and `grant execute` allow, which
here is just the two functions. This is why the earlier `.env` question doesn't apply: there's no server here
to hide a secret on, and this key isn't a secret.

### 4.2 New saved state

Add to `createDefaultState()` and `normalizeState()`:

```js
sync: {
  deviceToken: null,        // from link_math_sprint_device; NEVER include in backups
  student: null,            // { code: 'S-012', name: 'Budi' }
  outbox: [],               // answers + redemptions waiting to upload (cap ~2000)
  lastSyncedAt: null
}
```

**Security rules (add these to AGENTS.md):**
- `serializeBackup()` must also remove `sync.deviceToken`. A leaked token lets anyone post scores as that student.
- `confirmImport()` must keep the device's current `sync` object, the same way it keeps `teacherPin`.

### 4.3 A small sync state machine

Following the play-session pattern, with a `data-sync` attribute on `.app-shell`:

```
unlinked ──LINKED──▶ idle ──FLUSH──▶ syncing ──OK──▶ idle
                      ▲                 │
                      │◀──RETRY (online / 30 s)── offline ◀──NETWORK_ERROR
                      └──────────────── REVOKED (error 42501) ──▶ unlinked
```

- **FLUSH triggers:** 10 s after an answer (debounced), the browser's `online` event, the page becoming visible,
  app start, and a manual **"Sinkronkan sekarang"** button.
- Only one upload at a time. Items added during an upload wait for the next one.

### 4.4 Calling Supabase without a library (keeps the app offline-first, no CDN needed)

```js
async function callRpc(fn, body) {
  const res = await fetch(SUPABASE_URL + '/rest/v1/rpc/' + fn, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_PUBLISHABLE_KEY },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(function () { return null; });
  if (!res.ok) {
    const err = new Error((data && data.message) || res.statusText);
    err.code = data && data.code;   // '42501' = unlinked/revoked, '22023' = bad/expired code
    throw err;
  }
  return data;
}
```

(If you use a legacy `anon` JWT key instead of an `sb_publishable_` key, also send
`Authorization: 'Bearer ' + key`.)

### 4.5 Linking (Data & Profil tab → new card "Hubungkan ke Mawari")

1. The student types the code from the teacher and taps **Hubungkan**.
2. Call `callRpc('link_math_sprint_device', { p_code: code })`.
3. Save `token` and `{ code, name }` in `state.sync`. Set `profile.name` from `student_name`, and set
   `profile.grade` from `grade_name` (`'SD 4'` → 4, `'SMP 7'` → 7, `'TK A'` → 1).
4. Show "Terhubung sebagai Budi (S-012)" and a status line: ✓ synced / 🕓 3 waiting / offline.

### 4.6 Recording answers (practice only, not the teacher test)

In the practice branch of `handleSubmitAnswer()` and `handleTimeout()`, when the device is linked:

```js
state.sync.outbox.push({
  kind: 'answer',
  id: newUuid(),                         // crypto.randomUUID(), with a getRandomValues fallback
  answered_at: new Date().toISOString(), // UTC 'Z' format: the server sorts on it
  tier: activeTierNow,
  topic: currentQuestion.topic,
  question: currentQuestion.text,
  correct_answer: currentQuestion.answer,
  given_answer: isTimeout ? null : userVal,
  time_sec: elapsedSec,
  localPoints: actualAdded               // only used to show pending points; the server ignores it
});
```

Do the same in `confirmRewardClaim()` with
`{ kind: 'redemption', id, reward_name, reward_icon, cost, redeemed_at }`.

### 4.7 After a successful upload

- Remove exactly the items that were sent. All three outcomes (accepted, skipped, rejected) are final.
- Set the official total: `state.points = response.points + pending local points − pending redemption costs`.
- Set `state.daily.earned = response.earned_today + today's pending local points`.
- On error `42501`, set the sync machine to `unlinked` and show "Perangkat dicabut oleh guru. Minta kode baru."

### 4.8 Tests to add (`tests/state-machines.test.js`)

Mock Supabase with `page.route('**/rest/v1/rpc/**', …)` and cover:
- Linking succeeds and fills the name; a wrong code shows an error.
- Answers queue while offline (route aborts) and upload on `online`. The outbox is emptied, and points are set
  to the server's number.
- Retrying after a failed request sends the same `id`s.
- A `42501` response unlinks the device.
- The backup text and download never contain `deviceToken`.

---

## 5. Rollout checklist

- [ ] Run the migration on the Supabase project (SQL editor) and complete Section 2's tests.
- [ ] Deploy the CMS with the Math Sprint page; an admin links **one** test student.
- [ ] Put the real `SUPABASE_URL` and publishable key in MathSprint, then link the test phone.
- [ ] Practice online and offline (airplane mode) for a few days; compare the CMS numbers with the phone.
- [ ] Try a teacher revoke; the phone should show it's unlinked.
- [ ] Roll out per cabang. Students who already have points on their phone: the teacher adds them with a
      one-off SQL `update math_sprint_progress set points = …` after checking with a Tes Verifikasi (optional).

## 6. Known limits (worth knowing, fine for now)

- **Correctness is reported by the phone.** The server checks the rules (time, order, daily limit) but can't
  prove a question was really solved. The **400/day limit caps the damage**, and the Tes Verifikasi is the human check.
- **Time zone:** "late night" and the daily limit use WIB (Asia/Jakarta). Change `'Asia/Jakarta'` if a cabang is in WITA/WIT.
- **Brute-forcing codes:** codes are 8 characters (~850 billion combinations), single-use and valid for 15
  minutes, so guessing isn't practical. Supabase has no per-function rate limit, so add one later if you see abuse.
- **The reward catalogue and teacher PIN stay on each phone.** Moving rewards into the CMS can be a later phase.
