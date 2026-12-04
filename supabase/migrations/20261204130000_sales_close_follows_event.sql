-- Sales close when the event starts unless an earlier cut-off is set explicitly.
create or replace function public.events_default_sales_close()
returns trigger
language plpgsql
as $$
begin
  if new.sales_close_at is null or new.sales_close_at > new.event_date then
    new.sales_close_at := new.event_date;
  end if;
  return new;
end;
$$;

create trigger events_default_sales_close
before insert or update of event_date, sales_close_at on public.events
for each row execute function public.events_default_sales_close();

-- Repair events whose cut-off already passed although the event is still ahead.
update public.events set sales_close_at = event_date
where sales_close_at <= now() and event_date > now();
