/**
 * Dotazník nového zaměstnance – backend (Google Apps Script, webová aplikace)
 *
 * Průběh:
 *   1) POST {action:"upload", sid, slot, name, type, data(base64), replaces}
 *        → uloží fotografii dokladu do složky zaměstnance (archiv), vrátí {ok, fileId}.
 *          Dokud dotazník není odeslán, je složka pojmenovaná „_ROZPRACOVÁNO …“.
 *   2) POST {action:"extract", sid, files:[{slot,type,data}], lang}
 *        → zkontroluje čitelnost a přečte údaje z dokladů (Claude API),
 *          vrátí {ok, fields, documents:[{index, readable, problem}], warnings}
 *   3) POST {…data dotazníku…, sid}
 *        → dokončí složku: přejmenuje ji, uloží JSON a PAMICA XML, zapíše řádek do tabulky, pošle e-mail.
 *          Opakované odeslání téhož dotazníku (stejné sid) nic nezdvojí – shodná data se jen potvrdí,
 *          změněná data přepíší soubory i řádek v tabulce.
 *   GET ?kod=… → {ok, service, version, code} – code: "ok" / "bad", je-li nastaven FORM_CODE
 *
 * Nastavení (Nastavení projektu → Vlastnosti skriptu):
 *   ANTHROPIC_API_KEY  – API klíč Claude (console.anthropic.com) – nutný pro čtení dokladů
 *   DRIVE_FOLDER_ID    – ID složky na Google Disku, kam se ukládají dotazníky a doklady
 *   SHEET_ID           – (volitelné) ID tabulky Google Sheets pro přehled
 *   NOTIFY_EMAIL       – (volitelné) e-mail mzdové účetní pro upozornění
 *   FORM_CODE          – (doporučeno) tajný kód odkazu; dotazník pak funguje jen s ?kod=… v adrese.
 *                        Více kódů oddělte čárkou (např. pro každého klienta jiný). Volte alespoň 12 náhodných znaků.
 *   CLAUDE_MODEL       – (volitelné) model pro čtení dokladů, výchozí claude-opus-5-5
 *   EXTRACT_LIMIT_HOUR – (volitelné) max. počet čtení dokladů za hodinu, výchozí 40
 *   EXTRACT_LIMIT_DAY  – (volitelné) max. počet čtení dokladů za den (strop nákladů), výchozí 100
 *   SUBMIT_LIMIT_HOUR  – (volitelné) max. počet odeslaných dotazníků za hodinu, výchozí 60
 *   UPLOAD_LIMIT_HOUR  – (volitelné) max. počet nahraných souborů za hodinu, výchozí 300
 *   DRAFT_DAYS         – (volitelné) po kolika dnech smazat neodeslané „_ROZPRACOVÁNO“ složky, výchozí 30
 *
 * Nasazení: Nasadit → Spravovat nasazení → Upravit → Nová verze (URL zůstane stejná),
 *           spouštět jako „Já“, přístup „Kdokoli“.
 * Kontrola: v editoru vyberte funkci zkontrolovatNastaveni a dejte Spustit – v protokolu vypíše, co je
 *           v pořádku a co opravit, a založí denní úklid neodeslaných složek (funkce cleanupDrafts).
 */

var VERSION = 4;
var DEFAULT_MODEL = 'claude-opus-5-5';
var MAX_EXTRACT_FILES = 8;
var MAX_EXTRACT_BYTES = 21 * 1024 * 1024;
var MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
var MAX_SUBMIT_FILES = 30;
var MAX_READS_PER_FORM = 12;
var FILE_TYPES = /^(image\/[a-z0-9.+-]+|application\/pdf)$/i;
var DRAFT_PREFIX = '_ROZPRACOVÁNO';

var SLOT_NAMES = {
  id_front: 'doklad totožnosti – přední strana / strana s fotografií',
  id_back: 'doklad totožnosti – zadní strana',
  visa: 'strana cestovního pasu s českým vízem nebo štítkem dočasné ochrany',
  residence: 'doklad o pobytu v ČR (průkaz, karta, případně vízum) – přední strana',
  residence_back: 'doklad o pobytu v ČR – zadní strana',
  permit: 'povolení k zaměstnání',
  insurance: 'doklad o zdravotním pojištění – kartička pojišťovny, potvrzení pojišťovny na papíru A4, EHIC nebo A1',
  other: 'jiný doklad'
};
var SLOT_FILE = {
  id_front: 'Doklad totožnosti - predni', id_back: 'Doklad totožnosti - zadni',
  visa: 'Vizum v pasu', residence: 'Pobyt - predni', residence_back: 'Pobyt - zadni', permit: 'Povoleni k zamestnani',
  insurance: 'Zdravotni pojisteni', other: 'Dalsi doklad'
};

