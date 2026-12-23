# dotaznik-zamestnance

Webový dotazník pro nástup nového zaměstnance (čeština / ukrajinština / angličtina).
Jeden soubor `index.html` bez závislostí, data se odesílají do Google Apps Script
(`apps-script/Code.gs`).

## Průběh pro zaměstnance

0. **Výběr jazyka** (čeština / ukrajinština / angličtina) – úvodní obrazovka, s `?lang=` se přeskočí.
1. **Připravte si…** – zaměstnanec zvolí občanství (ČR / EU-EHP-Švýcarsko / jiná země) a dostane
   seznam dokladů a údajů, které bude potřebovat (doklady, číslo účtu, pojišťovna, děti, studium,
   důchod…). Seznam se liší podle skupiny – pro cizince obsahuje doklad o pobytu, povolení
   k zaměstnání, TIN apod. Zde zaměstnanec potvrzuje informaci o zpracování osobních údajů.
2. **Vyfocení dokladů** – každý doklad zvlášť (OP přední/zadní strana, pas, vízum v pasu, pobyt, povolení,
   kartička nebo potvrzení pojišťovny (A4), další). Po stisku „Uložit doklady a načíst údaje“:
   1. **uložení** – fotografie (JPEG do 3000 px, PDF beze změny) se hned uloží do složky
      zaměstnance na Google Disku (archiv pro případné kontroly úřadů); vyžaduje se výslovný
      souhlas s pořizováním kopií dokladů,
   2. **kontrola čitelnosti** – příliš malé fotky (< 1000 px) se odmítnou hned v prohlížeči,
      ostatní posoudí Claude; nečitelný doklad se označí s konkrétní radou („rozmazané,
      vyfoťte znovu…“) a tlačítkem **Vyfotit znovu** – nová fotka nahradí nečitelnou i v archivu,
   3. **vytěžení** – údaje ze všech dokladů se načtou jedním dotazem a předvyplní do formuláře
      (žlutá pole – vyplňují se jen prázdná pole, ruční opravy se nepřepisují). Více než
      8 dokladů se čte po částech; beze změny dokladů se znovu nečte. Bez API klíče / se starším skriptem se čte
      jen strojově čitelná zóna (MRZ) lokálně v prohlížeči (Tesseract.js).
3. **Formulář** k doplnění a kontrole, panel „Kontrola úplnosti“, odeslání.

**Rozpracovaný dotazník** přežije obnovení stránky. Vyplněné údaje jsou v `sessionStorage`
(zmizí zavřením karty), fotografie v úložišti prohlížeče (IndexedDB) na telefonu zaměstnance –
smažou se po odeslání, tlačítkem „Začít znovu“, jinak při dalším otevření dotazníku po 24 hodinách.

**Opakované odeslání** (výpadek spojení, dvojí klepnutí) nic nezdvojí: stejná data se jen potvrdí,
změněná data přepíší XML, JSON i řádek v tabulce a přijde e-mail „Opravený dotazník“.

## Co dotazník umí

1. **Načtení údajů z dokladů** – viz výše. Zapíná se `CONFIG.aiExtract` v `index.html` (výchozí
   zapnuto); pokud nasazený Apps Script neodpoví `version ≥ 2`, dotazník se automaticky chová
   postaru (doklady se pošlou až s dotazníkem, čte se jen MRZ).
2. **Úplnost údajů pro JMHZ a PAMICA** – formulář se přizpůsobuje občanství, adrese a situaci
   zaměstnance a hlídá podmínky registrace zaměstnance (REGZEC, akce A1 – nástup) a údaje
   pro měsíční hlášení (prohlášení poplatníka, slevy, děti). Panel „Kontrola úplnosti“
   ukazuje, co chybí; bez povinných údajů zaměstnance nelze dotazník odeslat.
3. **Export** – k dotazníku se přikládá:
   - `jmhz.attributes` – údaje hlášení REGZEC A1 s ID atributů dle *Definice externí datové věty 1.5.0.4*,
   - `jmhz.schema` – verze hlášení podle data nástupu: od 1. 1. 2027 REGZEC 2027, dřívější nástup
     REGZEC 2025,
   - `jmhz.notices` – upozornění pro mzdovou účetní: nejdřívější den podání registrace (méně než
     9 dní před nástupem), starší verze hlášení, platnost pracovního oprávnění mimo rozsah, který
     JMHZ přijímá (1. 1. 2020 – 1. 1. 2028). Jsou to jen upozornění, odeslání neblokují,
   - `documentCheck`, `documentWarnings` – které doklady jsou nečitelné či neověřené a co v nich nesedí,
   - `jmhz.missingForEmployer` – co musí doplnit zaměstnavatel,
   - `pamica.xml` – XML pro import zaměstnance do PAMICA (XML API v2, `dataPack` → `emp:employee`),
     ověřeno proti XSD `employee.xsd` / `empType.xsd` verze 2. JMHZ údaje, pro které PAMICA XSD
     nemá prvek (platnost pobytu, místo výkonu práce dle smlouvy a kód obce, zaměstnání malého
     rozsahu, důvod volného přístupu 22/23 …), jsou v poznámce zaměstnance.

## Údaje zaměstnavatele

Oddíl 10 „Pracovní zařazení“ (CZ-ISCO, pracovní režim, místo výkonu práce + kód obce,
pořadí vztahu, doba určitá/neurčitá, …) vyplňuje mzdová účetní. Lze je předvyplnit odkazem –
**každý parametr URL se jménem pole předvyplní dané pole**, např.:

