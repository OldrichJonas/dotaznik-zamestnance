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
 *        → dokončí složku: přejmenuje ji, uloží JSON a PAMICA XML, zapíše řádek do tabulky, pošle e-mail
 *   GET → {ok, service, version}
 *
 * Nastavení (Nastavení projektu → Vlastnosti skriptu):
 *   ANTHROPIC_API_KEY  – API klíč Claude (console.anthropic.com) – nutný pro čtení dokladů
 *   DRIVE_FOLDER_ID    – ID složky na Google Disku, kam se ukládají dotazníky a doklady
 *   SHEET_ID           – (volitelné) ID tabulky Google Sheets pro přehled
 *   NOTIFY_EMAIL       – (volitelné) e-mail mzdové účetní pro upozornění
 *   CLAUDE_MODEL       – (volitelné) model pro čtení dokladů, výchozí claude-opus-5-5
 *   EXTRACT_LIMIT_HOUR – (volitelné) max. počet čtení dokladů za hodinu, výchozí 40
 *   UPLOAD_LIMIT_HOUR  – (volitelné) max. počet nahraných souborů za hodinu, výchozí 300
 *   DRAFT_DAYS         – (volitelné) po kolika dnech smazat neodeslané „_ROZPRACOVÁNO“ složky, výchozí 30
 *
 * Nasazení: Nasadit → Spravovat nasazení → Upravit → Nová verze (URL zůstane stejná),
 *           spouštět jako „Já“, přístup „Kdokoli“.
 * Úklid neodeslaných složek: Spouštěče → Přidat spouštěč → funkce cleanupDrafts, časový, 1× denně.
 */

var VERSION = 2;
var DEFAULT_MODEL = 'claude-opus-5-5';
var MAX_EXTRACT_FILES = 8;
var MAX_EXTRACT_BYTES = 20 * 1024 * 1024;
var MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
var DRAFT_PREFIX = '_ROZPRACOVÁNO';

var SLOT_NAMES = {
  id_front: 'doklad totožnosti – přední strana / strana s fotografií',
  id_back: 'doklad totožnosti – zadní strana',
  residence: 'doklad o pobytu v ČR – přední strana',
  residence_back: 'doklad o pobytu v ČR – zadní strana',
  permit: 'povolení k zaměstnání',
  insurance: 'kartička zdravotní pojišťovny / EHIC / A1',
  other: 'jiný doklad'
};
var SLOT_FILE = {
  id_front: 'Doklad totožnosti - predni', id_back: 'Doklad totožnosti - zadni',
  residence: 'Pobyt - predni', residence_back: 'Pobyt - zadni', permit: 'Povoleni k zamestnani',
  insurance: 'Zdravotni pojisteni', other: 'Dalsi doklad'
};