function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'Neplatná data' });
  }
  if (!body || typeof body !== 'object') return json_({ ok: false, error: 'Neplatná data' });
  try {
    if (!codeOk_(body.code)) return json_({ ok: false, code: 'bad', error: 'Neplatný odkaz – otevřete dotazník přesně tím odkazem, který jste dostali.' });
    if (body.action === 'upload') return json_(uploadDocument_(body));
    if (body.action === 'extract') return json_(extractDocuments_(body));
    return json_(saveSubmission_(body));
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function doGet(e) {
  var o = { ok: true, service: 'dotaznik-zamestnance', version: VERSION };
  if (prop_('FORM_CODE')) o.code = codeOk_(e && e.parameter && e.parameter.kod) ? 'ok' : 'bad';
  return json_(o);
}

// Kód odkazu: bez nastaveného FORM_CODE je dotazník přístupný každému, kdo zná adresu.
function codeOk_(code) {
  var codes = String(prop_('FORM_CODE') || '').split(/[,;\s]+/).filter(String);
  return !codes.length || codes.indexOf(String(code || '')) >= 0;
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function prop_(k) {
  return PropertiesService.getScriptProperties().getProperty(k);
}

function stamp_() {
  return Utilities.formatDate(new Date(), 'Europe/Prague', 'yyyy-MM-dd HH-mm');
}

/* =====================================================================
   SLOŽKA ZAMĚSTNANCE (podle sid – náhodného identifikátoru relace dotazníku)
   ===================================================================== */

function rootFolder_() {
  return prop_('DRIVE_FOLDER_ID') ? DriveApp.getFolderById(prop_('DRIVE_FOLDER_ID')) : DriveApp.getRootFolder();
}

function validSid_(sid) {
  return typeof sid === 'string' && /^[a-f0-9]{16,32}$/.test(sid);
}

function sessionFolder_(sid, create) {
  if (!validSid_(sid)) {
    if (!create) return null;
    return rootFolder_().createFolder(DRAFT_PREFIX + ' ' + stamp_());
  }
  var cache = CacheService.getScriptCache();
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var id = cache.get('sid_' + sid);
    if (id) {
      try { return DriveApp.getFolderById(id); } catch (e) { /* smazaná – hledat dál */ }
    }
    var it = rootFolder_().searchFolders('title contains "' + sid + '" and trashed = false');
    var folder = it.hasNext() ? it.next() : null;
    if (!folder && create) folder = rootFolder_().createFolder(DRAFT_PREFIX + ' ' + stamp_() + ' [' + sid + ']');
    if (folder) cache.put('sid_' + sid, folder.getId(), 21600);
    return folder;
  } finally {
    lock.releaseLock();
  }
}

function isInFolder_(file, folder) {
  var p = file.getParents();
  while (p.hasNext()) if (p.next().getId() === folder.getId()) return true;
  return false;
}

/* =====================================================================
   1) ULOŽENÍ FOTOGRAFIE DOKLADU
   ===================================================================== */

function uploadDocument_(b) {
  if (!validSid_(b.sid)) return { ok: false, error: 'Neplatná relace.' };
  if (!b.data || !FILE_TYPES.test(b.type || '')) return { ok: false, error: 'Nepodporovaný soubor.' };
  if (b.data.length * 0.75 > MAX_UPLOAD_BYTES) return { ok: false, error: 'Soubor je příliš velký.' };
  if (!rateLimitOk_('upload', Number(prop_('UPLOAD_LIMIT_HOUR') || 300))) return { ok: false, error: 'Příliš mnoho požadavků, zkuste to později.' };

  var folder = sessionFolder_(b.sid, true);
  // opakované nahrání téže fotky (odpověď se cestou ztratila) → nevytvářet druhou kopii
  var mark = /^[a-z0-9]{1,12}$/.test(b.entry || '') ? '#' + b.entry + '#' : '';
  if (mark) {
    var have = folder.getFiles();
    while (have.hasNext()) {
      var h = have.next();
      if (String(h.getDescription() || '').indexOf(mark) >= 0) return { ok: true, fileId: h.getId() };
    }
  }
  var base = SLOT_FILE[b.slot] || 'Doklad';
  var ext = (String(b.name || '').match(/\.[A-Za-z0-9]{2,5}$/) || [b.type === 'application/pdf' ? '.pdf' : '.jpg'])[0];
  var name = base + ' ' + Utilities.formatDate(new Date(), 'Europe/Prague', 'HHmmss') + ext;
  var file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(b.data), b.type, name));
  file.setDescription('Nahráno ' + stamp_() + ' – ' + (SLOT_NAMES[b.slot] || b.slot) + ' – původní název: ' + String(b.name || '').slice(0, 100).replace(/#/g, '') + (mark ? ' ' + mark : ''));
  if (b.replaces) trashInFolder_(b.replaces, folder);
  return { ok: true, fileId: file.getId() };
}

// Nečitelnou fotografii nahrazenou novou odstraní – jen pokud leží ve složce téže relace.
function trashInFolder_(fileId, folder) {
  try {
    var f = DriveApp.getFileById(String(fileId));
    if (isInFolder_(f, folder)) f.setTrashed(true);
  } catch (e) { /* neexistuje */ }
}

/* =====================================================================
   2) KONTROLA ČITELNOSTI A ČTENÍ ÚDAJŮ (Claude API – vision + strukturovaný výstup)
   ===================================================================== */

var EXTRACT_FIELDS = {
  firstName: 'Jméno (latinkou přesně dle dokladu / MRZ, první písmeno velké)',
  surname: 'Příjmení (latinkou, první písmeno velké)',
  maidenName: 'Rodné příjmení, pouze je-li na dokladu uvedeno',
  titleBefore: 'Akademický titul před jménem',
  titleAfter: 'Akademický titul za jménem',
  sex: 'Pohlaví: man / woman',
  dateOfBirth: 'Datum narození YYYY-MM-DD',
  placeOfBirth: 'Místo narození – obec (latinkou, bez státu)',
  countryOfBirth: 'Stát narození ISO 3166-1 alpha-2',
  citizenship: 'Státní občanství ISO 3166-1 alpha-2',
  maritalStatus: 'Rodinný stav, je-li na dokladu: single / married / divorced / widowed / registeredPartner',
  birthNumber: 'České rodné číslo (jen číslice, s lomítkem RRMMDD/XXXX), je-li uvedeno',
  idCardNumber: 'Číslo českého občanského průkazu (jen u občanů ČR)',
  docType: 'Typ dokladu totožnosti cizince: P = cestovní pas, I = průkaz totožnosti, O = jiný',
  passportNumber: 'Číslo dokladu totožnosti cizince (pas / ID karta)',
  passportExpiry: 'Platnost dokladu totožnosti do YYYY-MM-DD',
  passportCountry: 'Stát, který vydal doklad totožnosti, ISO alpha-2',
  docIssuer: 'Orgán, který doklad totožnosti vydal (latinkou, jak je uvedeno; např. kód 8031)',
  workAuth: 'Oprávnění k práci z dokladu o pobytu: do_ua (dočasná ochrana), zdp_ua (zvláštní dlouhodobý pobyt UA), tp (trvalý pobyt), zk (zaměstnanecká karta), mk (modrá karta), vpz (karta vnitropodnikově převedeného), pz (vízum/pobyt za účelem zaměstnání s povolením ÚP), azyl, eu_family (pobytová karta rodinného příslušníka EU), rodina (dlouhodobý pobyt – rodina), student (studium), jinak prázdné',
  residenceNumber: 'Číslo českého dokladu o pobytu / víza / štítku dočasné ochrany',
  stayFrom: 'Platnost pobytu v ČR od YYYY-MM-DD',
  stayTo: 'Platnost pobytu v ČR do YYYY-MM-DD',
  permitNumber: 'Číslo zaměstnanecké / modré karty nebo povolení k zaměstnání (u karty obvykle shodné s číslem průkazu o pobytu)',
  permitFrom: 'Platnost pracovního oprávnění od YYYY-MM-DD',
  permitTo: 'Platnost pracovního oprávnění do YYYY-MM-DD',
  permCountry: 'Stát trvalého bydliště ISO alpha-2',
  permStreet: 'Trvalé bydliště – ulice (bez čísla), latinkou',
  permHouseNumber: 'Trvalé bydliště – číslo popisné (u ČR číslo před lomítkem)',
  permOrientNumber: 'Trvalé bydliště – číslo orientační (u ČR číslo za lomítkem)',
  permCity: 'Trvalé bydliště – obec (u ČR bez části obce a okresu), latinkou',
  permZip: 'Trvalé bydliště – PSČ',
  permRegion: 'Trvalé bydliště – oblast/region (jen zahraniční adresa)',
  czStreet: 'Adresa pobytu v ČR (z dokladu o pobytu cizince) – ulice',
  czHouseNumber: 'Adresa pobytu v ČR – číslo popisné',
  czOrientNumber: 'Adresa pobytu v ČR – číslo orientační',
  czCity: 'Adresa pobytu v ČR – obec',
  czZip: 'Adresa pobytu v ČR – PSČ (5 číslic)',
  healthInsurance: 'Kód české zdravotní pojišťovny z kartičky nebo potvrzení o pojištění: 111, 201, 205, 207, 209, 211, 213',
  insuranceNumber: 'Číslo pojištěnce z kartičky nebo potvrzení pojišťovny (jen číslice)'
};

var ENUMS = {
  sex: ['', 'man', 'woman'],
  maritalStatus: ['', 'single', 'married', 'divorced', 'widowed', 'registeredPartner'],
  docType: ['', 'P', 'I', 'O'],
  workAuth: ['', 'do_ua', 'zdp_ua', 'tp', 'zk', 'mk', 'vpz', 'pz', 'azyl', 'eu_family', 'rodina', 'student'],
  healthInsurance: ['', '111', '201', '205', '207', '209', '211', '213']
};

function extractSchema_() {
  var props = {};
  Object.keys(EXTRACT_FIELDS).forEach(function (k) {
    props[k] = ENUMS[k] ? { type: 'string', enum: ENUMS[k], description: EXTRACT_FIELDS[k] }
                        : { type: 'string', description: EXTRACT_FIELDS[k] };
  });
  props.children = {
    type: 'array',
    description: 'Děti uvedené v dokladech (rodné listy apod.)',
    items: {
      type: 'object',
      properties: {
        firstName: { type: 'string' }, surname: { type: 'string' },
        birthNumber: { type: 'string' }, dateOfBirth: { type: 'string' }
      },
      required: ['firstName', 'surname', 'birthNumber', 'dateOfBirth'],
      additionalProperties: false
    }
  };
  props.documents = {
    type: 'array',
    description: 'Posouzení každého souboru (Soubor 1 … N), jeden záznam na soubor',
    items: {
      type: 'object',
      properties: {
        index: { type: 'integer', description: 'Pořadové číslo souboru' },
        readable: { type: 'boolean', description: 'true, pokud jsou všechny údaje dokladu spolehlivě čitelné a jde o požadovaný doklad' },
        problem: { type: 'string', description: 'Je-li readable false: krátká výzva pro zaměstnance v jeho jazyce, co udělat jinak; jinak prázdné' },
        problemCs: { type: 'string', description: 'Je-li readable false: co je na dokladu špatně – česky, pro mzdovou účetní; jinak prázdné' }
      },
      required: ['index', 'readable', 'problem', 'problemCs'],
      additionalProperties: false
    }
  };
  props.warnings = { type: 'string', description: 'Krátké upozornění pro zaměstnance (prošlá platnost, nesoulad údajů mezi doklady), jinak prázdné' };
  props.warningsCs = { type: 'string', description: 'Totéž upozornění česky pro mzdovou účetní, jinak prázdné' };
  return { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false };
}

var SYSTEM_PROMPT = [
  'Kontroluješ a čteš fotografie dokladů nového zaměstnance pro předvyplnění personálního dotazníku',
  'českého zaměstnavatele (registrace zaměstnance do JMHZ u ČSSZ a import do mzdového programu PAMICA).',
  'Fotografie se zároveň archivují jako kopie dokladů pro případné kontroly úřadů, proto musí být čitelné.',
  '',
  'Kontrola čitelnosti – do documents uveď pro každý soubor jeden záznam:',
  '- readable = false, když je doklad rozmazaný, neostrý, příliš tmavý, s odleskem přes údaje, oříznutý (chybí část dokladu),',
  '  příliš malý, nebo nejde o doklad odpovídající popisu souboru (např. místo zadní strany je znovu přední).',
  '- problem = jedna krátká věta v jazyce zaměstnance, co je špatně a jak to vyfotit lépe',
  '  (např. „Fotka je rozmazaná – položte doklad na rovnou podložku a vyfoťte ho znovu při dobrém světle.“).',
  '- problemCs = totéž stručně česky pro mzdovou účetní.',
  '- Drobné vady, které nebrání spolehlivému přečtení všech údajů, nevadí (readable = true, problem prázdné).',
  '',
  'Čtení údajů:',
  '- Vyplň jen údaje, které na dokladech skutečně vidíš. Co není čitelné nebo uvedené, nech jako prázdný řetězec. Nic nedomýšlej.',
  '- Všechna pole kromě children se týkají jen zaměstnance (držitele dokladu totožnosti). Údaje jiných osob – dětí, rodičů, manžela – do nich nikdy nepiš.',
  '- Rodné příjmení (maidenName) vyplň, jen je-li na dokladu výslovně uvedeno; nikdy ho neodvozuj ze současného příjmení.',
  '- Jména, obce a ulice piš latinkou přesně tak, jak jsou uvedena latinkou na dokladu (u cizinců podle MRZ nebo latinského přepisu na dokladu), s velkým počátečním písmenem.',
  '- Pokud je k dispozici strojově čitelná zóna (MRZ), ověř podle ní číslo dokladu, datum narození, pohlaví, občanství a platnost.',
  '- Data vždy ve formátu YYYY-MM-DD, státy jako ISO 3166-1 alpha-2 (Ukrajina = UA, Česko = CZ).',
  '- U české adresy rozděl číslo „1234/5“ na číslo popisné 1234 a orientační 5; PSČ jen 5 číslic.',
  '- Údaje z českého průkazu o pobytu cizince (adresa pobytu, platnost) patří do polí cz* / stay*, adresa v domovském státě do perm*.',
  '- Štítek / doklad dočasné ochrany Ukrajiny → workAuth "do_ua"; zvláštní dlouhodobý pobyt → "zdp_ua"; zaměstnanecká karta → "zk" (permitNumber = číslo karty, permitFrom/permitTo = platnost karty).',
  '- Vízum / vízový štítek v pasu: číslo štítku → residenceNumber (ne passportNumber), platnost od–do → stayFrom/stayTo. Typ, účel a poznámky na štítku použij pro workAuth jen tehdy, když z nich oprávnění jednoznačně plyne; neznámý kód nehádej a workAuth nech prázdné.',
  '- Na jedné fotce bývá víc štítků (starý a nový): čti jen ten s nejpozdějším koncem platnosti; prošlý starší štítek vedle platného nehlas.',
  '- Kód začínající „D/DO/“ v poznámkách českého víza znamená dočasnou ochranu → workAuth "do_ua".',
  '- Číslo ukrajinského pasu má 2 písmena a 6 číslic; „Record No.“ (13 číslic, RRRRMMDD-NNNNN) ani číslo z osobního řádku MRZ není číslo pasu.',
  '- Do titleBefore a titleAfter patří jen akademický titul, nikdy povolání.',
  '- Cizinci (zejména z Ukrajiny) mívají místo kartičky pojišťovny potvrzení na papíru A4 – je to platný doklad o pojištění; pojišťovnu urči podle kódu nebo názvu. Číslo pojištěnce z něj patří do insuranceNumber, ne do birthNumber. Má vlastní dobu platnosti; skončila-li před dneškem, uveď to do warnings i warningsCs.',
  '- Je-li předloženo vízum i průkaz o pobytu, vezmi residenceNumber, stayFrom a stayTo společně z jednoho dokladu – z toho, který platí déle.',
  '- Vízum, které nevydala Česká republika, nebo krátkodobé vízum (typ C) uveď do warnings i warningsCs – samo neprokazuje oprávnění k práci v ČR; z cizího víza residenceNumber ani stay* nevyplňuj.',
  '- Do warnings stručně (jedna věta, v jazyce zaměstnance) uveď prošlou platnost dokladu nebo nesoulad mezi doklady; do warningsCs totéž česky.'
].join('\n');

function extractDocuments_(body) {
  if (!validSid_(body.sid)) return { ok: false, error: 'Neplatná relace.' };
  var key = prop_('ANTHROPIC_API_KEY');
  if (!key) return { ok: false, error: 'Čtení dokladů není nastaveno (chybí ANTHROPIC_API_KEY).' };
  var files = (body.files || []).filter(function (f) {
    return f && f.data && /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/.test(f.type);
  });
  if (!files.length) return { ok: false, error: 'Žádný podporovaný soubor.' };
  // více dokladů posílá dotazník po částech – nic se nesmí tiše přeskočit
  if (files.length > MAX_EXTRACT_FILES) return { ok: false, error: 'Najednou lze číst nejvýše ' + MAX_EXTRACT_FILES + ' dokladů.' };
  var total = files.reduce(function (s, f) { return s + f.data.length * 0.75; }, 0);
  if (total > MAX_EXTRACT_BYTES) return { ok: false, error: 'Soubory jsou příliš velké.' };
  if (!rateLimitOk_('extract', Number(prop_('EXTRACT_LIMIT_HOUR') || 40)) ||
      !rateLimitOk_('extract_' + body.sid, MAX_READS_PER_FORM) ||
      !dayLimitOk_('extract', Number(prop_('EXTRACT_LIMIT_DAY') || 100))) return { ok: false, error: 'Příliš mnoho požadavků, zkuste to později.' };

  var content = [];
  files.forEach(function (f, i) {
    content.push({ type: 'text', text: 'Soubor ' + (i + 1) + ': ' + (SLOT_NAMES[f.slot] || 'doklad') });
    if (f.type === 'application/pdf') {
      content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.data } });
    } else {
      content.push({ type: 'image', source: { type: 'base64', media_type: f.type, data: f.data } });
    }
  });
  var langName = { cs: 'čeština', uk: 'ukrajinština', en: 'angličtina' }[body.lang] || 'čeština';
  content.push({ type: 'text', text: 'Dnešní datum: ' + Utilities.formatDate(new Date(), 'Europe/Prague', 'yyyy-MM-dd') + '. Zkontroluj čitelnost a přečti údaje z výše uvedených ' + files.length + ' souborů. Jazyk zaměstnance (pro problem a warnings): ' + langName + '.' });

  var payload = {
    model: prop_('CLAUDE_MODEL') || DEFAULT_MODEL,
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: content }],
    output_config: { format: { type: 'json_schema', schema: extractSchema_() }, effort: 'low' },
    fallbacks: 'default'
  };
  var res = callClaude_(key, payload);
  // odpověď neodpovídá schématu → jednou zopakovat
  if (res.stop_reason === 'schema_enforcement_failed') res = callClaude_(key, payload);
  // odmítnutí, useknutá odpověď (max_tokens) apod. – neúplná data nepoužívat
  if (res.stop_reason !== 'end_turn') {
    console.error('Čtení dokladů skončilo: ' + res.stop_reason);
    return { ok: false, error: 'Doklady se nepodařilo zpracovat.' };
  }
  var text = (res.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
  var out = JSON.parse(text);
  var documents = out.documents || [];
  var warnings = out.warnings || '';
  var warningsCs = out.warningsCs || '';
  delete out.documents;
  delete out.warnings;
  delete out.warningsCs;
  Object.keys(out).forEach(function (k) { if (out[k] === '' || (Array.isArray(out[k]) && !out[k].length)) delete out[k]; });

  // výsledek čtení do složky zaměstnance (pro dohledání, co bylo přečteno automaticky)
  var folder = sessionFolder_(body.sid, false);
  if (folder) {
    // doklady nad 8 kusů se čtou po částech – každá část má svůj soubor
    var part = Number(body.part) > 1 ? ' ' + Math.floor(Number(body.part)) : '';
    replaceFile_(folder, JSON.stringify({ at: stamp_(), model: res.model, usage: res.usage, fields: out, documents: documents, warnings: warningsCs || warnings }, null, 2),
      'application/json', 'vytezeni' + part + '.json');
  }
  return { ok: true, fields: out, documents: documents, warnings: warnings, warningsCs: warningsCs };
}

