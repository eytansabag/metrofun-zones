import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import { addressToEnglish, buildStreetIndex, isCodeStreet, normaliseHe, parseAddressHe, titleCaseEn } from '../addresses-en.mjs';

const row = (t_rechov, shem_angli, t_sug = 'רחוב', k_rechov = 1) => ({ t_rechov, shem_angli, t_sug, k_rechov });
const times = (n, r) => Array.from({ length: n }, () => r);
const PRIMARY = [
  ...times(3, row('דיזנגוף', 'MEIR DIZENGOFF', 'רחוב', 10)),
  ...times(2, row('בן יהודה', 'BEN-YEHUDA', 'רחוב', 25)),
  row('בן יהודה', 'SIMTAT BEN-YEHODA', 'סמטת', 252),
  ...times(4, row('שלוש', 'A. CHELOUSHE', 'רחוב', 152)),
  row('שלוש', 'SHELOUCHE', 'סמטת', 549),
  row('חבקוק', 'HAVAKUK', 'רחוב', 300),
  row('נורדאו', 'NORDAU', 'שדרות', 197),
  row('ההגנה', "DERECH HA'HAGANA", 'דרך', 460),
  row('1285', '', 'רחוב', 1285),
  row('3335', '3335', 'רחוב', 3335),
  row('השלושה', '', 'רחוב', 794),
  row('0', 'UKNOWN', 'רחוב', 0),
  row('רוטשילד', 'ROTHSHILD', 'שדרות', 60),
];
const FALLBACK = [row('אליאב אריה לובה', 'Eliav Arie Lova', 'מנהרה'), row('דיזנגוף', 'SOMETHING ELSE')];
const INDEX = buildStreetIndex(PRIMARY, FALLBACK);
const en = (he, overrides) => addressToEnglish(he, INDEX, overrides).en;

test('normaliseHe spells a street one way on both sides of the join', () => {
  assert.equal(normaliseHe('  רחוב   דיזנגוף '), 'דיזנגוף');
  assert.equal(normaliseHe("רח' דיזנגוף"), 'דיזנגוף');
  assert.equal(normaliseHe('כ״ג יורדי הסירה'), 'כ"ג יורדי הסירה');
  assert.equal(normaliseHe("כ''ג יורדי הסירה"), 'כ"ג יורדי הסירה');
  assert.equal(normaliseHe('המלך ג׳ורג׳'), "המלך ג'ורג'");
  assert.equal(normaliseHe('נמיר- אתרים'), 'נמיר-אתרים');
});

test('parseAddressHe finds the street, the number and its letter', () => {
  assert.deepEqual(parseAddressHe('טשרניחובסקי 59'), { street: 'טשרניחובסקי', number: '59' });
  assert.deepEqual(parseAddressHe('חבקוק 2א'), { street: 'חבקוק', number: '2A' });
  assert.deepEqual(parseAddressHe('הצוק הדרומי 1ב'), { street: 'הצוק הדרומי', number: '1B' });
  assert.deepEqual(parseAddressHe('לסקוב חיים 28'), { street: 'לסקוב חיים', number: '28' });
  assert.deepEqual(parseAddressHe('שרתון דתיים (נפרד) 4'), { street: 'שרתון דתיים (נפרד)', number: '4' });
  assert.deepEqual(parseAddressHe('הירקון 12-14'), { street: 'הירקון', number: '12-14' });
  assert.deepEqual(parseAddressHe('1285 5'), { street: '1285', number: '5' });
  assert.deepEqual(parseAddressHe('דיזנגוף'), { street: 'דיזנגוף', number: null });
  assert.equal(parseAddressHe('  '), null);
});

test('titleCaseEn tidies the city capitals', () => {
  assert.equal(titleCaseEn('HARUGEY MALKHOT'), 'Harugey Malkhot');
  assert.equal(titleCaseEn('IBN GVIROL'), 'Ibn Gvirol');
  assert.equal(titleCaseEn("GE'ULA"), "Ge'ula");
  assert.equal(titleCaseEn('BEN-YEHUDA'), 'Ben Yehuda');
  assert.equal(titleCaseEn('DE-HAAS'), 'De Haas');
  assert.equal(titleCaseEn('LEONARDO DA-VINCI'), 'Leonardo Da Vinci');
  assert.equal(titleCaseEn('HA-CARMEL'), 'HaCarmel');
  assert.equal(titleCaseEn("HA'ARBA'AH"), "HaArba'ah");
  assert.equal(titleCaseEn('HAYARKON'), 'Hayarkon');
  assert.equal(titleCaseEn('YAD-HARUTSIM'), 'Yad-Harutsim');
  assert.equal(titleCaseEn('NAMIR- ATARIM'), 'Namir-Atarim');
  assert.equal(titleCaseEn('MARZOUK AND AZAR'), 'Marzouk and Azar');
  assert.equal(titleCaseEn('A. CHELOUSHE'), 'A. Cheloushe');
  assert.equal(titleCaseEn('"SHEFA TAL"'), 'Shefa Tal');
  assert.equal(titleCaseEn('BEGIN  MENAHEM'), 'Begin Menahem');
  assert.equal(titleCaseEn('ELIAV BINYAMIN (LUBOTZKY'), 'Eliav Binyamin (Lubotzky)');
  assert.equal(titleCaseEn('levi yosef'), 'Levi Yosef');

  assert.equal(titleCaseEn('Graziani Yizhak (Ziko)'), 'Graziani Yizhak (Ziko)');
});

