\set ON_ERROR_STOP 0
-- Users: free, premium, admin (confirmed, not premium), admin_unconfirmed
insert into auth.users values
 ('00000000-0000-0000-0000-00000000000f','free@x.test',now()),
 ('00000000-0000-0000-0000-00000000000b','prem@x.test',now()),
 ('00000000-0000-0000-0000-00000000000a','Admin@x.test',now()),
 ('00000000-0000-0000-0000-00000000000c','admin2@x.test',null);
insert into members (id,email,name,town,premium) values
 ('00000000-0000-0000-0000-00000000000f','free@x.test','Free','Lewes',false),
 ('00000000-0000-0000-0000-00000000000b','prem@x.test','Prem','Lewes',true),
 ('00000000-0000-0000-0000-00000000000a','Admin@x.test','Admin','Lewes',false),
 ('00000000-0000-0000-0000-00000000000c','admin2@x.test','Admin2','Lewes',false);
insert into admin_users(email) values ('admin@x.test'),('admin2@x.test');

create function pg_temp.as_user(uid text) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub',uid,'role','authenticated')::text, false); end $$;

\echo '--- T1 free member, normal event (expect OK)'
select pg_temp.as_user('00000000-0000-0000-0000-00000000000f'); set role authenticated;
insert into events(title,town,posted_by,featured) values('free normal','Lewes','00000000-0000-0000-0000-00000000000f',false) returning title, featured;
\echo '--- T2 free member, featured event (expect ERROR)'
insert into events(title,town,posted_by,featured) values('free featured','Lewes','00000000-0000-0000-0000-00000000000f',true) returning title;
\echo '--- T3 free member tries to edit an event to featured (expect no row changed)'
update events set featured=true where title='free normal';
\echo '--- T4 free member tries to make self Premium (expect permission denied)'
update members set premium=true where id=auth.uid();
\echo '--- T5 free member signs up with premium=true (expect permission denied)'
reset role;
insert into auth.users values ('00000000-0000-0000-0000-0000000000ee','sneaky@x.test',now());
select pg_temp.as_user('00000000-0000-0000-0000-0000000000ee'); set role authenticated;
insert into members(id,email,name,town,premium) values('00000000-0000-0000-0000-0000000000ee','sneaky@x.test','Sneaky','Lewes',true) returning name, premium;
\echo '--- T5b same new member signs up normally (expect OK, premium f)'
insert into members(id,email,name,town) values('00000000-0000-0000-0000-0000000000ee','sneaky@x.test','Sneaky','Lewes') returning name, premium;
reset role;

\echo '--- T6 Premium member, featured event (expect OK)'
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b'); set role authenticated;
insert into events(title,town,posted_by,featured) values('prem featured','Lewes','00000000-0000-0000-0000-00000000000b',true) returning title, featured;
reset role;

\echo '--- T7 confirmed admin (not Premium), featured + normal (expect OK, OK)'
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a'); set role authenticated;
insert into events(title,town,posted_by,featured) values('admin featured','Lewes','00000000-0000-0000-0000-00000000000a',true) returning title, featured;
insert into events(title,town,posted_by,featured) values('admin normal','Lewes','00000000-0000-0000-0000-00000000000a',false) returning title, featured;
reset role;

\echo '--- T8 unconfirmed admin email, featured (expect ERROR)'
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c'); set role authenticated;
insert into events(title,town,posted_by,featured) values('admin2 featured','Lewes','00000000-0000-0000-0000-00000000000c',true);
reset role;

\echo '--- T9 signed-out visitor, featured (expect ERROR)'
select set_config('request.jwt.claims','{"role":"anon"}',false); set role anon;
insert into events(title,town,posted_by,featured) values('anon','Lewes',null,true);
reset role;

\echo '--- T10 service role (Stripe webhook / dashboard), featured (expect OK)'
set role service_role;
insert into events(title,town,featured) values('service featured','Lewes',true) returning title, featured;
reset role;

\echo '--- T11 if editing events is ever allowed: free member turns own event featured (expect ERROR), edits title (OK); Premium member turns own event featured (OK)'
begin;
grant update (title, featured) on events to authenticated;
create policy "tmp update own events" on events for update using (auth.uid()=posted_by) with check (auth.uid()=posted_by);
select pg_temp.as_user('00000000-0000-0000-0000-00000000000f'); set role authenticated;
update events set featured=true where title='free normal';
reset role;
rollback;
begin;
grant update (title, featured) on events to authenticated;
create policy "tmp update own events" on events for update using (auth.uid()=posted_by) with check (auth.uid()=posted_by);
select pg_temp.as_user('00000000-0000-0000-0000-00000000000f'); set role authenticated;
update events set title='free normal (edited)' where title='free normal' returning title, featured;
reset role;
insert into events(title,town,posted_by,featured) values('prem normal','Lewes','00000000-0000-0000-0000-00000000000b',false);
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b'); set role authenticated;
update events set featured=true where title='prem normal' returning title, featured;
reset role;
rollback;

\echo '--- Final events table'
select title, featured from events order by created_at;
