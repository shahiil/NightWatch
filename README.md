DGP1.eyJ2IjoxLCJyIjoiMjMyMTYwIiwibiI6IlNoYWhpaWwgU2hldCIsInMiOjE3OTcyMjczNDA5NDQsImEiOnsiYTEiOiIyNzIzNDkiLCJhMiI6IjY2NDgxLjg2IiwiYTMiOiIyMyIsImE0IjoiNDIuMjEiLCJhNSI6Ik1IMzMyMi0yLE1INTE5Ni0zLE1INjA1Ny0yLE1INjU3MS0zIiwiYTYiOiI2NjQ4OC4zMiIsImE3IjoiMTkifSwidCI6eyJhMSI6WzcxNjg4NjgsNzE2ODg2OF0sImEyIjpbNzE4ODk2OCw3MTg4OTY4XSwiYTMiOls3MTk1OTQyLDcxOTU5NDJdLCJhNCI6WzcyMDIwOTEsNzIwMjA5MV0sImE1IjpbNzIxMjA3OSw3MjEyMDc5XSwiYTYiOls3MjE5NzQ1LDcyMTk3NDVdLCJhNyI6WzcyMjU3OTgsNzIyNTc5OF19LCJjciI6MzkxNDI0NiwiZyI6NzI0MDg4OH0.nhe2c0

# NightWatch

NightWatch processes a 48-hour feed and writes A1 through A5 to output/answers.json. See output/profile.json for site incidents, matching maintenance tickets, sleeping-cell evidence and data quality metrics.

## Run locally

Use Python 3.11. The sample KPI, cell inventory, maintenance, and late-feed CSVs are in data/. Replace them with your own feed as needed. These sample files are committed for the public demo; do not commit real network data unless it is approved for release.

    python -m pip install -r requirements.txt
    python main.py process --workers 4
    python main.py serve

Open http://127.0.0.1:8000/ for the functional preview or /docs for the FastAPI endpoints. Stop the local server with Ctrl+C. Run tests with python -m unittest discover -v. Reprocess in a separate terminal and refresh the preview to load the new snapshot.

## Deploy on Render

The repository includes a Render Blueprint in render.yaml. In Render, choose **New → Blueprint**, connect this GitHub repository, and apply the Blueprint. It installs requirements, processes the sample dataset with one worker, and starts Uvicorn on Render's assigned public port. The sample data is committed under data/ so the build works without a separate upload.

The free web service may spin down when idle and its filesystem is temporary. NightWatch rebuilds its SQLite snapshot on each start, so no persistent disk is needed for the demo; generated history and revision files do not survive restarts. Upgrade the service if it needs to stay available without cold starts.

## Investigate a shift

The UTC replay begins at midnight. One step advances five minutes, with one step per second at 1×. Drag the slider, choose an incident, or click a cell on the Canvas map. A planned incident shows its maintenance ticket. The cell investigation compares both days and shows same-site traffic, user counts, availability, resets and coverage. Missing values break the plot. Download the Markdown handover from /api/handover.

The replay payload is prepared once during processing. Gaps count missing active slots in the assessment's 48-hour window starting at midnight UTC on the first observed date. Retired slots are separate. Availability divides available seconds by possible seconds for observed active readings only. Out-of-order rows have timestamps earlier than the latest timestamp already seen anywhere in the raw stream. Arrival delay in wall-clock time is unknown. Vendor scale flags use observed ranges and are heuristics. Invalid cleaned availability stops publication and appears in failure history. The history panel reads the 100 latest events from output/history.db, including retries and failed runs.

The simulator applies the same rules to candidate intervals from the stored clean readings and compares A3 and A5 without changing the snapshot. Ingestion settings require a separate CLI run. The traffic selector can exclude reset intervals or the first reading after each telemetry gap from the simulated traffic total. Detection already excludes those deltas from sleeping evidence. These exploratory choices do not change official results or write to the snapshot.