function callClaude_(key, payload) {
  var resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-api-key': key,
      'anthropic-version': '2026-10-21',
      // server-side fallback: odmítnutý požadavek se automaticky zopakuje na doporučeném záložním modelu
      'anthropic-beta': 'server-side-fallback-2026-07-01'
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = resp.getResponseCode();
  var j = JSON.parse(resp.getContentText());
  if (code !== 200) throw new Error('Claude API ' + code + ': ' + (j.error && j.error.message || ''));
  return j;
}

function rateLimitOk_(kind, limit) {
  var cache = CacheService.getScriptCache();
  var k = kind + '_' + Utilities.formatDate(new Date(), 'UTC', 'yyyyMMddHH');
  var lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    var n = Number(cache.get(k) || 0);
    if (n >= limit) return false;
    cache.put(k, String(n + 1), 3600);
    return true;
  } finally {
    lock.releaseLock();
  }
}

// Denní strop – počítadlo je ve vlastnostech skriptu (mezipaměť vydrží nejvýše 6 hodin).
function dayLimitOk_(kind, limit) {
  var props = PropertiesService.getScriptProperties();
  var k = 'POCET_DNES_' + kind;
  var day = Utilities.formatDate(new Date(), 'Europe/Prague', 'yyyy-MM-dd');
  var lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    var v = String(props.getProperty(k) || '').split('|');
    var n = v[0] === day ? Number(v[1]) || 0 : 0;
    if (n >= limit) return false;
    props.setProperty(k, day + '|' + (n + 1));
    return true;
  } finally {
    lock.releaseLock();
  }
}

