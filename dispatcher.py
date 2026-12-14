"""One reader routes each site to a dedicated process via bounded OS pipes."""
import csv
from pipeline import interval
from itertools import chain
from multiprocessing import get_context
from traceback import format_exc

FIELDS = "ingest_seq ts cell_id dl_bytes_total prb_util rrc_conn drop_calls call_attempts avail_sec".split()


def receive_batches(batches):
    for batch in batches:
        for record in batch:
            values = record.split(",") if isinstance(record, str) else record
            if len(values) != len(FIELDS):
                raise ValueError(f"Expected {len(FIELDS)} KPI fields, got {len(values)}")
            yield dict(zip(FIELDS, values))


def routed_records(stream, header):
    # Standard feed: find the third field and send the intact line as one string.
    # Use the CSV parser for quoted or reordered records, including embedded newlines.
    order = [header.index(name) for name in FIELDS] if header != FIELDS else None
    for line in stream:
        line = line.rstrip("\r\n")
        if not line:
            continue
        if not order and '"' not in line:
            prefix = line.split(",", 3)
            if len(prefix) < 4:
                raise ValueError("Missing KPI columns")
            yield prefix[2], line
        else:
            values = next(csv.reader(chain([line + "\n"], stream), strict=True))
            if len(values) != len(header):
                raise ValueError("Invalid KPI column count")
            if order:
                values = [values[index] for index in order]
            yield values[2], values


def worker(pipe, analyse, cells, index):
    with pipe:
        batches = iter(pipe.recv, None)
        try:
            result = analyse(receive_batches(batches), cells, index)
        except Exception:
            # Consume pending input before replying so neither end blocks on a send.
            error = format_exc()
            for _ in batches:
                pass
            pipe.send((None, error))
        else:
            pipe.send((result, None))


def dispatch(path, cells, workers, batch_size, analyse):
    if workers < 1 or batch_size < 1:
        raise ValueError("Workers and batch size must be positive")
    sites = sorted({c["site_id"] for c in cells.values()})
    owners = {site: i % workers for i, site in enumerate(sites)}
    routes = {key: owners[cell["site_id"]] for key, cell in cells.items()}
    batches = [[] for _ in range(workers)]
    # Spawn prevents children inheriting unrelated pipe ends on Unix.
    ctx = get_context("spawn")
    pipes, processes = [], []
    count = late = 0
    latest = None
    try:
        for i in range(workers):
            parent, child = ctx.Pipe()
            pipes.append(parent)
            process = ctx.Process(target=worker, args=(child, analyse, cells, i))
            with child:
                process.start()
            processes.append(process)

        with path.open(encoding="utf-8-sig", newline="") as stream:
            reader = csv.reader(stream)
            header = next(reader, [])
            if sorted(header) != sorted(FIELDS):
                raise ValueError(f"Unexpected KPI columns: {header}")
            for cell, values in routed_records(stream, header):
                timestamp = interval(values.split(",", 2)[1] if isinstance(values, str) else values[1])
                if latest is None or timestamp > latest:
                    latest = timestamp
                elif timestamp < latest:
                    late += 1
                i = routes[cell]
                batch = batches[i]
                batch.append(values)
                count += 1
                if len(batch) == batch_size:
                    pipes[i].send(batch)
                    batch.clear()
        for pipe, batch in zip(pipes, batches):
            if batch:
                pipe.send(batch)
            pipe.send(None)
        results = []
        for pipe in pipes:
            result, error = pipe.recv()
            if error:
                raise RuntimeError(error)
            results.append(result)
        for process in processes:
            process.join()
            if process.exitcode:
                raise ChildProcessError(f"Worker exited with code {process.exitcode}")
        return count, results, late
    finally:
        for pipe in pipes:
            pipe.close()
        for process in processes:
            if process.is_alive():
                process.terminate()
            process.join()
