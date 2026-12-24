import * as turf from '@turf/turf';

export const byLngLat = (a, b) =>
  a.geometry.coordinates[0] - b.geometry.coordinates[0] || a.geometry.coordinates[1] - b.geometry.coordinates[1];

export function medoidOf(members) {
  const centre = turf.centroid(turf.featureCollection(members));
  return members.reduce((best, p) => (turf.distance(p, centre) < turf.distance(best, centre) ? p : best));
}

export const spreadOf = (members, medoid) => Math.max(...members.map((p) => turf.distance(p, medoid, { units: 'meters' })));

export function mergeTouchingGroups(groups, { mergeM, maxSpreadM }) {
  let gs = groups.map((members) => ({ members, medoid: medoidOf(members) }));
  const merged = [];
  for (;;) {
    let best = null;
    for (let i = 0; i < gs.length; i++) {
      for (let j = i + 1; j < gs.length; j++) {
        const d = turf.distance(gs[i].medoid, gs[j].medoid, { units: 'meters' });
        if (d > mergeM || (best && d >= best.d)) continue;
        const members = [...gs[i].members, ...gs[j].members].sort(byLngLat);
        const medoid = medoidOf(members);
        if (spreadOf(members, medoid) > maxSpreadM) continue;
        best = { i, j, d, members, medoid };
      }
    }
    if (!best) return { groups: gs, merged };
    merged.push(best.d);
    gs = [...gs.filter((_, k) => k !== best.i && k !== best.j), { members: best.members, medoid: best.medoid }];
  }
}

export function touchingPairs(pads, mergeM) {
  const out = [];
  for (let i = 0; i < pads.length; i++) {
    for (let j = i + 1; j < pads.length; j++) {
      const d = turf.distance(pads[i].geometry.coordinates, pads[j].geometry.coordinates, { units: 'meters' });
      if (d <= mergeM) out.push([pads[i].id, pads[j].id, d]);
    }
  }
  return out;
}
