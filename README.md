<!-- Assessment receipt pending -->

# NightWatch

NightWatch processes a 48-hour feed and writes A1 through A5 to output/answers.json. See output/profile.json for site incidents, matching maintenance tickets, sleeping-cell evidence and data quality metrics.

## Run locally

Use Python 3.11. This stage uses only the standard library. Place kpi_5min.csv, cells.csv and maintenance.csv in the ignored data/ directory.

    python main.py process --workers 4
    python main.py process --workers 1
    python -m unittest discover -v

Each run replaces output/answers.json and output/profile.json. Use --data PATH to select another input folder.

## How it works

The reader streams the feed once into temporary CSV partitions by site. This costs temporary disk space roughly equal to the feed size and workers start after partitioning. Each worker keeps at most two hours of timestamp buckets plus the current interval. The highest numeric ingest_seq wins per cell and timestamp. Rows exactly two hours late can still replace an earlier reading. Older arrivals fail the run.

Workers flush in time order. Each cell starts with zero traffic. Subsequent readings contribute the counter difference or the current value after a reset. Results are summed as integer bytes before conversion to GB.

## Dictionary audit

The dictionary reverses the BRAVO and CHARLIE PRB units. Of 107,977 nonempty clean BRAVO readings, 107,738 exceed 1 and the maximum is 99.5. All 49,450 nonempty CHARLIE readings are at most 0.995. ALPHA peaks at 99.5. Convert only CHARLIE ratios to percentages when computing A4.

## Detection rules

Two or more adjacent five-minute intervals with zero available seconds form a cell outage. Missing intervals break a run. At each site, overlapping outages merge. The end is exclusive, so adjacent outages remain separate. A single approved window must cover the entire merged event. Maintenance times are converted from IST to UTC.

Mean PRB excludes empty readings and includes zero. The pipeline uses decimal arithmetic and rounds the final result to two places.

For A5, we flag at least six consecutive fully available intervals with no connected users and no counter increase. Each matching interval a day earlier must have carried at least 10 MB at full availability. This threshold separates the observed multi-GB events from recurring quiet periods. A gap or counter reset makes the corresponding delta unsuitable for comparison. A cell can have several evidence windows but appears once in A5. Detection stops at decommissioning. One prior day provides limited evidence, and this conservative rule can miss short or low-traffic events.

## Measurements through A5

One local run per setting on 277,797 input rows gave 33,787 rows/s with one worker and 51,321 rows/s with four. This includes partitioning, worker startup, cleaning, analysis and JSON output. Both reports were identical.

The change request and web console are pending.
