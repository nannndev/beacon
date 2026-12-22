# Live Monitoring

Beacon provides real-time monitoring while running requests.

## Features

- Live attempts, success, rate limited, and error counts
- Per-response status and timing
- Automatic rate limit detection (HTTP 429 or text matching)
- Response body viewer with syntax highlighting

## How it Works

When you run an endpoint (or a folder), results are streamed live to the
**Live monitor** tab of the results panel under the endpoint list. Drag the top
edge of the panel to resize it, or collapse it with the arrow on the right.

Results belong to the project they were started in. You can switch projects or
open another page during a run: the bar at the top of the window shows what is
running, with **Open** to return to it and **Stop** to end it.

## Running Several Projects at Once

Each project can have one load test or scenario in progress, and projects can run
at the same time. With more than one run active, choose **Show runs** in the top
bar to open or stop each of them, or **Stop all**.

Each project keeps its own cookies, so two projects can test the same host with
different sessions. All runs share the CPU and network of your machine: heavy
parallel load can raise the latency Beacon measures. For numbers you want to
compare, run one project at a time.

You can filter by status and view individual response bodies.

Completed load tests can be opened from **View in History**. For durable
metrics, retention, pinning, export, and two-run comparison, see
[Run History](./run-history.md).
