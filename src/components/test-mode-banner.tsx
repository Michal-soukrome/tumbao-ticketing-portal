import { useState } from "react";
import { FlaskConical, RotateCcw } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useRuntime } from "../app/runtime-context";
import { Button } from "./ui";

// NOTE: same caveat as the other files — `Button` comes from "./ui" and
// I'm assuming it forwards `className` onto its root element.

export function TestModeBanner() {
  return (
    <>
      {import.meta.env.VITE_DEMO_PAYMENT === "true" && (
        <aside className="bg-rose-100 px-6 py-2 text-sm font-medium text-rose-900">
          Demo platba: objednávky se neplatí a nejde o skutečný nákup.
        </aside>
      )}
      <TestModeBannerContent />
    </>
  );
}

function TestModeBannerContent() {
  const { testMode, testControls } = useRuntime();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  if (!testMode || !testControls) return null;

  const reset = async () => {
    setBusy(true);
    await testControls.reset();
    sessionStorage.clear();
    await queryClient.invalidateQueries();
    setBusy(false);
  };

  return (
    <aside className="flex items-center justify-between gap-4 bg-amber-100 px-6 py-2 text-sm text-amber-900">
      <span className="flex items-center gap-2 font-medium">
        <FlaskConical size={16} /> Testovací režim je aktivní
      </span>
      <Button
        className="flex items-center gap-1.5 rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 shadow-sm transition hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-50"
        onClick={reset}
        disabled={busy}
      >
        <RotateCcw size={15} /> Obnovit data
      </Button>
    </aside>
  );
}
