alter table public.tickets
  add constraint tickets_id_order_id_unique unique (id, order_id);

alter table public.refunds
  add constraint refunds_id_order_id_unique unique (id, order_id);

alter table public.payment_attempts
  add constraint payment_attempts_id_order_provider_unique unique (id, order_id, provider);

alter table public.refunds
  add constraint refunds_payment_order_provider_fk
  foreign key (payment_attempt_id, order_id, provider)
  references public.payment_attempts (id, order_id, provider);

create table public.refund_tickets (
  refund_id uuid not null,
  ticket_id uuid not null,
  order_id uuid not null,
  primary key (refund_id, ticket_id),
  foreign key (refund_id, order_id) references public.refunds (id, order_id),
  foreign key (ticket_id, order_id) references public.tickets (id, order_id)
);

create index idx_refund_tickets_ticket on public.refund_tickets (ticket_id);

alter table public.refund_tickets enable row level security;
revoke all on public.refund_tickets from public, anon, authenticated;
grant all on public.refund_tickets to service_role;

comment on table public.refund_tickets is
  'Ticket identities associated with a refund; linking records alone does not process a refund or void a ticket.';
