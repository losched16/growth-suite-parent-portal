-- OPERATOR-RUN ONLY: removes the harness role and its policies.
drop policy if exists pgit_all on votel_event_endpoint; drop policy if exists pgit_all on votel_event_inbox; drop policy if exists pgit_all on votel_object_state;
drop policy if exists pgit_sel on schools; drop policy if exists pgit_ins on schools; drop policy if exists pgit_del on schools;
revoke all on votel_event_endpoint, votel_event_inbox, votel_object_state, schools from pgit_role;
revoke usage on schema public from pgit_role;
drop role if exists pgit_role;
