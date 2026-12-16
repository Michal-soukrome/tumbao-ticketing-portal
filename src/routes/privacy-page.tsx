import { Card, Notice } from "../components/ui";

export function PrivacyPage() {
  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <h1 className="text-3xl font-bold text-slate-900">
        Ochrana osobních údajů
      </h1>
      <Notice
        tone="warning"
        className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
      >
        Návrh informací, nikoli konečné zásady. Před zahájením prodeje je nutné
        doplnit údaje správce, poskytovatele, doby uchování a právní základy a
        dokument právně prověřit.
      </Notice>
      <Card className="mt-6 space-y-6 rounded-2xl border border-slate-200 bg-white p-6 text-sm leading-6 text-slate-700 shadow-sm">
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Kdo za údaje odpovídá
          </h2>
          <p>
            Podle dostupných informací zajišťují prodej Tumbao a Petra
            Kellerová. Přesná právní identifikace a adresa správce budou
            doplněny. Kontakt pro dotazy k osobním údajům:{" "}
            <a
              className="text-rose-700 underline"
              href="mailto:petra@tumbao.cz"
            >
              petra@tumbao.cz
            </a>
            .
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Jaké údaje potřebujeme
          </h2>
          <p>
            Při objednávce požadujeme jméno a e-mail. Telefon, společnost a DIČ
            jsou volitelné. K objednávce patří také vybraná místa, cena, stav
            objednávky a platby, kódy vstupenek a případné údaje o odbavení. Bez
            jména a e-mailu nelze objednávku v tomto formuláři dokončit.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Proč údaje zpracováváme
          </h2>
          <p>
            Údaje slouží k rezervaci a prodeji míst, zpracování platby, doručení
            vstupenek, ověření vstupu a vyřízení dotazů či vrácení peněz.
            Některé údaje mohou být potřebné také pro účetnictví a splnění
            právních povinností. Konkrétní právní základ pro jednotlivé účely
            bude před prodejem potvrzen.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Komu mohou být údaje předány
          </h2>
          <p>
            Přístup může být potřebný pro pověřený personál a poskytovatele
            hostingu, databáze, plateb a doručování e-mailů. Konečný seznam
            poskytovatelů a případné předávání údajů mimo Evropský hospodářský
            prostor včetně souvisejících záruk budou doplněny před prodejem.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Jak dlouho údaje uchováváme
          </h2>
          <p>
            Doby uchování objednávek, neúspěšných rezervací, účetních dokladů a
            údajů o odbavení zatím nejsou stanoveny. Před prodejem budou
            doplněny konkrétní lhůty nebo kritéria jejich určení.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Údaje v prohlížeči
          </h2>
          <p>
            Stránka používá úložiště prohlížeče k uchování přístupu k objednávce
            a návaznosti rezervace. V testovacím režimu se demo data ukládají do
            prohlížeče. Přehled skutečně použitých technologií a jejich doby
            uchování je třeba před spuštěním ověřit a doplnit.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Analytické cookies
          </h2>
          <p>
            Pokud je analytika zapnutá, používáme Google Tag Manager a Google
            Analytics 4 k měření návštěvnosti a průchodu nákupem (například
            zobrazení stránek, výběr sedadel, zahájení platby a dokončená
            objednávka). Tyto nástroje se načtou až po vašem výslovném souhlasu
            tlačítkem „Přijmout analytické cookies“. Do té doby se žádný
            analytický skript nenačítá a nic se neodesílá. Odmítnutí nemá vliv na
            možnost koupit vstupenky. Neodesíláme jména, e-mailové adresy,
            telefonní čísla, přístupové odkazy k objednávkám, QR kódy ani
            odkazy na platební relace a adresy stránek se předávají bez
            identifikátoru objednávky a bez parametrů. Souhlas můžete kdykoli
            změnit nebo odvolat odkazem „Nastavení analytických cookies“
            v patičce stránky. Doba uchování údajů a případný přenos mimo
            Evropský hospodářský prostor je třeba před spuštěním doplnit podle
            nastavení účtu u poskytovatele.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">Vaše práva</h2>
          <p>
            Podle okolností můžete požádat o přístup k údajům, jejich opravu,
            výmaz, omezení zpracování nebo přenositelnost a vznést námitku.
            Některá práva mají zákonné podmínky nebo výjimky. S žádostí se
            obraťte na uvedený kontakt. Můžete také podat stížnost u{" "}
            <a className="text-rose-700 underline" href="https://uoou.gov.cz/">
              Úřadu pro ochranu osobních údajů
            </a>
            .
          </p>
        </section>
      </Card>
    </div>
  );
}
