-- OPERATOR-RUN ONLY (Supabase SQL editor on project anfyqupiwzoeemgmdxhd = growth-suite-staging). Not run by Claude.
-- Creates a LOGIN role that can do only what the pgEventStore harness needs, and nothing else:
--   * the three votel_event_* tables: select/insert/update/delete (RLS policies below scope it to this role)
--   * schools: select (id) only, insert (id, name) and delete restricted by policy to rows named 'pgit-%'
-- It cannot read school names/settings, other tables, or delete any real school.
-- Set the password in the editor's variable or replace the placeholder yourself; never paste it into chat or commit it.
-- Teardown: scripts/pgstore-it/staging-role-drop.sql
create role pgit_role login password :'pgit_password' nosuperuser nocreatedb nocreaterole noinherit;

grant usage on schema public to pgit_role;
grant select, insert, update, delete on votel_event_endpoint, votel_event_inbox, votel_object_state to pgit_role;
grant select (id) on schools to pgit_role;
grant insert (id, name) on schools to pgit_role;
grant delete on schools to pgit_role;

-- RLS is enabled on the event tables (migration 125); give ONLY this role a policy.
create policy pgit_all on votel_event_endpoint for all to pgit_role using (true) with check (true);
create policy pgit_all on votel_event_inbox    for all to pgit_role using (true) with check (true);
create policy pgit_all on votel_object_state   for all to pgit_role using (true) with check (true);
-- schools: the role may count/see ids of all rows (identity probe) but only create/delete its own synthetic rows.
-- (If RLS is not enabled on schools these policies are inert and the column/table grants above are the only limit.)
do $$ begin
  if (select relrowsecurity from pg_class where oid = 'public.schools'::regclass) then
    create policy pgit_sel on schools for select to pgit_role using (true);
    create policy pgit_ins on schools for insert to pgit_role with check (name like 'pgit-%');
    create policy pgit_del on schools for delete to pgit_role using (name like 'pgit-%');
  end if;
end $$;
