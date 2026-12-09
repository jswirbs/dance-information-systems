# Discogs dumps

Monthly dumps are CC0 metadata from [data.discogs.com](https://data.discogs.com/). Put the three gzip files for one month in this folder. The ingest script picks the newest date it finds. It streams the gzip and does not unzip a second copy onto disk.

The directory listing shows paths like `/data/2026/discogs_20261201_artists.xml.gz`. Requesting that path returns the HTML index, not the file. Download with the `download` query:

```bash
cd data
curl -fL -o discogs_20261201_CHECKSUM.txt "https://data.discogs.com/?download=data%2F2026%2Fdiscogs_20261201_CHECKSUM.txt"
curl -fL -o discogs_20261201_artists.xml.gz "https://data.discogs.com/?download=data%2F2026%2Fdiscogs_20261201_artists.xml.gz"
curl -fL -o discogs_20261201_labels.xml.gz "https://data.discogs.com/?download=data%2F2026%2Fdiscogs_20261201_labels.xml.gz"
curl -fL -o discogs_20261201_releases.xml.gz "https://data.discogs.com/?download=data%2F2026%2Fdiscogs_20261201_releases.xml.gz"
grep -v _masters.xml.gz discogs_20261201_CHECKSUM.txt | sed 's/ /  /' | shasum -a 256 -c -
```

Replace `20261201` and `2026` with the month you want. The newest month is listed at <https://data.discogs.com/?prefix=data/2026/>. A file of a few kilobytes is the index page, not the dump. The checksum file also lists the masters dump, which this project does not download.

Then, from the repo root:

```bash
pnpm ingest --data data
```

That replaces the local graph. `config/styles.txt` and `config/seed-labels.txt` decide which releases are stored. Artists and labels are loaded from their own dumps so aliases and sublabels exist even before a release mentions them.

The dump has no image element. Image URLs are filled later from the Discogs API as entities are opened, using `DISCOGS_KEY` and `DISCOGS_SECRET` in `.env`. They are kept until the next ingest, or until a stored URL fails. Nothing walks the catalog ahead of time.
