/**
 * Dotazník nového zaměstnance – backend (Google Apps Script, webová aplikace)
 *
 * Akce:
 *   POST {action:"extract", files:[{slot,type,data(base64)}], lang}
 *        → přečte údaje z fotografií dokladů (Claude API, vision) a vrátí {ok, fields, warnings}
 *   POST {…data dotazníku…}
 *        → uloží dotazník: složka na Disku (JSON, PAMICA XML, přílohy), řádek do tabulky, e-mail
 *
 * Nastavení (Projekt → Nastavení projektu → Vlastnosti skriptu):
 *   ANTHROPIC_API_KEY  – API klíč Claude (console.anthropic.com) – nutný pro čtení dokladů
 *   DRIVE_FOLDER_ID    – ID složky na Google Disku, kam se ukládají dotazníky
 *   SHEET_ID           – (volitelné) ID tabulky Google Sheets pro přehled
 *   NOTIFY_EMAIL       – (volitelné) e-mail mzdové účetní pro upozornění
 *   EXTRACT_LIMIT_HOUR – (volitelné) max. počet čtení dokladů za hodinu, výchozí 40
 *
 * Nasazení: Nasadit → Nové nasazení → Webová aplikace, spouštět jako „Já“,
 *           přístup „Kdokoli“. URL (…/exec) vložte do CONFIG.scriptUrl v index.html.
 *
 * Pokud již máte vlastní skript pro ukládání, stačí do něj převzít funkce
 * extractDocuments_() a callClaude_() a v doPost() přidat větev pro action === "extract".
 */

var CLAUDE_MODEL = 'claude-opus-5-5';
var MAX_EXTRACT_FILES = 8;
var MAX_EXTRACT_BYTES = 20 * 1024 * 1024;