The default run builds output/nightwatch.db and exports two JSON files. Use --data PATH to select another input folder.

## Analytics and investigation

Use the global search for a baseline incident ID (INC-001), cell, site or maintenance ticket. Search returns up to ten matches. Selecting an incident opens its original down spans, overlap with earlier coverage, merged duration and available maintenance checks. A reset shows the two actual counter readings and links to that cell and slot.

Time display switches between UTC and IST while keeping the same replay instant. The two day totals and hourly buckets use UTC boundaries, so an hour can start at half past the displayed IST hour. Traffic is in decimal GB. Hours with no telemetry are unknown. A vendor or cluster mean uses nonempty PRB readings and availability uses the observed readings in that group.

Coverage is the share of expected active slots with a reading. The healthy percentage is the share of observed active slots that were available and outside flagged sleeping windows. It treats a partially available cell as available under R4. This derived measure is separate from availability based on seconds. Dataset consistency checks reconcile totals, incident spans, maintenance coverage and reset deltas.

The PDF handover and CSV files use UTC. The original incident list uses INC identifiers and the revised list uses REV identifiers. The exports include answers, full analytics JSON, original and revised incidents, sleeping windows, hourly totals and reset evidence. Visit /api/analytics for the cached metrics and /api/export/handover.pdf for the printable report. A revision is only shown if it belongs to the current snapshot.

## Collector backfill and three-slot incidents

Place kpi_late.csv in the project root or data/. A normal default process run applies it after building the baseline. For an existing snapshot run the following command on its own.

    python main.py change --late kpi_late.csv

The change command reads the late file, indexed histories of touched cells and saved down candidates. It never opens kpi_5min.csv. Highest ingest_seq wins per cell and slot. The corrected cell history replaces its contribution to total traffic, including the next counter delta and resets. All cells use a three-slot minimum before site merging and maintenance classification. Reapplying the file starts from the same immutable baseline.

The replay, simulator and profile.json describe A1–A5. The combined output/answers.json adds A6 and A7. See output/change.json for the revised incident list and patch counts. Use --late explicitly with custom data directories.

### Independent cross-check

    python verify.py --late kpi_late.csv

This optional command checks the late file digest and snapshot version, reproduces both traffic totals and site incident lists with SQLite window functions, and compares them to the saved answers. It scans the local SQLite readings and uses temporary SQL tables. The incremental change command remains independent. A failure exits with a nonzero status. The verifier checks agreement between the saved original answers and the combined output. It does not independently identify sleeping cells or verify the assessment receipt.

## Rules and comparison runs

Edit config.json or pass a separate file. Command-line worker and batch-size options override JSON. Rules cover the lateness window in minutes, minimum down and sleeping durations in five-minute intervals, the minimum prior-day traffic per interval in bytes and the number of worker retries. The assessment defaults are in config.json. Keep a different output directory for experiments.

    python main.py process --config config.json --output output/baseline-run
    python main.py process --config config.json --workers 1 --output output/single-run

## SQLite and failure recovery

Workers insert cleaned readings into private temporary SQLite databases. The parent merges these into a fresh database, creates indexes by cell and by time, verifies unique keys, counts, byte totals and reset totals, then runs SQLite quick_check. Allow space for the previous database, the new build, temporary shards and index construction.

Use short read-only connections to output/nightwatch.db. The snapshot table holds the complete report, applied rules and retry count. The timeline table holds precomputed five-minute network summaries. The readings table stores UTC ISO timestamps, counters, traffic deltas, PRB percentages, availability and call metrics. The cells, maintenance, incidents and sleeping tables support drill-downs. Maintenance times retain IST. One cell may have multiple sleeping windows.

