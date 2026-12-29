# metrofun-zones

Tel Aviv's parking and riding zones for shared bikes, rebuilt every day from the city's open data and served as versioned files.

- **Live:** `https://eytansabag.github.io/metrofun-zones/v1/manifest.json`
- **Checked:** three times a day, at about 02:47, 06:17 and 12:47 Israel time (an hour later in summer).
- **Published:** only when the city changed something and every check passed. Otherwise the last good version stays live.

## Files

| Path | What it is |
|---|---|
| `v1/manifest.json` | The pointer. Read this first: the current `version`, the city's import date, and each file's size and sha256 |
| `v1/<version>/tlv-zones.json` | Zones for drawing a map: merged, cleaned, simplified to about 1 m |
| `v1/<version>/tlv-pads.json` | Parking pads for drawing a map: nearby parking spots grouped, one pin each |
| `v1/<version>/tlv-zone-points.json` | Where each zone's badge and label sit |
| `v1/<version>/tlv-enforcement.json` | For a server that decides where a ride may end (below) |
| `v1/<version>/manifest.json` | The full build report, with every check |
| `v1/versions.json`, `v1/status.json` | The last 30 versions, and the result of the last run |

A version's files never change. Read the pointer, and download a version only when its number is new.

## The enforcement file

The map groups about 900 parking spots into about 600 pins. A server must not check against those pins, or it would refuse a rider parked at a real spot. `tlv-enforcement.json` is the same city pull, under the same `version`, as GeoJSON features with one polygon each:

| `type` | Fields | Meaning |
|---|---|---|
| `Station` (point) | `uniqueId`, `padId`, `addressHe` | One city parking spot. `padId` is the pin the map shows for it |
| `ParkingLimit` | `uniqueId`, `part`, `scope` | A ride may end here only at a station. `area` is a district, `spot` a small shape such as a bus stop |
| `RidingRestriction` | `uniqueId`, `part`, `noElectricBikes`, `speedLimit` | `noElectricBikes: true`, or `speedLimit: 15` |
| `CityLimits` | `uniqueId`, `part` | The city boundary |

Zones are as the city published them: never merged, simplified or clipped. A polygon can have a hole (one no-riding zone did on 24 Dec 2026), so test the inner rings too. `uniqueId` is the city's own id, so use it as the key. The feature `id` (`uniqueId/part`) is unique for zones.

## Every city: `v2/`

Three fixed addresses, replaced only when something changed. `v1/` stays as it is.

| Path | What it is |
|---|---|
| `v2/enforcement.json` | For a server. The same features as `tlv-enforcement.json`, for every city that publishes its own data, each with its `city`. The first line holds `version`, `count`, `cities` and `counts` per city and type |
| `v2/cities.json` | For a map. Per city: `rule` (`dockless-outside-limits` or `stations-only`), outline, zones, grouped pins and `source` |
| `v2/manifest.json` | `version`, the size and sha256 of both files, and per city `state`, `asOf`, counts and problems |

How a server should read `v2/enforcement.json`, once a day:

1. If `version` is the one already loaded, stop.
2. If the download is not valid JSON, or `features` does not hold exactly `count` items, stop and keep what is there.
3. Compare `counts` with what the last import loaded. If any type in a city falls by more than 15%, stop and keep what is there.
4. Mark every zone and station this import creates with its city. Later runs replace, by feature `id`, only zones marked with a city in `cities`. A zone that merely crosses into the city is not that city's zone.
5. Add or update stations by `uniqueId`. Switch off only stations this import added earlier that are no longer in the file. Never touch a station a person added.
6. A polygon can have holes: read every ring.
7. The first time, do a dry run: write what would be added, changed and switched off, and have a person check it.

`source: city-gis` means the city's own data. `source: server` means the city has no data feed yet, so the list is Metrofun's own. Each city stands alone: when one source fails or loses more than 15% of its list, that city keeps its last good part (`kept-last-good`) and the rest still update.

## How it runs

`.github/workflows/zones.yml` runs `tools/run.mjs`: it fetches the city's layers by name, builds, checks, and publishes to the `gh-pages` branch. If the city's server fails it retries for about 12 minutes. A failed check opens an issue here, and the next good run closes it.

If the city really changes a layer by more than 25%, the run stops on purpose. Check the change, then run the workflow by hand with `accept_counts`.

`pipeline/` is a copy. Change it in its source, then run `npm --prefix tools ci && node tools/sync-from-source.mjs <app repo>`. A copy edited here refuses to run.

Zone data: Tel Aviv-Yafo Municipality (open data), provided as is.