function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'Neplatná data' });
  }
  try {
    if (body.action === 'upload') return json_(uploadDocument_(body));
    if (body.action === 'extract') return json_(extractDocuments_(body));
    return json_(saveSubmission_(body));
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function doGet() {
  return json_({ ok: true, service: 'dotaznik-zamestnance', version: VERSION });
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
  if (!b.data || !/^(image\/[a-z0-9.+-]+|application\/pdf)$/i.test(b.type || '')) return { ok: false, error: 'Nepodporovaný soubor.' };
  if (b.data.length * 0.75 > MAX_UPLOAD_BYTES) return { ok: false, error: 'Soubor je příliš velký.' };
  if (!rateLimitOk_('upload', Number(prop_('UPLOAD_LIMIT_HOUR') || 300))) return { ok: false, error: 'Příliš mnoho požadavků, zkuste to později.' };

  var folder = sessionFolder_(b.sid, true);
  var base = SLOT_FILE[b.slot] || 'Doklad';
  var ext = (String(b.name || '').match(/\.[A-Za-z0-9]{2,5}$/) || [b.type === 'application/pdf' ? '.pdf' : '.jpg'])[0];
  var name = base + ' ' + Utilities.formatDate(new Date(), 'Europe/Prague', 'HHmmss') + ext;
  var file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(b.data), b.type, name));
  file.setDescription('Nahráno ' + stamp_() + ' – ' + (SLOT_NAMES[b.slot] || b.slot) + ' – původní název: ' + String(b.name || '').slice(0, 100));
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
  props.documents = {
    type: 'array',
    description: 'Posouzení každého souboru (Soubor 1 … N), jeden záznam na soubor',
    items: {
      type: 'object',
      properties: {
        index: { type: 'integer', description: 'Pořadové číslo souboru' },
        readable: { type: 'boolean', description: 'true, pokud jsou všechny údaje dokladu spolehlivě čitelné a jde o požadovaný doklad' },
        problem: { type: 'string', description: 'Je-li readable false: krátká výzva pro zaměstnance v jeho jazyce, co udělat jinak; jinak prázdné' }
      },
      required: ['index', 'readable', 'problem'],
      additionalProperties: false
    }
  };
  props.warnings = { type: 'string', description: 'Krátké upozornění pro zaměstnance (prošlá platnost, nesoulad údajů mezi doklady), jinak prázdné' };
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
  '- Drobné vady, které nebrání spolehlivému přečtení všech údajů, nevadí (readable = true, problem prázdné).',
  '',
  'Čtení údajů:',
  '- Vyplň jen údaje, které na dokladech skutečně vidíš. Co není čitelné nebo uvedené, nech jako prázdný řetězec. Nic nedomýšlej.',
  '- Jména, obce a ulice piš latinkou přesně tak, jak jsou uvedena latinkou na dokladu (u cizinců podle MRZ nebo latinského přepisu na dokladu), s velkým počátečním písmenem.',
  '- Pokud je k dispozici strojově čitelná zóna (MRZ), ověř podle ní číslo dokladu, datum narození, pohlaví, občanství a platnost.',
  '- Data vždy ve formátu YYYY-MM-DD, státy jako ISO 3166-1 alpha-2 (Ukrajina = UA, Česko = CZ).',
  '- U české adresy rozděl číslo „1234/5“ na číslo popisné 1234 a orientační 5; PSČ jen 5 číslic.',
  '- Údaje z českého průkazu o pobytu cizince (adresa pobytu, platnost) patří do polí cz* / stay*, adresa v domovském státě do perm*.',
  '- Štítek / doklad dočasné ochrany Ukrajiny → workAuth "do_ua"; zvláštní dlouhodobý pobyt → "zdp_ua"; zaměstnanecká karta → "zk" (permitNumber = číslo karty, permitFrom/permitTo = platnost karty).',
  '- Do warnings stručně (jedna věta, v jazyce zaměstnance) uveď prošlou platnost dokladu nebo nesoulad mezi doklady.'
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
  if (!rateLimitOk_('extract', Number(prop_('EXTRACT_LIMIT_HOUR') || 40))) return { ok: false, error: 'Příliš mnoho požadavků, zkuste to později.' };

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
  content.push({ type: 'text', text: 'Zkontroluj čitelnost a přečti údaje z výše uvedených ' + files.length + ' souborů. Jazyk zaměstnance (pro problem a warnings): ' + langName + '.' });

  var res = callClaude_(key, {
    model: prop_('CLAUDE_MODEL') || DEFAULT_MODEL,
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: content }],
    output_config: { format: { type: 'json_schema', schema: extractSchema_() }, effort: 'low' },
    fallbacks: 'default'
  });
  if (res.stop_reason === 'refusal') return { ok: false, error: 'Doklady se nepodařilo zpracovat.' };
  var text = (res.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
  var out = JSON.parse(text);
  var documents = out.documents || [];
  var warnings = out.warnings || '';
  delete out.documents;
  delete out.warnings;
  Object.keys(out).forEach(function (k) { if (out[k] === '' || (Array.isArray(out[k]) && !out[k].length)) delete out[k]; });

  // výsledek čtení do složky zaměstnance (pro dohledání, co bylo přečteno automaticky)
  var folder = sessionFolder_(body.sid, false);
  if (folder) {
    var old = folder.getFilesByName('vytezeni.json');
    while (old.hasNext()) old.next().setTrashed(true);
    folder.createFile(Utilities.newBlob(JSON.stringify({ at: stamp_(), model: res.model, usage: res.usage, fields: out, documents: documents, warnings: warnings }, null, 2),
      'application/json', 'vytezeni.json'));
  }
  return { ok: true, fields: out, documents: documents, warnings: warnings };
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

/* =====================================================================
   3) ODESLÁNÍ DOTAZNÍKU
   ===================================================================== */

function saveSubmission_(d) {
  var folder = sessionFolder_(d.sid, true);
  var name = [stamp_(), [d.surname, d.firstName].filter(String).join(' '), d._meta && d._meta.klient].filter(String).join(' – ');
  folder.setName(name + (validSid_(d.sid) ? ' [' + d.sid + ']' : ''));

  (d.removedFiles || []).forEach(function (id) { trashInFolder_(id, folder); });
  var files = d.files || [];
  delete d.files;
  files.forEach(function (f, i) {
    var blob = Utilities.newBlob(Utilities.base64Decode(f.data), f.type || 'application/octet-stream',
      (SLOT_FILE[f.field] || f.field || 'Doklad') + ' ' + (i + 1) + ' - ' + f.name);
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