A worker disconnect triggers a full replay from the start in a fresh temporary folder. The default is one retry. Invalid inputs fail without retry. A failed build leaves the previous database in place. A long-lived reader on Windows can block file replacement beyond the half-second retry window. Database and JSON exports publish separately, so the database is authoritative if a JSON export fails. The worker_timeout_seconds setting defaults to 30 seconds per blocked pipe send, receive or exit. A stall cancels that attempt and uses the same full replay recovery. There is no checkpoint resume.

Inventory, vendor, timestamp, maintenance and KPI checks reject malformed inputs. The inputs table stores SHA-256 digests of the three files. KPI bytes are hashed during the streaming read. change.json records the late file digest separately. The /api/change route hides a revision if its source snapshot has been replaced. The handover labels the baseline and revised totals separately.


## How it works

One reader routes all cells of each site to a single worker. Each worker starts processing as batches arrive. The default is 2,048 rows per worker. Full pipes block the reader, bounding the input backlog. Workers write only cleaned rows to temporary storage. The standard header and unquoted rows allow routing by cell ID before parsing the other fields. Quoted rows or reordered headers use Python's CSV parser.

Each worker keeps at most two hours of timestamp buckets plus the current interval. The highest numeric ingest_seq wins per cell and timestamp. Rows exactly two hours late can still replace an earlier reading. Older arrivals fail the run.

Workers flush in time order. Each cell starts with zero traffic. Subsequent readings contribute the counter difference or the current value after a reset. Results are summed as integer bytes before conversion to GB.

Only 64 parsed timestamps are cached per process. Sleeping-cell comparisons use at most 288 time slots per cell. Output lists can grow with the number of detected events. If analysis fails, the previous report stays available. JSON files are replaced atomically one at a time. Use the database snapshot for the console.

## Dictionary audit

The dictionary reverses the BRAVO and CHARLIE PRB units. Of 107,977 nonempty clean BRAVO readings, 107,738 exceed 1 and the maximum is 99.5. All 49,450 nonempty CHARLIE readings are at most 0.995. ALPHA peaks at 99.5. Convert only CHARLIE ratios to percentages when computing A4.

## Detection rules

Two or more adjacent five-minute intervals with zero available seconds form a cell outage. Missing intervals break a run. At each site, overlapping outages merge. The end is exclusive, so adjacent outages remain separate. A single approved window must cover the entire merged event. Maintenance times are converted from IST to UTC.

Mean PRB excludes empty readings and includes zero. The pipeline uses decimal arithmetic and rounds the final result to two places.

For A5, we flag at least six consecutive fully available intervals with no connected users and no counter increase. Each matching interval a day earlier must have carried at least 10 MB at full availability. This threshold separates the observed multi-GB events from recurring quiet periods. A gap or counter reset makes the corresponding delta unsuitable for comparison. A cell can have several evidence windows but appears once in A5. Detection stops at decommissioning. One prior day provides limited evidence, and this conservative rule can miss short or low-traffic events.

## Database and HTTP performance

Workers batch 512 SQLite inserts and build the replay states while cleaning each cell. Only the disposable worker files skip journaling and synchronous writes. The staged snapshot retains SQLite durability settings, verification and atomic publication. The time index includes cell ID so timeline aggregation retains a consistent order.

The candidates table stores down slots with baseline zero, and fully available zero-traffic slots with zero connected users and a positive, comparable prior-day baseline. This retains all qualifying possibilities for the simulator's positive thresholds, including isolated slots. Gaps still break runs. Rebuild the snapshot to enable this shortcut. Older databases fall back to a full scan.

The API caches serialized replay data and up to 16 cell responses per process. Keys include file identity, modification time and size. Changed snapshots invalidate lookups. A matching If-None-Match header allows a private 304 response. History stays uncached.

Run python benchmark_api.py against a running local server. The measured medians include gzip and HTTP transfer over loopback with an open connection. GET measurements use 20 requests and simulation uses three. The replay cache is warmed and no conditional headers are sent. These are local timings, not browser rendering times.

