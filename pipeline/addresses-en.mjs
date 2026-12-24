export const TYPE_SUFFIX = { 'רחוב': 'St', 'שדרות': 'Blvd', 'דרך': 'Rd', 'כיכר': 'Sq', 'סמטת': 'Ln', 'סמטה': 'Ln' };

const HE_TYPE_PREFIX = [
  ['שדרות', 'שדרות'],
  ["שד'", 'שדרות'],
  ['סמטת', 'סמטת'],
  ['סמטה', 'סמטת'],
  ["סמ'", 'סמטת'],
  ['כיכר', 'כיכר'],
  ['ככר', 'כיכר'],
  ['דרך', 'דרך'],
];

const EN_TYPE_WORDS = {
  'רחוב': { lead: ['RECHOV', 'REHOV'], trail: ['ST', 'STREET', 'RECHOV', 'REHOV'] },
  'שדרות': { lead: ['SDEROT', 'SD'], trail: ['BLVD', 'BOULEVARD', 'SDEROT', 'AVE', 'AVENUE'] },
  'דרך': { lead: ['DERECH', 'DEREKH', 'DERAKH', 'DEREH'], trail: ['RD', 'ROAD', 'DERECH', 'DEREKH', 'DERAKH', 'DEREH'] },
  'כיכר': { lead: ['KIKAR', 'KIKKAR'], trail: ['SQ', 'SQUARE', 'KIKAR', 'KIKKAR'] },
  'סמטת': { lead: ['SIMTAT', 'SIMTA'], trail: ['LN', 'LANE', 'SIMTAT', 'SIMTA', 'SIM'] },
};

const HE_LETTERS = 'אבגדהוזחטיכלמנסעפצקרשת';
const letterEn = (he) => {
  const i = HE_LETTERS.indexOf(he);
  return i >= 0 && i < 26 ? String.fromCharCode(65 + i) : '';
};

const SMALL_WORDS = new Set(['and', 'of', 'the']);

const SPACED_PARTICLES = new Set(['ben', 'bat', 'bar', 'de', 'da', 'di']);

