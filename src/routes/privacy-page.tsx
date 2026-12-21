import { Link } from "@tanstack/react-router";
import { Card } from "../components/ui";

export function PrivacyPage() {
  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <h1 className="text-3xl font-bold text-slate-900">
        Ochrana osobních údajů
      </h1>
      <p className="mt-2 text-sm text-slate-600">
        Platné od 21. 12. 2026 · týká se prodeje vstupenek na Galavečer Tumbao 2027
      </p>
      <Card className="mt-6 space-y-6 rounded-2xl border border-slate-200 bg-white p-6 text-sm leading-6 text-slate-700 shadow-sm">
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Kdo za údaje odpovídá
          </h2>
          <p>
            Správcem osobních údajů je <strong>TUMBAO, z.s.</strong>, IČO
            06408079, se sídlem Župní 8, 266 01 Tetín, za kterou jedná Petra
            Kellerová. Kontakt pro dotazy a žádosti k osobním údajům:{" "}
            <a
              className="text-rose-700 underline"
              href="mailto:petra@tumbao.cz"
            >
              petra@tumbao.cz
            </a>
            , tel. +420 603 555 461. Podmínky samotného prodeje najdete ve{" "}
            <Link to="/podminky" className="text-rose-700 underline">
              všeobecných obchodních podmínkách
            </Link>
            .
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Jaké údaje zpracováváme
          </h2>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <strong>Údaje z objednávky:</strong> jméno a e-mail (povinné),
              telefon, název společnosti a DIČ (volitelné), vybraná místa,
              cena, číslo a stav objednávky, čas vytvoření a zaplacení.
            </li>
            <li>
              <strong>Údaje o platbě:</strong> stav a identifikátor platby,
              částka a měna. Číslo platební karty nikdy nevidíme ani
              neukládáme, zadáváte jej na stránce platební brány.
            </li>
            <li>
              <strong>Vstupenky:</strong> kód vstupenky (QR) a údaje o
              odbavení při vstupu (čas a výsledek kontroly).
            </li>
            <li>
              <strong>Komunikace:</strong> e-maily s potvrzením objednávky a
              vstupenkami, záznam o jejich odeslání a doručení a vaše dotazy
              či reklamace.
            </li>
            <li>
              <strong>Technické údaje:</strong> IP adresa a údaje o zařízení
              v provozních záznamech serverů, nezbytné pro provoz a ochranu
              před zneužitím.
            </li>
          </ul>
          <p className="mt-2">
            Bez jména a e-mailu nelze objednávku dokončit. Žádné údaje
            nezpracováváme automatizovaným rozhodováním ani profilováním.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Proč údaje zpracováváme a na jakém základě
          </h2>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              rezervace a prodej míst, přijetí platby, doručení vstupenek,
              ověření vstupu a vrácení peněz při zrušení akce –{" "}
              <em>plnění smlouvy</em> (čl. 6 odst. 1 písm. b) GDPR);
            </li>
            <li>
              účetnictví a daňové povinnosti –{" "}
              <em>plnění právní povinnosti</em> (čl. 6 odst. 1 písm. c));
            </li>
            <li>
              zabezpečení webu, prevence zneužití a evidence odbavení,
              vyřizování reklamací a ochrana našich právních nároků –{" "}
              <em>oprávněný zájem</em> (čl. 6 odst. 1 písm. f));
            </li>
            <li>
              měření návštěvnosti a průchodu nákupem pomocí analytických
              cookies – pouze s vaším <em>souhlasem</em> (čl. 6 odst. 1
              písm. a)).
            </li>
          </ul>
          <p className="mt-2">
            Údaje nepoužíváme k zasílání obchodních sdělení ani marketingu.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Komu údaje předáváme (zpracovatelé a příjemci)
          </h2>
          <p>
            K provozu využíváme následující poskytovatele. Údaje jim
            předáváme jen v rozsahu nutném pro jejich službu.
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>
              <strong>Supabase</strong> (Supabase, Inc.) – databáze objednávek
              a vstupenek, serverové funkce a přihlášení personálu. Údaje jsou
              uloženy v databázi tohoto poskytovatele.
            </li>
            <li>
              <strong>Render</strong> (Render Services, Inc.) – hosting
              webové aplikace, který při zobrazení stránky zpracovává
              technické údaje (IP adresa, záznamy o přístupu).
            </li>
            <li>
              <strong>Resend</strong> (Resend, Inc.) – odesílání e-mailů
              s potvrzením objednávky a vstupenkami; zpracovává vaši e-mailovou
              adresu, jméno a obsah zprávy.
            </li>
            <li>
              <strong>Comgate a.s.</strong> (Česká republika) – poskytovatel
              platební brány a platební instituce licencovaná Českou národní
              bankou. Při platbě mu předáváme číslo a částku objednávky; údaje
              o platební kartě zadáváte přímo jemu. Comgate zpracovává údaje
              o platbě také jako samostatný správce podle vlastních podmínek,
              mj. kvůli zákonným povinnostem platebních institucí (zejména
              opatření proti legalizaci výnosů z trestné činnosti).
            </li>
            <li>
              <strong>Google</strong> (Google Ireland Limited) – písmo
              Rubik načítané ze služby Google Fonts (poskytovatel při tom
              zachytí vaši IP adresu) a po vašem souhlasu Google Tag Manager
              a Google Analytics 4 (viz níže).
            </li>
          </ul>
          <p className="mt-2">
            Dále mají k údajům přístup pověření členové týmu pořadatele, kteří
            spravují objednávky a kontrolují vstupenky, a naši účetní a
            právní poradci, pokud to vyžaduje zákon. Údaje neprodáváme.
          </p>
          <p className="mt-2">
            Někteří z uvedených poskytovatelů jsou usazeni nebo mohou údaje
            zpracovávat mimo Evropský hospodářský prostor, zejména v USA.
            Přenos je založen na rozhodnutí Evropské komise o odpovídající
            ochraně (EU–US Data Privacy Framework) u poskytovatelů, kteří
            se k němu přihlásili, nebo na standardních smluvních doložkách
            schválených Evropskou komisí.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Jak dlouho údaje uchováváme
          </h2>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <strong>Objednávky a vstupenky</strong> včetně údajů o odbavení
              uchováváme po dobu nezbytnou pro vyřízení reklamací, vrácení
              peněz a ochranu právních nároků, nejdéle 3 roky od konání
              akce (obecná promlčecí lhůta).
            </li>
            <li>
              <strong>Účetní doklady</strong> uchováváme po dobu stanovenou
              zákonem o účetnictví (5 let od konce účetního období, jehož se
              týkají).
            </li>
            <li>
              <strong>Nezaplacené a vypršelé rezervace:</strong> rezervace
              se po vypršení doby rezervace automaticky uvolní; související
              údaje uchováváme jen po dobu nezbytnou pro technickou správu
              a řešení případných sporů o platbu.
            </li>
            <li>
              <strong>Dotazy a reklamace</strong> uchováváme po dobu
              jejich vyřízení a následně do uplynutí promlčecí lhůty.
            </li>
            <li>
              <strong>Analytická data</strong> (jen po souhlasu) jsou
              uchovávána podle nastavení účtu Google Analytics; neobsahují
              jména, e-maily ani čísla objednávek.
            </li>
          </ul>
          <p className="mt-2">
            Po uplynutí lhůt údaje smažeme nebo anonymizujeme.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">
            Údaje v prohlížeči
          </h2>
          <p>
            Pro fungování objednávky ukládáme v prohlížeči (v úložišti
            sessionStorage) přístupový klíč k právě rozdělané objednávce,
            abyste se po obnovení stránky nebo návratu z platby k objednávce
            dostali. Tyto údaje jsou nezbytné pro službu, zůstávají jen ve
            vašem prohlížeči a po zavření karty nebo okna zaniknou. Pokud
            povolíte analytiku, uložíme do úložiště localStorage také
            informaci o vaší volbě (souhlas či odmítnutí) a o již odeslaných
            nákupech, aby se nákup neměřil opakovaně. Souhlas nebo odmítnutí
            lze kdykoli změnit.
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
            v patičce stránky. Odvoláním souhlasu není dotčena zákonnost
            zpracování před jeho odvoláním.
          </p>
        </section>
        <section>
          <h2 className="text-lg font-semibold text-slate-900">Vaše práva</h2>
          <p>
            Podle okolností máte právo na přístup k údajům, jejich opravu,
            výmaz, omezení zpracování a přenositelnost, právo vznést námitku
            proti zpracování na základě oprávněného zájmu a právo odvolat
            souhlas. Některá práva mají zákonné podmínky nebo výjimky (např.
            údaje nelze smazat dříve, než uplyne zákonná lhůta pro účetní
            doklady). S žádostí se obraťte na uvedený kontakt; odpovíme
            nejpozději do jednoho měsíce. Máte také právo podat stížnost u{" "}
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