test('titleCaseEn drops the kind the suffix will say', () => {
  assert.equal(titleCaseEn('YEHUDIT SDEROT', 'שדרות'), 'Yehudit');
  assert.equal(titleCaseEn('Sha’ul HaMelekh Blvd', 'שדרות'), "Sha'ul HaMelekh");
  assert.equal(titleCaseEn("DERECH HA'HAGANA", 'דרך'), 'HaHagana');
  assert.equal(titleCaseEn('HATASSIM DERAKH', 'דרך'), 'Hatassim');
  assert.equal(titleCaseEn('SIMTAT NORDAU', 'סמטת'), 'Nordau');
  assert.equal(titleCaseEn('MISHMAR HAYARDEN SIM', 'סמטת'), 'Mishmar Hayarden');

  assert.equal(titleCaseEn('SDEROT', 'שדרות'), 'Sderot');
  assert.equal(titleCaseEn('YEHUDIT SDEROT', 'רחוב'), 'Yehudit Sderot');
});

test('addressToEnglish: number first, the city name, one suffix', () => {
  assert.equal(en('דיזנגוף 171'), '171 Meir Dizengoff St');
  assert.equal(en('רחוב דיזנגוף 5'), '5 Meir Dizengoff St');
  assert.equal(en('חבקוק 2א'), '2A Havakuk St');
  assert.equal(en('נורדאו 13'), '13 Nordau Blvd');
  assert.equal(en('ההגנה 4'), '4 HaHagana Rd');
  assert.equal(en('דיזנגוף'), 'Meir Dizengoff St');
});

test('the most common English wins, and the lane only when the address says lane', () => {
  assert.equal(en('בן יהודה 40'), '40 Ben Yehuda St');
  assert.equal(en('שלוש 13'), '13 A. Cheloushe St');
  assert.equal(en('סמטת שלוש 13'), '13 Shelouche Ln');
});

test('the second table fills only a name the first lacks', () => {
  assert.equal(en('אליאב אריה לובה 8'), '8 Eliav Arie Lova');
  assert.equal(en('דיזנגוף 1'), '1 Meir Dizengoff St');
});

test('a corner names both streets', () => {
  assert.equal(en('דיזנגוף פינת בן יהודה'), 'Meir Dizengoff St & Ben Yehuda St');
});

test('an unnamed street, a street with no English, or nothing: no English, and why', () => {
  assert.deepEqual(addressToEnglish('1285 5', INDEX), { en: null, how: 'unnamed street (a city code, with no English)' });
  assert.equal(en('3335 2'), null);
  assert.equal(en('השלושה 13'), null);
  assert.equal(en('0 1'), null);
  assert.equal(en('הילטון צפון 2'), null);
  assert.equal(addressToEnglish('', INDEX).how, 'blank');
});

test('isCodeStreet knows a street the city names only by its code', () => {
  assert.equal(isCodeStreet('1285 5'), true);
  assert.equal(isCodeStreet('1285 3א'), true);
  assert.equal(isCodeStreet('4870'), true);
  assert.equal(isCodeStreet('דיזנגוף 171'), false);
  assert.equal(isCodeStreet('כ"ג יורדי הסירה 24'), false);
  assert.equal(isCodeStreet('1285 פינת דיזנגוף'), false);
  assert.equal(isCodeStreet(''), false);
});

test('the override table comes first, with or without the house number', () => {
  const overrides = {
    [normaliseHe('הילטון צפון')]: { en: 'Hilton North Beach', houseNumber: false },
    [normaliseHe('רוטשילד')]: { en: 'Rothschild Blvd', houseNumber: true },
  };
  assert.equal(en('הילטון צפון 2', overrides), 'Hilton North Beach');
  assert.equal(en('רוטשילד 100', overrides), '100 Rothschild Blvd');
  assert.equal(en('רוטשילד 100'), '100 Rothshild Blvd');
});

test('the answer never depends on the order the city returns rows in', () => {
  const tie = [row('גורדון', 'GORDON'), row('גורדון', 'GORDON Y.L.'), row('גורדון', 'GORDON Y.L.'), row('גורדון', 'GORDON')];
  const a = addressToEnglish('גורדון 1', buildStreetIndex(tie)).en;
  const b = addressToEnglish('גורדון 1', buildStreetIndex([...tie].reverse())).en;
  assert.equal(a, b);
  assert.equal(a, '1 Gordon St');
});

test('address-overrides-en.json is English, explained, and keyed as the lookup spells it', () => {
  const file = JSON.parse(fs.readFileSync(new URL('../address-overrides-en.json', import.meta.url), 'utf8'));
  for (const [he, entry] of Object.entries(file.streets)) {
    assert.equal(normaliseHe(he), he, he);
    assert.match(entry.en, /^[A-Za-z][A-Za-z0-9 '().&-]*$/, he);
    assert.equal(typeof entry.houseNumber, 'boolean', he);
    assert.ok(entry.why && entry.why.length > 10, he);
  }
});
