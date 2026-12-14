<!-- Assessment receipt pending -->

# NightWatch

The first milestone computes clean readings (A1) and downlink traffic in decimal GB (A2). It also profiles PRB units for the next stage.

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

## Initial measurements

One local run per setting on 277,797 input rows gave 27,487 rows/s with one worker and 36,113 rows/s with four. This includes partitioning, worker startup, cleaning, traffic, profiling and JSON output. Both reports were identical. These figures cover the first milestone only.

Incident classification, sleeping-cell detection, normalised mean PRB, the change request and web console are pending.
