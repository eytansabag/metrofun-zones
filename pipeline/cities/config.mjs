export const CITIES = [
  { id: 'tel-aviv', en: 'Tel Aviv-Yafo', he: 'תל אביב-יפו', app: 'telofun', source: 'city-gis', boundaryZone: /^City Boundary$/ },
  { id: 'ramat-gan', en: 'Ramat Gan', he: 'רמת גן', app: 'telofun', source: 'server', boundaryZone: /^RAMAT-GAN CITY$/i, minStations: 60 },
  { id: 'givatayim', en: 'Givatayim', he: 'גבעתיים', app: 'telofun', source: 'server', boundaryZone: /^Givatayim City Boundary$/i, minStations: 100, notLive: true, expectRule: 'stations-only' },
  { id: 'herzliya', en: 'Herzliya', he: 'הרצליה', app: 'telofun', source: 'server', area: 'herzliya-area.json', rule: 'stations-only', minStations: 20 },

  { id: 'raanana', en: "Ra'anana", he: 'רעננה', app: 'telofun', source: 'server', box: [34.845, 32.175, 34.905, 32.21], rule: 'stations-only', minStations: 1 },
  { id: 'jerusalem', en: 'Jerusalem', he: 'ירושלים', app: 'jerufun', source: 'server', box: [35.1, 31.7, 35.3, 31.88], rule: 'stations-only', minStations: 60 },
];

export const BORDER_M = 150;
