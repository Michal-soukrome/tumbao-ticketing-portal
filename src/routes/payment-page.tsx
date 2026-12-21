import { Link } from "@tanstack/react-router";
import { Card } from "../components/ui";

const h2 = "text-lg font-semibold text-slate-900";
const link = "text-rose-700 underline";

export function PaymentPage() {
  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <h1 className="text-3xl font-bold text-slate-900">
        Platba a doručení vstupenek
      </h1>
      <p className="mt-2 text-sm text-slate-600">
        Prodej vstupenek na Galavečer Tumbao 2027
      </p>
      <Card className="mt-6 space-y-6 rounded-2xl border border-slate-200 bg-white p-6 text-sm leading-6 text-slate-700 shadow-sm">
        <section>
          <h2 className={h2}>Platební brána</h2>
          <p>
            Online platby zajišťuje platební brána{" "}
            <a
              className={link}
              href="https://www.comgate.eu/cs/platebni-brana"
              target="_blank"
              rel="noopener noreferrer"
            >
              Comgate
            </a>
            . Poskytovatelem služby je společnost <strong>Comgate a.s.</strong>,
            licencovaná platební instituce působící pod dohledem České národní
            banky. Platba probíhá na zabezpečené stránce poskytovatele; tento
            web ani prodávající číslo platební karty ani přihlašovací údaje do
            bankovnictví nezískávají ani neukládají. Vstupenky se budou platit předem
            v českých korunách (CZK).
          </p>
        </section>

        <section>
          <h2 className={h2}>Bankovní platební tlačítka</h2>
          <p>
            <strong>
              Bankovní platební tlačítka jsou u poskytovatele Comgate
              aktivována, napojení na tento web však zatím není v provozu.
            </strong>{" "}
            Po jeho spuštění vyberete svou banku a platbu potvrdíte v mobilní aplikaci nebo
            v internetovém bankovnictví své banky; platební příkaz je předvyplněný
            (částka, příjemce i variabilní symbol) a po zaplacení jste vrácen(a)
            zpět na web. U okamžitých způsobů platby (platba v mobilní aplikaci,
            PSD2 platba, online bankovní převod) je platba potvrzena obvykle ihned.
            Spojení s bankou je šifrované. Dostupné způsoby platby se mohou lišit
            podle banky. Podrobnosti najdete v{" "}
            <a
              className={link}
              href="https://help.comgate.eu/docs/bankovni-prevody"
              target="_blank"
              rel="noopener noreferrer"
            >
              dokumentaci Comgate o bankovních převodech
            </a>
            .
          </p>
        </section>

        <section>
          <h2 className={h2}>Platba kartou</h2>
          <p>
            <strong>
              Platba kartou zatím není k dispozici – čeká na schválení
              karetními asociacemi VISA a Mastercard.
            </strong>{" "}
            Po jejím spuštění bude možné platit kartami Visa, Visa Electron,
            Mastercard a Maestro, případně kartou uloženou v peněžence Apple Pay
            nebo Google Pay, pokud ji platební brána nabídne. Údaje o kartě se
            zadávají přímo na stránce platební brány Comgate. Více v{" "}
            <a
              className={link}
              href="https://help.comgate.eu/v1/docs/cs/platby-kartou"
              target="_blank"
              rel="noopener noreferrer"
            >
              dokumentaci Comgate o platbách kartou
            </a>
            . Spuštění platby kartou oznámíme na tomto webu.
          </p>
        </section>

        <section>
          <h2 className={h2}>Doručení vstupenek</h2>
          <p>
            Vstupenky jsou elektronické. Po úspěšném zaplacení je obdržíte
            e-mailem na adresu zadanou v objednávce a zároveň jsou dostupné na
            stránce objednávky. Fyzické doručování se neprovádí. Pokud e-mail do
            několika minut nedorazí, zkontrolujte složku s nevyžádanou poštou,
            případně nás kontaktujte. Další informace najdete ve{" "}
            <Link to="/podminky" className={link}>
              všeobecných obchodních podmínkách
            </Link>{" "}
            a v{" "}
            <Link to="/gdpr" className={link}>
              zásadách ochrany osobních údajů
            </Link>
            .
          </p>
        </section>

        <section>
          <h2 className={h2}>Podpora k platbám</h2>
          <p>S dotazy k samotné platbě se můžete obrátit na poskytovatele platební brány:</p>
          <address className="mt-2 not-italic">
            <strong>Comgate, a.s.</strong>
            <br />
            Gočárova třída 1754/48b
            <br />
            Hradec Králové
            <br />
            E-mail:{" "}
            <a className={link} href="mailto:podpora@comgate.cz">
              podpora@comgate.cz
            </a>
            <br />
            Telefon:{" "}
            <a className={link} href="tel:+420228224267">
              +420 228 224 267
            </a>
          </address>
          <p className="mt-2">
            Dotazy k objednávce a vstupenkám řešíte s prodávajícím, viz{" "}
            <Link to="/podminky" className={link}>
              obchodní podmínky
            </Link>
            .
          </p>
        </section>
      </Card>
    </div>
  );
}