// Uloží soubor; dřívější soubor stejného jména dá do koše.
function replaceFile_(folder, content, type, name) {
  var old = folder.getFilesByName(name);
  while (old.hasNext()) old.next().setTrashed(true);
  return folder.createFile(Utilities.newBlob(content, type, name));
}

/* =====================================================================
   3) ODESLÁNÍ DOTAZNÍKU
   ===================================================================== */

var SHEET_HEAD = ['Odesláno', 'Klient', 'Příjmení', 'Jméno', 'Nástup', 'Typ', 'Pozice', 'Občanství', 'E-mail', 'Telefon', 'Doplnit (zaměstnavatel)', 'Složka', 'Upozornění'];

function saveSubmission_(d) {
  if (!String(d.surname || '').trim() || !String(d.firstName || '').trim()) return { ok: false, error: 'Chybí jméno a příjmení.' };
  if (!rateLimitOk_('submit', Number(prop_('SUBMIT_LIMIT_HOUR') || 60))) return { ok: false, error: 'Příliš mnoho požadavků, zkuste to později.' };

  var files = Array.isArray(d.files) ? d.files : [];
  delete d.files;
  delete d.code;
  if (files.length > MAX_SUBMIT_FILES) return { ok: false, error: 'Příliš mnoho souborů.' };

  // otisk dat bez času odeslání – pozná opakované odeslání téhož dotazníku
  var meta = d._meta || {};
  var print = digest_(JSON.stringify([d, files.map(function (f) { return [f.field, f.name, String(f.data || '').length]; })],
    function (k, v) { return k === 'submitted' || k === 'ua' ? undefined : v; }));

  var folder = sessionFolder_(d.sid, true); // sama si bere i uvolňuje zámek, proto až před ním
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var state = String(folder.getDescription() || '');
    if (state.indexOf('otisk:' + print) >= 0) return { ok: true, repeated: true };
    var again = state.indexOf('otisk:') >= 0;

    folder.setName([stamp_(), [d.surname, d.firstName].join(' ').slice(0, 100), String(meta.klient || '').slice(0, 100)].filter(String).join(' – ') +
      (validSid_(d.sid) ? ' [' + d.sid + ']' : ''));

    (d.removedFiles || []).forEach(function (id) { trashInFolder_(id, folder); });
    var notices = noticesFor_(d);
    files.forEach(function (f, i) {
      var label = (SLOT_FILE[f.field] || 'Doklad') + ' ' + (i + 1) + ' - ' + String(f.name || '').slice(0, 100);
      if (!FILE_TYPES.test(f.type || '') || String(f.data || '').length * 0.75 > MAX_UPLOAD_BYTES) {
        notices.push('Soubor se neuložil (nepodporovaný typ nebo příliš velký): ' + label);
        return;
      }
      replaceFile_(folder, Utilities.base64Decode(f.data), f.type, label);
    });
    if (d.pamica && d.pamica.xml) replaceFile_(folder, String(d.pamica.xml), 'application/xml', 'PAMICA_' + pamicaName_(folder, d) + '.xml');
    replaceFile_(folder, JSON.stringify(d, null, 2), 'application/json', 'dotaznik.json');

    var missing = (d.jmhz && d.jmhz.missingForEmployer || []).map(function (m) { return m.label; });

    if (prop_('SHEET_ID')) {
      writeRow_([new Date(), meta.klient, d.surname, d.firstName, d.startDate, d.employmentKind, d.position,
        d.citizenship, d.email, d.phone, missing.join(', '), folder.getUrl(), notices.join('\n')]);
    }
    if (prop_('NOTIFY_EMAIL')) {
      MailApp.sendEmail({
        to: prop_('NOTIFY_EMAIL'),
        subject: (again ? 'Opravený dotazník: ' : 'Nový dotazník: ') + d.surname + ' ' + d.firstName + ' (nástup ' + d.startDate + ')',
        body: 'Klient: ' + (meta.klient || '') + '\n' +
              'Složka: ' + folder.getUrl() + '\n\n' +
              (again ? 'Zaměstnanec odeslal dotazník znovu se změněnými údaji – soubory i řádek v tabulce jsou aktualizované.\n\n' : '') +
              (notices.length ? 'UPOZORNĚNÍ:\n- ' + notices.join('\n- ') + '\n\n' : '') +
              (missing.length ? 'Před odesláním registrace do JMHZ doplňte: ' + missing.join(', ') + '\n\n' : '') +
              'PAMICA: soubor PAMICA_*.xml lze načíst jen ve variantě SQL (Soubor → Datová komunikace → XML import/export…). ' +
              'Ve variantě MDB zadejte údaje ručně.'
      });
    }
    folder.setDescription('Odesláno ' + stamp_() + ' – otisk:' + print);
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

// Upozornění pro mzdovou účetní: nečitelné, neověřené a neuložené doklady, nesoulady, pravidla JMHZ
function noticesFor_(d) {
  var out = [];
  (d.documentCheck || []).forEach(function (c) {
    if (c && c.state !== 'ok') out.push('Doklad „' + (SLOT_FILE[c.slot] || 'Doklad') + '“ (' + c.name + '): ' + c.note);
  });
  if (d.documentWarnings) out.push('Z kontroly dokladů: ' + d.documentWarnings);
  return out.concat(d.jmhz && d.jmhz.notices || []).map(function (x) { return String(x).slice(0, 500); });
}

// Při opravě příjmení nesmí ve složce zůstat i staré XML – jinak by šel zaměstnanec importovat dvakrát.
function pamicaName_(folder, d) {
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    if (/^PAMICA_.*\.xml$/.test(f.getName())) f.setTrashed(true);
  }
  return String(d.surname).slice(0, 60);
}