function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'Neplatná data' });
  }
  try {
    if (body.action === 'extract') return json_(extractDocuments_(body));
    return json_(saveSubmission_(body));
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function doGet() {
  return json_({ ok: true, service: 'dotaznik-zamestnance' });
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function prop_(k) {
  return PropertiesService.getScriptProperties().getProperty(k);
}

/* =====================================================================
   ČTENÍ DOKLADŮ (Claude API – vision + strukturovaný výstup)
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
  healthInsurance: 'Kód české zdravotní pojišťovny z kartičky: 111, 201, 205, 207, 209, 211, 213',
  insuranceNumber: 'Číslo pojištěnce z kartičky pojišťovny (jen číslice)'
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
  props.warnings = { type: 'string', description: 'Krátké upozornění pro zaměstnance (nečitelný doklad, prošlá platnost, nesoulad údajů), jinak prázdné' };
  return { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false };
}

var SLOT_NAMES = {
  id_front: 'doklad totožnosti – přední strana / strana s fotografií',
  id_back: 'doklad totožnosti – zadní strana',
  residence: 'doklad o pobytu / vízum / štítek / zaměstnanecká karta',
  insurance: 'kartička zdravotní pojišťovny',
  other: 'jiný doklad'
};

var SYSTEM_PROMPT = [
  'Čteš údaje z fotografií dokladů nového zaměstnance pro předvyplnění personálního dotazníku',
  'českého zaměstnavatele (registrace zaměstnance do JMHZ u ČSSZ a import do mzdového programu PAMICA).',
  '',
  'Pravidla:',
  '- Vyplň jen údaje, které na dokladech skutečně vidíš. Co není čitelné nebo uvedené, nech jako prázdný řetězec. Nic nedomýšlej.',
  '- Jména, obce a ulice piš latinkou přesně tak, jak jsou uvedena latinkou na dokladu (u cizinců podle MRZ nebo latinského přepisu na dokladu), s velkým počátečním písmenem.',
  '- Pokud je k dispozici strojově čitelná zóna (MRZ), ověř podle ní číslo dokladu, datum narození, pohlaví, občanství a platnost.',
  '- Data vždy ve formátu YYYY-MM-DD, státy jako ISO 3166-1 alpha-2 (Ukrajina = UA, Česko = CZ).',
  '- U české adresy rozděl číslo „1234/5“ na číslo popisné 1234 a orientační 5; PSČ jen 5 číslic.',
  '- Údaje z českého průkazu o pobytu cizince (adresa pobytu, platnost) patří do polí cz* / stay*, adresa v domovském státě do perm*.',
  '- Štítek / doklad dočasné ochrany Ukrajiny → workAuth "do_ua"; zvláštní dlouhodobý pobyt → "zdp_ua"; zaměstnanecká karta → "zk" (permitNumber = číslo karty, permitFrom/permitTo = platnost karty).',
  '- Do warnings stručně (jedna věta, v jazyce uživatele) uveď prošlou platnost dokladu, nečitelnost nebo nesoulad mezi doklady.'
].join('\n');

function extractDocuments_(body) {
  var key = prop_('ANTHROPIC_API_KEY');
  if (!key) return { ok: false, error: 'Čtení dokladů není nastaveno (chybí ANTHROPIC_API_KEY).' };
  var files = (body.files || []).filter(function (f) {
    return f && f.data && /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/.test(f.type);
  });
  if (!files.length) return { ok: false, error: 'Žádný podporovaný soubor.' };
  if (files.length > MAX_EXTRACT_FILES) files = files.slice(0, MAX_EXTRACT_FILES);
  var total = files.reduce(function (s, f) { return s + f.data.length * 0.75; }, 0);
  if (total > MAX_EXTRACT_BYTES) return { ok: false, error: 'Soubory jsou příliš velké.' };
  if (!rateLimitOk_()) return { ok: false, error: 'Příliš mnoho požadavků, zkuste to později.' };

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
  content.push({ type: 'text', text: 'Přečti údaje z výše uvedených dokladů. Jazyk uživatele pro warnings: ' + langName + '.' });

  var res = callClaude_(key, {
    model: CLAUDE_MODEL,
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: content }],
    output_config: { format: { type: 'json_schema', schema: extractSchema_() }, effort: 'low' },
    fallbacks: 'default'
  });
  if (res.stop_reason === 'refusal') return { ok: false, error: 'Doklady se nepodařilo zpracovat.' };
  var text = (res.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
  var out = JSON.parse(text);
  var warnings = out.warnings || '';
  delete out.warnings;
  Object.keys(out).forEach(function (k) { if (out[k] === '' || (Array.isArray(out[k]) && !out[k].length)) delete out[k]; });
  return { ok: true, fields: out, warnings: warnings };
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

function rateLimitOk_() {
  var limit = Number(prop_('EXTRACT_LIMIT_HOUR') || 40);
  var cache = CacheService.getScriptCache();
  var k = 'extract_' + Utilities.formatDate(new Date(), 'UTC', 'yyyyMMddHH');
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

/* =====================================================================
   ULOŽENÍ DOTAZNÍKU
   ===================================================================== */

function saveSubmission_(d) {
  var root = prop_('DRIVE_FOLDER_ID') ? DriveApp.getFolderById(prop_('DRIVE_FOLDER_ID')) : DriveApp.getRootFolder();
  var stamp = Utilities.formatDate(new Date(), 'Europe/Prague', 'yyyy-MM-dd HH-mm');
  var name = [stamp, d.surname, d.firstName, d._meta && d._meta.klient].filter(String).join(' – ');
  var folder = root.createFolder(name);

  var files = d.files || [];
  delete d.files;
  files.forEach(function (f, i) {
    var blob = Utilities.newBlob(Utilities.base64Decode(f.data), f.type || 'application/octet-stream', (i + 1) + '_' + f.field + '_' + f.name);
    folder.createFile(blob);
  });
  if (d.pamica && d.pamica.xml) {
    folder.createFile(Utilities.newBlob(d.pamica.xml, 'application/xml', 'PAMICA_' + (d.surname || 'zamestnanec') + '.xml'));
  }
  folder.createFile(Utilities.newBlob(JSON.stringify(d, null, 2), 'application/json', 'dotaznik.json'));

  var missing = (d.jmhz && d.jmhz.missingForEmployer || []).map(function (m) { return m.label; });

  if (prop_('SHEET_ID')) {
    var sh = SpreadsheetApp.openById(prop_('SHEET_ID')).getSheets()[0];
    if (sh.getLastRow() === 0) {
      sh.appendRow(['Odesláno', 'Klient', 'Příjmení', 'Jméno', 'Nástup', 'Typ', 'Pozice', 'Občanství', 'E-mail', 'Telefon', 'Doplnit (zaměstnavatel)', 'Složka']);
    }
    sh.appendRow([new Date(), d._meta && d._meta.klient, d.surname, d.firstName, d.startDate, d.employmentKind, d.position,
      d.citizenship, d.email, d.phone, missing.join(', '), folder.getUrl()]);
  }
  if (prop_('NOTIFY_EMAIL')) {
    MailApp.sendEmail({
      to: prop_('NOTIFY_EMAIL'),
      subject: 'Nový dotazník: ' + d.surname + ' ' + d.firstName + ' (nástup ' + d.startDate + ')',
      body: 'Klient: ' + (d._meta && d._meta.klient || '') + '\n' +
            'Složka: ' + folder.getUrl() + '\n\n' +
            (missing.length ? 'Před odesláním registrace do JMHZ doplňte: ' + missing.join(', ') + '\n\n' : '') +
            'PAMICA: Soubor → Datová komunikace → XML import → PAMICA_*.xml ze složky.'
    });
  }
  return { ok: true, folder: folder.getUrl() };
}
