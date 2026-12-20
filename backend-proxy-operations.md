# Python relay privacy and rate-limit boundary

Application access logs contain only a fixed route group and HTTP status. They
do not include request lines, addresses, query strings, tile coordinates,
upstream error details or exception text. The standard socket-error logger
likewise emits a fixed event only. This does not configure or verify the logs
retained by any external ingress, CDN, runtime or upstream provider.

Rate groups (API/tile) use the actual TCP peer. All forwarding headers are
ignored. On a reverse proxy, multiple visitors may share that peer and hit a
shared limit (90 API or 600 tile requests per 10 seconds per address). The
same can happen for visitors sharing a NAT. Local throttling returns HTTP
429 with seconds until the bucket can reopen; an aircraft-provider 429 keeps
its existing validated Retry-After behavior and does not trigger fallback.
No trusted-proxy mode is enabled or provided: enabling one later requires an
operator verify an exact proxy/ingress allowlist or private peer, exclusive
origin reachability, and ingress stripping and overwriting client-supplied
identity headers. Do not trust forwarded headers or raise limits to fix
shared ingress without proving that boundary.

The Python in-process relay cache has independent per-route LRU byte and
entry budgets; existing endpoint TTLs are used. Only 200 relay payloads are
cached. The entry accounting is a bound on cache-accounted payload and
metadata, not proof of RSS or upstream cost. Same-origin 200 aircraft relay
responses include X-Flight-Aircraft-Source with one of two supported source
names; non-200 or other routes do not emit it. The header describes this
relay response, not freshness of individual aircraft observations.

## v17 resource and probes contract

The Python relay retains its in-flight attempt cap. It also reserves up to
32 MiB aggregate against response staging/copy allowances, independent of the
LRU budgets. Successful response payload bytes stay charged through handling
and writing the response. This is accounting for newly buffered upstream
bodies, not a process memory or worker measurement; cache hits, Python and
transport overhead, parser allocations, and upstream DNS are separate.
At peak, at most three 4 MiB aircraft acquisitions reserve their worst-case
allowances concurrently (each reserves staging plus a copy). Other routes
have smaller limits tied to expected data shape, not measured production
outputs. Active-body pressure returns 429 with Retry-After; the existing
aircraft provider 429 forwarding and no-fallback rule still apply.

A 20-second monotonic budget is shared across relay legs, including fallback.
The connected HTTPS socket watchdog bounds header/body I/O, and body reads
check elapsed time before and after each bounded read. urllib's blocking
system DNS lookup is not forcibly cancellable; if DNS stalls, a worker may
remain blocked until it returns. No request starts a new provider attempt once
the relay budget is exhausted, and downstream client write time is not
covered by this upstream deadline. HTTPS redirects cannot change origin.

/healthz remains shallow. /readyz checks that the fixed local app-shell
assets are readable, nonempty, and bounded; the returned tag identifies those
bytes, not repository version, weather status or upstream availability.
Recognized API and tile HEAD requests return 204/no-store without fetching
or consuming peer rate allowance; they do not establish data availability.
Static HEAD retains local shell cache metadata.
