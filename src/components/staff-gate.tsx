import { useEffect, useState, type FormEvent, type PropsWithChildren } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createPortal } from "react-dom";
import { useRuntime } from "../app/runtime-context";
import { Button, Card, Input, Notice } from "./ui";

// Gates staff pages behind Supabase Auth; role checks happen in the Edge Functions.
export function StaffGate({ children }: PropsWithChildren) {
  const { staffAuth } = useRuntime();
  const queryClient = useQueryClient();
  const session = useQuery({
    queryKey: ["staff-session"],
    queryFn: () => staffAuth!.hasSession(),
    enabled: !!staffAuth,
  });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [footerSlot, setFooterSlot] = useState<HTMLElement | null>(null);

  useEffect(() => {
    setFooterSlot(document.getElementById("staff-logout-slot"));
  }, []);

  if (!staffAuth) return <>{children}</>;
  if (session.isPending) return null;
  if (session.data)
    return (
      <>
        {footerSlot
          ? createPortal(
              <Button
                className="text-sm text-white/90 hover:text-white hover:underline"
                onClick={async () => {
                  await staffAuth.signOut();
                  queryClient.clear();
                  await session.refetch();
                }}
              >
                Odhlásit
              </Button>,
              footerSlot,
            )
          : null}
        {children}
      </>
    );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    try {
      await staffAuth.signIn(email, password);
      await session.refetch();
    } catch {
      setError("Přihlášení se nezdařilo. Zkontrolujte e-mail a heslo.");
    }
  };

  return (
    <div className="mx-auto max-w-sm px-4 py-12">
      <Card className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="mb-4 text-2xl font-bold text-slate-900">
          Přihlášení personálu
        </h1>
        <form onSubmit={submit} className="flex flex-col gap-3">
          <Input
            className="rounded-full border border-slate-300 px-4 py-2.5 text-sm"
            type="email"
            placeholder="E-mail"
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
          <Input
            className="rounded-full border border-slate-300 px-4 py-2.5 text-sm"
            type="password"
            placeholder="Heslo"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          {error ? (
            <Notice className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {error}
            </Notice>
          ) : null}
          <Button
            className="rounded-full bg-primary px-4 py-2.5 text-sm font-semibold text-white hover:bg-primary"
            type="submit"
          >
            Přihlásit
          </Button>
        </form>
      </Card>
    </div>
  );
}