| Request | Earlier ms | Optimized ms |
|---|---:|---:|
| Replay | 65.26 | 6.97 |
| Distinct cell lookups | 69.62 | 25.44 |
| Repeated cell lookup | 71.14 | 6.48 |
| Default simulation | 1389.43 | 14.83 |

## Clean environment benchmark through A7

A fresh Python 3.11 virtual environment passed pip check and all 28 tests. A full build reproduced all seven saved answers. Three timed runs per setting included validation, database creation, analytics, quality checks, replay and the late collector revision. Throughput divides the original 277,797 feed rows by total elapsed time. The 88 late rows are included in elapsed time only. The benchmark compares the original profile to its reference. Run verify.py separately for the revised results.

    python benchmark.py --workers 1 4 --repeat 3 --reference output/profile.json --extra --late "D:\Personal Projects\NightWatch\kpi_late.csv"

Replace the final argument with the absolute late file path on the benchmark machine.

| Workers | Median seconds | Rows/s | Sampled peak RSS MiB |
|---|---:|---:|---:|
| 1 | 8.228 | 33,762 | 99.1 |
| 4 | 6.058 | 45,855 | 179.4 |

## Earlier benchmark including SQLite, quality checks and replay

Three runs per setting on 277,797 input rows, including process startup, database construction, indexes, validation and JSON exports. All six reports matched the pre-storage reference. Other local activity varied during measurement.

| Workers | Median seconds | Rows/s | Sampled peak RSS MiB |
|---|---:|---:|---:|
| 1 | 7.826 | 35,495 | 95.0 |
| 4 | 5.233 | 53,088 | 175.9 |

These timings cover the original feed including validation, hashing and replay creation. The change command is separate. Benchmark summaries persist in output/history.db and appear under Pipeline and recovery history. Each entry includes sampled CPU seconds, core equivalents (CPU seconds divided by elapsed time), peak RSS and the feed fingerprint. Short-lived tasks can fall between samples. All input hashes and the complete analytical report must match across repetitions.

## Earlier measurements through A5 without database writes

Local Windows laptop, i5-1135G7, Python 3.11.6, 277,797 input rows. Medians of three fresh CLI runs per configuration, including startup, reading, detection and output. Peak RSS is sampled across the process tree about every 50 ms, so shared pages can be counted twice and brief peaks missed. Runs were sequential and timings vary with system load. All reports matched the baseline in full.

| Pipeline | Workers | Seconds | Rows/s | Peak RSS MiB |
|---|---:|---:|---:|---:|
| Temporary CSV partitions (41bbb94) | 1 | 10.728 | 25,896 | 87.5 |
| Temporary CSV partitions | 4 | 6.444 | 43,107 | 143.7 |
| Parsed rows via pipes, batches of 512 | 4 | 3.420 | 81,236 | 137.9 |
| Direct lines via pipes, batches of 2,048 | 1 | 4.226 | 65,731 | 81.0 |
| Direct lines via pipes, batches of 2,048 | 4 | 2.432 | 114,245 | 139.3 |

In the initial direct-line sweep at 512 rows per batch, 1, 2, 4, 6 and 8 workers took 4.361, 3.513, 3.122, 3.666 and 3.820 seconds respectively. With four workers, batches of 128, 512 and 2,048 took 3.513, 3.122 and 2.956 seconds. The final table uses a separate repeat of the selected settings. Use smaller batches if time to first result matters more than throughput.

The benchmark alone requires psutil. It runs in temporary output folders and checks every parsed JSON report against the first run or a supplied reference.

    python -m pip install psutil
    python benchmark.py --workers 1 4 --repeat 3
    python benchmark.py --workers 2 4 6 8 --reference output/profile.json --extra --batch-size 512

## Scope and remaining work

Recovery replays the entire feed after a failed worker. Checkpoint resume and a separate Rust implementation were left out to keep the local build simple. The assessment receipt and final visual design remain pending.