export function normaliseHe(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replace(/[\u05F3\u2018\u2019\u0060\u00B4]/g, "'")
    .replace(/''/g, '"')
    .replace(/[\u05F4\u201C\u201D\u201E]/g, '"')
    .replace(/\u05BE/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:רחוב|רח')\s+/, '');
}

const usableEn = (en) => /[A-Za-z]{2}/.test(en) && !/^UN?KNOWN$/i.test(en);

export function buildStreetIndex(primary, fallback = []) {
  const tally = (rows) => {
    const byName = new Map();
    const byCode = new Map();
    for (const r of rows) {
      const name = normaliseHe(r.t_rechov);
      const en = String(r.shem_angli ?? '').trim();
      if (!name || !usableEn(en)) continue;
      const type = normaliseHe(r.t_sug);
      const key = `${en}\u0000${type}`;
      for (const [map, k] of [[byName, name], [byCode, Number.isInteger(r.k_rechov) && r.k_rechov > 0 ? r.k_rechov : null]]) {
        if (k === null) continue;
        if (!map.has(k)) map.set(k, new Map());
        const counts = map.get(k);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const ranked = (counts) =>
      [...counts.entries()]
        .map(([key, n]) => {
          const [en, type] = key.split('\u0000');
          return { en, type, n };
        })
        .sort((a, b) => b.n - a.n || (a.en < b.en ? -1 : a.en > b.en ? 1 : 0) || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
    return {
      byName: new Map([...byName].map(([k, v]) => [k, ranked(v)])),
      byCode: new Map([...byCode].map(([k, v]) => [k, ranked(v)])),
    };
  };
  const main = tally(primary);
  const extra = tally(fallback);
  for (const [name, list] of extra.byName) if (!main.byName.has(name)) main.byName.set(name, list.map((c) => ({ ...c, fallback: true })));
  return main;
}

const capital = (part) => part.replace(/[a-z]/, (c) => c.toUpperCase());

export function titleCaseEn(raw, type = '') {
  let s = String(raw ?? '')
    .normalize('NFC')
    .replace(/[\u2018\u2019\u0060\u00B4]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/^"+|"+$/g, '')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if ((s.match(/\(/g) ?? []).length > (s.match(/\)/g) ?? []).length) s += ')';

  const words = TYPE_SUFFIX[type] && EN_TYPE_WORDS[type] ? EN_TYPE_WORDS[type] : null;
  if (words) {
    const token = (w) => w.toUpperCase().replace(/\.$/, '');
    let parts = s.split(' ');
    if (parts.length > 1 && words.lead.includes(token(parts[0]))) parts = parts.slice(1);
    if (parts.length > 1 && words.trail.includes(token(parts[parts.length - 1]))) parts = parts.slice(0, -1);
    s = parts.join(' ');
  }

  if (/[a-z]/.test(s) && /[A-Z]/.test(s)) return s;
  return s
    .toLowerCase()
    .split(' ')
    .map((word, i) => {
      if (i > 0 && SMALL_WORDS.has(word)) return word;
      const article = word.match(/^ha'(.{2,})$/);
      if (article) return `Ha${capital(article[1])}`;
      const [head, ...rest] = word.split('-');
      if (rest.length && head === 'ha') return `Ha${rest.map(capital).join('-')}`;
      if (rest.length && SPACED_PARTICLES.has(head)) return `${capital(head)} ${rest.map(capital).join('-')}`;
      return [head, ...rest].map(capital).join('-');
    })
    .join(' ');
}

export function streetNameEn(candidate, type = candidate.type) {
  const name = titleCaseEn(candidate.en, type);
  const suffix = TYPE_SUFFIX[type] ?? '';
  return suffix ? `${name} ${suffix}` : name;
}

export function parseAddressHe(address) {
  const s = normaliseHe(address);
  if (!s) return null;
  const m = s.match(/^(.+?)\s+(\d+(?:-\d+)?)\s*([\u05D0-\u05EA])?$/);
  if (!m) return { street: s, number: null };
  return { street: m[1], number: `${m[2]}${m[3] ? letterEn(m[3]) : ''}` };
}

export function isCodeStreet(addressHe) {
  const parsed = parseAddressHe(addressHe);
  return Boolean(parsed) && /^\d+$/.test(parsed.street);
}

export function streetToEnglish(streetHe, index, overrides = {}) {
  const street = normaliseHe(streetHe);
  const o = overrides[street];
  if (o && typeof o.en === 'string') return { en: o.en, how: 'override', houseNumber: o.houseNumber !== false };
  if (/^\d+$/.test(street)) {
    const list = index.byCode.get(Number(street));
    return list?.length ? { en: streetNameEn(list[0]), how: 'code', houseNumber: true } : { en: null, how: 'unnamed street (a city code, with no English)' };
  }
  const list = index.byName.get(street);
  if (list?.length) return { en: streetNameEn(list[0]), how: list[0].fallback ? 'street-names' : 'street', houseNumber: true };
  for (const [word, type] of HE_TYPE_PREFIX) {
    if (!street.startsWith(`${word} `)) continue;
    const rest = index.byName.get(street.slice(word.length + 1));
    if (!rest?.length) break;
    const pick = rest.find((c) => c.type === type) ?? rest[0];
    return { en: streetNameEn(pick, type), how: 'kind-prefix', houseNumber: true };
  }
  return { en: null, how: 'no such street in the city tables' };
}

export function addressToEnglish(addressHe, index, overrides = {}) {
  const parsed = parseAddressHe(addressHe);
  if (!parsed) return { en: null, how: 'blank' };
  const corner = parsed.street.split(' פינת ');
  if (corner.length === 2) {
    const [a, b] = corner.map((part) => streetToEnglish(part, index, overrides));
    if (a.en && b.en) return { en: `${a.en} & ${b.en}`, how: 'corner' };
    return { en: null, how: 'corner with an unknown street' };
  }
  const hit = streetToEnglish(parsed.street, index, overrides);
  if (!hit.en) return hit;
  return { en: parsed.number && hit.houseNumber ? `${parsed.number} ${hit.en}` : hit.en, how: hit.how };
}