```
index.html?klient=Firma%20s.r.o.&ico=12345678&position=Skladník&iscoCode=93331
  &workCity=Brno&workCityCode=582786&contractPlace=Brno,%20Vídeňská%201&workMode=2
  &continuousOp=N&isManager=N&fixedTerm=indef&employmentOrder=1&startDate=2027-01-04
```

- `?rezim=zamestnavatel` – údaje zaměstnavatele jsou povinné (jinak jsou jen informativní
  a vypíší se v e-mailu / tabulce jako „doplnit“).
- `?lang=uk` / `?lang=en` – výchozí jazyk.
- `?kod=…` – kód odkazu, je-li ve vlastnostech skriptu nastaven `FORM_CODE` (viz níže).

## Nastavení Apps Script

1. Do projektu Apps Script vložte `apps-script/Code.gs` (nahradí stávající `doPost`/`doGet`).
2. Vlastnosti skriptu: `ANTHROPIC_API_KEY`, `DRIVE_FOLDER_ID`, volitelně `SHEET_ID`, `NOTIFY_EMAIL`,
   `FORM_CODE` (doporučeno), `EXTRACT_LIMIT_HOUR` (výchozí 40 čtení / hod), `EXTRACT_LIMIT_DAY`
   (100 čtení / den – strop nákladů), `SUBMIT_LIMIT_HOUR` (60 dotazníků / hod),
   `UPLOAD_LIMIT_HOUR` (300 souborů / hod), `DRAFT_DAYS` (30), `CLAUDE_MODEL`.
3. *Nasadit → Spravovat nasazení → Upravit → Nová verze* (URL zůstane stejná; spouštět jako „Já“,
   přístup „Kdokoli“). Otevřením URL `/exec` v prohlížeči ověříte, že vrací `"version":4`.
4. V editoru vyberte funkci `zkontrolovatNastaveni` a dejte *Spustit* (napoprvé povolte přístup).
   Protokol ukáže, co je v pořádku a co opravit. Funkce zároveň založí denní spouštěč
   `cleanupDrafts`, který maže složky `_ROZPRACOVÁNO …` (zaměstnanec nafotil doklady, ale dotazník
   neodeslal) starší než `DRAFT_DAYS`.

### Automatické nasazení

Po sloučení změny `apps-script/` do `main` nasadí skript GitHub Actions (*Nasadit skript do Googlu*)
jako novou verzi stávajícího nasazení – adresa `/exec` ani vlastnosti skriptu se nemění. Pak ověří,
že běží správná `VERSION`; když ne, vrátí předchozí verzi. Úpravy provedené přímo v editoru Apps
Script se přitom přepíší.

Jednorázově je potřeba zapnout *Google Apps Script API* (https://script.google.com/home/usersettings)
a obsah souboru `~/.clasprc.json` z příkazu `clasp login` uložit jako GitHub secret `CLASPRC_JSON`.
Je to přístup k Apps Script projektům daného účtu – **patří jen do secrets**, nikam jinam. Zrušit ho
lze na https://myaccount.google.com/connections. Bez něj se nic nenasazuje a platí ruční postup výše.

### Kód odkazu (ochrana proti cizím odesláním)

Adresa skriptu je veřejně vidět ve zdrojovém kódu stránky. Nastavte proto vlastnost `FORM_CODE` na
alespoň 12 náhodných písmen a číslic (bez mezer a čárek) a zaměstnancům posílejte odkaz s `?kod=…`.
Bez správného kódu skript nic neuloží, nepřečte ani nepřijme. Více kódů oddělte čárkou – např. jiný
pro každého klienta; vyřazením kódu z vlastnosti odkaz přestane platit. **Kód nevkládejte do
repozitáře.** Bez `FORM_CODE` funguje dotazník jako dosud, chrání ho jen limity.

Složka zaměstnance (v `DRIVE_FOLDER_ID`) se vytvoří při uložení první fotky jako
`_ROZPRACOVÁNO <datum> [id]`, po odeslání se přejmenuje na `<datum> – Příjmení Jméno – klient [id]`
a obsahuje fotky dokladů, `vytezeni.json` (co bylo přečteno automaticky), `dotaznik.json`
a `PAMICA_*.xml`. Nahrazené (nečitelné) fotky jdou do koše.

Čtení dokladů posílá fotografie dokladů do Claude API (Anthropic) – zpracovatel osobních údajů;
zaměstnavatel by s ním měl mít ošetřené zpracování (DPA) a uvést ho v informacích o zpracování.
Pořizování kopií občanského průkazu / pasu je podmíněno souhlasem držitele (proto samostatný
souhlas v kroku 2); doporučujeme nechat texty souhlasů zkontrolovat pověřencem / právníkem.

## Import do PAMICA a JMHZ

- PAMICA **SQL**: *Soubor → Datová komunikace → XML import/export…*, soubor `PAMICA_*.xml`.
  Ve variantě **MDB** XML import personalistiky není – údaje se zatím zadávají ručně.
  `externalIdentifier` zabraňuje duplicitám při opakovaném importu.
- OIČ (osobní identifikační číslo ČSSZ) a ID zaměstnání se do PAMICA načtou z ePortálu ČSSZ
  (import CSV) – dotazník je nezjišťuje.
- Datum skončení (10224) se při nástupu nevyplňuje; datum podpisu prohlášení poplatníka
  (10575) doplní zaměstnavatel při podpisu.

## Zdroje

- ČSSZ – Pro vývojáře JMHZ: https://www.cssz.gov.cz/pro-vyvojare-jmhz
- MPSV – Definice externí datové věty REGZEC 1.5.0.4 a datový slovník JMHZ 1.5.0.4 (developers.mpsv.cz)
- STORMWARE – XSD PAMICA v2: https://api.stormware.cz/xsd-pamica/