// Zapíše řádek do tabulky; pro tutéž složku přepíše existující řádek.
function writeRow_(row) {
  var sh = SpreadsheetApp.openById(prop_('SHEET_ID')).getSheets()[0];
  var last = sh.getLastRow();
  if (last === 0) { sh.appendRow(SHEET_HEAD); last = 1; }
  else if (!sh.getRange(1, SHEET_HEAD.length).getValue()) sh.getRange(1, SHEET_HEAD.length).setValue(SHEET_HEAD[SHEET_HEAD.length - 1]);
  row = row.map(cell_);
  var urls = last > 1 ? sh.getRange(2, 12, last - 1, 1).getValues() : [];
  for (var i = 0; i < urls.length; i++) {
    if (urls[i][0] === row[11]) { sh.getRange(i + 2, 1, 1, row.length).setValues([row]); return; }
  }
  sh.appendRow(row);
}

// Text začínající = + - @ by tabulka vyhodnotila jako vzorec (i telefon +420…) → vložit jako text.
function cell_(v) {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
}

function digest_(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}

/* =====================================================================
   ÚKLID – neodeslané dotazníky (složky „_ROZPRACOVÁNO …“) starší než DRAFT_DAYS přesune do koše.
   Spouštějte časovým spouštěčem 1× denně.
   ===================================================================== */

