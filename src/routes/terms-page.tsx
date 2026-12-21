import { Link } from "@tanstack/react-router";
import { Card } from "../components/ui";

const h2 = "text-lg font-semibold text-slate-900";
const link = "text-rose-700 underline";

const prices = [650, 600, 550, 350];

export function TermsPage() {
  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <h1 className="text-3xl font-bold text-slate-900">
        Všeobecné obchodní podmínky
      </h1>
      <p className="mt-2 text-sm text-slate-600">
        Prodej vstupenek na Galavečer Tumbao 2027 · platné od 21. 12. 2026
      </p>
      <Card className="mt-6 space-y-6 rounded-2xl border border-slate-200 bg-white p-6 text-sm leading-6 text-slate-700 shadow-sm">
        <section>
          <h2 className={h2}>1. Prodávající</h2>
          <p>
            <strong>TUMBAO, z.s.</strong>, spolek zapsaný ve spolkovém rejstříku
            <br />
            Sídlo: Župní 8, 266 01 Tetín
            <br />
            IČO: 06408079
            <br />
            Jedná za ni: Petra Kellerová
            <br />
            E-mail:{" "}
            <a className={link} href="mailto:petra@tumbao.cz">
              petra@tumbao.cz
            </a>
            <br />
            Telefon:{" "}
            <a className={link} href="tel:+420603555461">
              +420 603 555 461
            </a>
            <br />
            Bankovní spojení: 224160185/0600 (MONETA Money Bank)
          </p>
          <p className="mt-2">
            Tyto podmínky upravují prodej vstupenek prostřednictvím tohoto
            webu mezi prodávajícím a kupujícím. Kupující je spotřebitel i
            podnikatel. Pro spotřebitele platí zvláštní ustanovení zákona
            č. 89/2012 Sb., občanský zákoník, a zákona č. 634/1992 Sb.,
            o ochraně spotřebitele.
          </p>
        </section>

        <section>
          <h2 className={h2}>2. Předmět prodeje a ceny</h2>
          <p>
            Prodávající prodává vstupenky na místa k sezení na akci{" "}
            <strong>Galavečer Tumbao 2027</strong>, která se koná{" "}
            <strong>29. 5. 2027 v GoJa Music Hall, Praha</strong>. Každé místo
            je určeno číslem v mapě sálu; ke každému zakoupenému místu patří
            jedna vstupenka s vlastním QR kódem.
          </p>
          <p className="mt-2">
            Cena závisí na barevném sektoru, ve kterém místo leží. Platné ceny
            za jednu vstupenku jsou{" "}
            {prices.map((price, index) => (
              <span key={price}>
                {index > 0 ? (index === prices.length - 1 ? " nebo " : ", ") : ""}
                <strong>{price} Kč</strong>
              </span>
            ))}
            . Ceny jsou uvedeny v českých korunách (CZK) a konečná cena
            objednávky je zobrazena před jejím zaplacením. Kupující neplatí
            žádný poplatek navíc, pokud takový poplatek není před zaplacením
            výslovně uveden.
          </p>
          <p className="mt-2">
            Místa označená šedě jsou vyhrazena pořadatelem a nejsou v prodeji.
          </p>
        </section>

        <section>
          <h2 className={h2}>3. Objednávka a uzavření smlouvy</h2>
          <ol className="list-decimal space-y-1 pl-5">
            <li>
              Kupující vybere v mapě sálu volná místa. Výběr lze před
              zaplacením měnit a rušit.
            </li>
            <li>
              Po potvrzení výběru jsou místa pro kupujícího rezervována po
              omezenou dobu (zpravidla 10 minut), kterou ukazuje odpočet
              v záhlaví stránky. Pokud kupující do této doby neuhradí
              objednávku, rezervace zanikne a místa se vrátí do prodeje.
            </li>
            <li>
              Kupující vyplní jméno a e-mail (telefon a fakturační údaje jsou
              volitelné) a před odesláním může zkontrolovat a opravit zadané
              údaje i vybraná místa.
            </li>
            <li>
              Odesláním objednávky s povinností platby kupující potvrzuje, že
              se seznámil s těmito podmínkami a se{" "}
              <Link to="/gdpr" className={link}>
                zásadami ochrany osobních údajů
              </Link>
              .
            </li>
            <li>
              Kupní smlouva je uzavřena okamžikem, kdy je platba kupujícího
              úspěšně přijata a prodávající mu potvrdí objednávku (na stránce
              objednávky a e-mailem). Prodávající může objednávku odmítnout,
              pokud ji nelze splnit, a v takovém případě vrátí již zaplacenou
              částku.
            </li>
          </ol>
        </section>

        <section>
          <h2 className={h2}>4. Platební podmínky</h2>
          <p>
            Vstupenky se platí předem, online, v české měně (CZK). Online
            platba bude na tomto webu k dispozici bankovními platebními
            tlačítky po spuštění napojení na platební bránu (u poskytovatele
            jsou tato tlačítka již aktivována, ale web je zatím neprovozuje);
            platba kartou bude k dispozici až po schválení karetními asociacemi
            VISA a Mastercard. Spuštění jednotlivých způsobů platby oznámíme na
            webu. Platba probíhá na zabezpečené
            stránce poskytovatele platebních služeb{" "}
            <strong>Comgate a.s.</strong> (platební instituce licencovaná
            Českou národní bankou). Prodávající ani tento web nezískávají ani
            neukládají číslo platební karty ani přihlašovací údaje do
            bankovnictví. Komunikace s webem je chráněna protokolem HTTPS.
            Podrobnosti najdete na stránce{" "}
            <Link to="/platba" className={link}>
              Platba a doručení vstupenek
            </Link>
            .
          </p>
          <p className="mt-2">
            Každá objednávka má své číslo, které slouží jako reference platby
            pro případné dotazy a reklamace. Platba je považována za uhrazenou
            okamžikem jejího potvrzení platební bránou.
          </p>
        </section>

        <section>
          <h2 className={h2}>5. Dodací podmínky</h2>
          <p>
            Vstupenky jsou elektronické. Po zaplacení je kupující obdrží
            e-mailem na zadanou adresu a zároveň jsou dostupné na stránce
            objednávky. Vstupenka obsahuje QR kód, který se kontroluje při
            vstupu; můžete ji předložit na displeji telefonu nebo vytištěnou.
            Fyzické doručování se neprovádí, proto nejsou účtovány žádné
            náklady na dodání.
          </p>
          <p className="mt-2">
            QR kód je možné při vstupu použít pouze jednou, další pokus o
            vstup se stejným kódem bude odmítnut. Vstupenku proto nesdílejte
            ani nezveřejňujte. Pokud e-mail do několika minut nedorazí,
            zkontrolujte složku s nevyžádanou poštou, případně nás kontaktujte;
            vstupenky Vám pošleme znovu se stejným kódem.
          </p>
        </section>

        <section>
          <h2 className={h2}>6. Odstoupení od smlouvy, zrušení a změna akce</h2>
          <p>
            Vstupenka je službou spojenou s volnočasovou aktivitou
            vykonávanou k určitému datu. Podle § 1837 písm. j) občanského
            zákoníku proto spotřebitel nemůže od smlouvy odstoupit do 14 dnů
            bez uvedení důvodu a zaplacené vstupné se z tohoto důvodu
            nevrací. Tím nejsou dotčena práva kupujícího z vadného plnění
            ani jiná práva podle zákona.
          </p>
          <p className="mt-2">
            Pokud se akce nekoná, vrátí prodávající kupujícím plnou cenu
            vstupenek bez zbytečného odkladu, nejpozději do 14 dnů od oznámení
            zrušení, a to stejným způsobem, jakým bylo placeno (tedy na účet,
            ze kterého platba přišla, resp. na kartu, bude-li platba kartou
            spuštěna). Při přesunu termínu nebo změně místa
            konání bude kupující informován e-mailem; vstupenky zůstávají
            v platnosti pro nový termín a kupující má právo na vrácení
            vstupného, pokud mu změna nevyhovuje.
          </p>
          <p className="mt-2">
            Dokud objednávka nebyla zaplacena, může ji kupující kdykoli zrušit
            na stránce objednávky; rezervovaná místa se tím uvolní.
          </p>
        </section>

        <section>
          <h2 className={h2}>7. Práva z vadného plnění a reklamace</h2>
          <p>
            Reklamaci (např. vstupenka nebyla doručena, QR kód nelze načíst,
            kupující byl zatížen chybnou částkou nebo se akce podstatně
            liší od popisu) uplatněte e-mailem na{" "}
            <a className={link} href="mailto:petra@tumbao.cz">
              petra@tumbao.cz
            </a>
            , telefonicky na +420 603 555 461 nebo písemně na adrese sídla
            prodávajícího. Uveďte číslo objednávky, jméno a popis vady.
          </p>
          <p className="mt-2">
            Prodávající potvrdí přijetí reklamace a rozhodne o ní do tří
            pracovních dnů; reklamaci včetně odstranění vady vyřídí bez
            zbytečného odkladu, nejpozději do 30 dnů od jejího uplatnění,
            pokud se strany nedohodnou na delší lhůtě. Vadu lze odstranit
            zejména opětovným zasláním vstupenky, vydáním náhradní vstupenky
            na stejné místo nebo vrácením ceny vstupenky. O vyřízení
            reklamace obdrží kupující písemné potvrzení.
          </p>
        </section>

        <section>
          <h2 className={h2}>8. Mimosoudní řešení sporů</h2>
          <p>
            Spotřebitel může při sporu s prodávajícím, který se nepodařilo
            vyřešit přímo, podat návrh na mimosoudní řešení sporu České
            obchodní inspekci (
            <a className={link} href="https://www.coi.gov.cz/">
              www.coi.gov.cz
            </a>
            ). Spotřebitel může využít také platformu pro řešení sporů
            online na{" "}
            <a
              className={link}
              href="https://ec.europa.eu/consumers/odr/"
              target="_blank"
              rel="noopener noreferrer"
            >
              ec.europa.eu/consumers/odr
            </a>
            . Dozor nad dodržováním povinností prodávajícího vykonává Česká
            obchodní inspekce.
          </p>
        </section>

        <section>
          <h2 className={h2}>9. Osobní údaje</h2>
          <p>
            Informace o tom, jaké osobní údaje zpracováváme, proč, komu je
            předáváme a jaká máte práva, najdete v{" "}
            <Link to="/gdpr" className={link}>
              zásadách ochrany osobních údajů
            </Link>
            .
          </p>
        </section>

        <section>
          <h2 className={h2}>10. Závěrečná ustanovení</h2>
          <p>
            Smluvní vztah se řídí právním řádem České republiky. Prodávající
            může tyto podmínky změnit; na objednávku se vždy použije znění
            platné v okamžiku jejího odeslání. Smlouva je uzavírána v českém
            jazyce a prodávající ji archivuje v rámci evidence objednávek;
            kupující ji má k dispozici ve své objednávce a v potvrzovacím
            e-mailu.
          </p>
        </section>
      </Card>
    </div>
  );
}
