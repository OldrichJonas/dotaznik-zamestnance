# dotaznik-zamestnance

Webový dotazník pro nástup nového zaměstnance (čeština / ukrajinština / angličtina).
Jeden soubor `index.html` bez závislostí, data se odesílají do Google Apps Script
(`apps-script/Code.gs`).

## Co dotazník umí

1. **Načtení údajů z dokladů** – zaměstnanec nejdřív vyfotí doklady (OP / pas, doklad o pobytu,
   kartičku pojišťovny…) a údaje se předvyplní do formuláře. Předvyplněná pole jsou žlutá,
   dokud je zaměstnanec nezkontroluje / neupraví. Vyplňují se jen prázdná pole.
   - **Celé doklady** (adresa, pobyt, oprávnění k práci, pojišťovna…): Apps Script → Claude API
     (vision, strukturovaný výstup). Zapíná se `CONFIG.aiExtract = true` v `index.html`
     po nasazení nového `Code.gs` s klíčem `ANTHROPIC_API_KEY`.
   - **Záložně lokálně v prohlížeči**: strojově čitelná zóna (MRZ) pasů a průkazů (Tesseract.js
     z CDN, ICAO 9303 TD1/TD3 včetně kontrolních číslic) – jméno, příjmení, datum narození,
     pohlaví, občanství, číslo a platnost dokladu. Funguje i bez API klíče.
2. **Úplnost údajů pro JMHZ a PAMICA** – formulář se přizpůsobuje občanství, adrese a situaci
   zaměstnance a hlídá podmínky registrace zaměstnance (REGZEC, akce A1 – nástup) a údaje
   pro měsíční hlášení (prohlášení poplatníka, slevy, děti). Panel „Kontrola úplnosti“
   ukazuje, co chybí; bez povinných údajů zaměstnance nelze dotazník odeslat.
3. **Export** – k dotazníku se přikládá:
   - `jmhz.attributes` – údaje hlášení REGZEC A1 s ID atributů dle *Definice externí datové věty 1.5.0.3*,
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

## Nastavení Apps Script

1. Vytvořte projekt Apps Script, vložte `apps-script/Code.gs` (nebo z něj převezměte
   `extractDocuments_()` + `callClaude_()` do stávajícího skriptu a v `doPost` přidejte větev
   `action === "extract"`).
2. Vlastnosti skriptu: `ANTHROPIC_API_KEY`, `DRIVE_FOLDER_ID`, volitelně `SHEET_ID`, `NOTIFY_EMAIL`,
   `EXTRACT_LIMIT_HOUR` (výchozí 40 čtení / hod).
3. Nasadit jako webovou aplikaci (spouštět jako „Já“, přístup „Kdokoli“), URL vložit do
   `CONFIG.scriptUrl`, pak `CONFIG.aiExtract = true`.

Čtení dokladů posílá fotografie dokladů do Claude API (Anthropic) – zpracovatel osobních údajů;
zaměstnavatel by s ním měl mít ošetřené zpracování (DPA) a uvést ho v informacích o zpracování.

## Import do PAMICA a JMHZ

- PAMICA: *Soubor → Datová komunikace → XML import* souboru `PAMICA_*.xml`.
  `externalIdentifier` zabraňuje duplicitám při opakovaném importu.
- OIČ (osobní identifikační číslo ČSSZ) a ID zaměstnání se do PAMICA načtou z ePortálu ČSSZ
  (import CSV) – dotazník je nezjišťuje.
- Datum skončení (10224) se při nástupu nevyplňuje; datum podpisu prohlášení poplatníka
  (10575) doplní zaměstnavatel při podpisu.

## Zdroje

- ČSSZ – Pro vývojáře JMHZ: https://www.cssz.gov.cz/pro-vyvojare-jmhz
- MPSV – Definice externí datové věty REGZEC 1.5.0.3 a datový slovník JMHZ 1.5.0.3 (developers.mpsv.cz)
- STORMWARE – XSD PAMICA v2: https://api.stormware.cz/xsd-pamica/