function cleanupDrafts() {
  var days = Number(prop_('DRAFT_DAYS') || 30);
  var limit = Date.now() - days * 86400000;
  var it = rootFolder_().getFolders();
  var n = 0;
  while (it.hasNext()) {
    var f = it.next();
    if (f.getName().indexOf(DRAFT_PREFIX) === 0 && f.getLastUpdated().getTime() < limit) {
      f.setTrashed(true);
      n++;
    }
  }
  console.log('Smazáno rozpracovaných složek: ' + n);
}

/* =====================================================================
   KONTROLA NASTAVENÍ – spouští se ručně v editoru (vybrat funkci → Spustit)
   ===================================================================== */

function zkontrolovatNastaveni() {
  // chybí-li některé oprávnění Googlu, zobrazí se výzva k povolení
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);
  var chyby = 0;
  function krok(nazev, fn) {
    try { console.log('✓ ' + nazev + ': ' + fn()); }
    catch (e) { chyby++; console.log('✗ ' + nazev + ': ' + (e && e.message || e)); }
  }
  // místo ID bývá omylem vložená celá adresa
  function id(k) {
    var v = String(prop_(k) || '').trim();
    if (!v) throw new Error('chybí vlastnost skriptu ' + k);
    if (/[\/?#\s]/.test(v)) throw new Error('ve vlastnosti ' + k + ' má být jen ID, ne celá adresa');
    return v;
  }

  krok('Složka na Disku', function () {
    var f = DriveApp.getFolderById(id('DRIVE_FOLDER_ID'));
    f.createFile('zkouska.txt', 'Zkušební soubor – lze smazat').setTrashed(true);
    var a = null;
    try { a = f.getSharingAccess(); } catch (e) { /* sdílený disk – sdílení řídí jeho správce */ }
    if (a === DriveApp.Access.ANYONE || a === DriveApp.Access.ANYONE_WITH_LINK) throw new Error('„' + f.getName() + '“ je přístupná každému s odkazem – omezte sdílení na konkrétní lidi');
    return '„' + f.getName() + '“, zápis funguje';
  });
  krok('Čtení dokladů (klíč API)', function () {
    var key = String(prop_('ANTHROPIC_API_KEY') || '');
    if (!key) throw new Error('chybí vlastnost skriptu ANTHROPIC_API_KEY');
    // jen dotaz na model – nic nestojí
    var resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/models/' + encodeURIComponent(prop_('CLAUDE_MODEL') || DEFAULT_MODEL), {
      headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21' }, muteHttpExceptions: true
    });
    var c = resp.getResponseCode();
    if (c === 401) throw new Error('klíč není platný – zkopírujte ho znovu celý, bez mezer');
    if (c !== 200) throw new Error('odpověď ' + c + ': ' + resp.getContentText().slice(0, 200));
    return 'klíč platí (kredit se tímto neověřuje)';
  });
  krok('Tabulka', function () {
    if (!prop_('SHEET_ID')) return 'nenastavena, přehled se nevede (SHEET_ID)';
    return '„' + SpreadsheetApp.openById(id('SHEET_ID')).getName() + '“';
  });
  krok('E-mail pro účetní', function () {
    if (!prop_('NOTIFY_EMAIL')) return 'nenastaven, upozornění se neposílají (NOTIFY_EMAIL)';
    if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+([,;]\s*[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+)*$/.test(prop_('NOTIFY_EMAIL').trim())) throw new Error('adresa v NOTIFY_EMAIL nevypadá správně');
    return 'nastaven, dnes lze odeslat ještě ' + MailApp.getRemainingDailyQuota() + ' e-mailů';
  });
  krok('Denní úklid neodeslaných složek', function () {
    var je = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'cleanupDrafts'; });
    if (!je) ScriptApp.newTrigger('cleanupDrafts').timeBased().everyDays(1).atHour(3).create();
    return je ? 'už běží' : 'založen';
  });
  krok('Kód odkazu', function () {
    return prop_('FORM_CODE') ? 'nastaven' : 'zatím nenastaven – nastavte až po sloučení PR; můžete použít třeba ' + Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  });
  console.log(chyby ? 'Zbývá opravit (řádky s ✗): ' + chyby + '. Potom spusťte kontrolu znovu.' : 'HOTOVO – vše je nastavené, můžete nasadit novou verzi.');
}
