# Gmail Checker

Browserless account checker for Gmail and any other SMTP domain. It verifies recipients directly with the destination's inbound mail exchanger — no browser, no Playwright, no Google session, no message ever sent.

Ships with:

- a worker pool with automatic proxy rotation (HTTP CONNECT, HTTPS CONNECT, SOCKS5, SOCKS4)
- a JSON API with job tracking and Server-Sent Events streaming
- a lightweight live web UI at `/`
- a CLI for batch files and pipelines
- zero npm dependencies

## How it works

For each address the checker:

1. Resolves the domain's MX records (Gmail uses `gmail-smtp-in.l.google.com` and its `alt1`–`alt4` siblings).
2. Opens an SMTP session — directly or through the assigned proxy.
3. Sends `EHLO`, `MAIL FROM`, then `RCPT TO:<address>`.
4. Reads the recipient reply, sends `QUIT` before `DATA`.

Because the session quits before `DATA`, nothing is delivered. The `RCPT TO` reply is enough to classify the mailbox.

### Status mapping

| Status | SMTP signal | Meaning |
|---|---|---|
| `LIVE` | `250`, `251`, `252`, `452 4.2.2` | Mailbox exists and accepts mail |
| `UNREGISTERED` | `550 5.1.0`, `550 5.1.1` | No such recipient |
| `DISABLED` | `552 5.2.2`, `550 5.2.1` with disabled wording | Mailbox exists but is inactive, disabled or over storage |
| `VERIFY` | `4xx`, `5.4.x`, `5.7.x` | Inconclusive after retries — throttled, greylisted or blocked by the route; re-check later or through another proxy |
| `DIE` | other permanent `5xx`, invalid syntax, domain without MX | Permanently rejected / not checkable |

The worker pool retries `VERIFY`-class replies automatically (`retries`, default 2), rotating to the next proxy each attempt. A status that remains `VERIFY` after retries is genuinely ambiguous from the current route.

## Requirements

- Node.js 18 or newer
- Outbound TCP port 25 to the destination MX

Port 25 is often blocked on cloud VPS and home ISPs. If you can reach Gmail's MX directly, no proxy is needed. If not, use SOCKS5 proxies that allow port 25 — most HTTP proxies block it.

## Quick start

```bash
cd gmail-checker
node server.js
```

Open `http://localhost:8787`. Paste addresses, optionally paste proxies, start the check.

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address (`127.0.0.1` for local-only) |
| `MAX_EMAILS` | `20000` | Max addresses per job |
| `MAX_JOBS` | `200` | Retained jobs |
| `MAX_PROXIES` | `500` | Max proxies per job |
| `HELO_DOMAIN` | `mail.example.com` | EHLO hostname |
| `MAIL_FROM_DOMAIN` | `example.com` | Domain used for the randomized `MAIL FROM` |
| `SMTP_TIMEOUT_MS` | `15000` | Default per-address timeout |

## API

### Start a job

```bash
curl -s http://localhost:8787/api/check \
  -H 'content-type: application/json' \
  -d '{
    "emails": "sundar@gmail.com\nzzq9x2v7nonexistent84@gmail.com",
    "proxies": "socks5://user:pass@127.0.0.1:1080",
    "concurrency": 8,
    "retries": 2,
    "timeout": 15000
  }'
```

```json
{ "ok": true, "jobId": "9f2c1a7b4d8e0f31", "total": 2, "proxies": 1, "invalidProxies": [] }
```

`emails` accepts a newline/comma/space separated string or an array. `proxies` is optional and accepts the same shapes.

### Poll a job

```bash
curl -s http://localhost:8787/api/job/9f2c1a7b4d8e0f31
```

```json
{
  "ok": true,
  "job": {
    "id": "9f2c1a7b4d8e0f31",
    "status": "done",
    "total": 2,
    "completed": 2,
    "counts": { "LIVE": 1, "DIE": 0, "VERIFY": 0, "DISABLED": 0, "UNREGISTERED": 1 },
    "results": [
      {
        "email": "sundar@gmail.com",
        "status": "LIVE",
        "code": 250,
        "enhanced": "2.1.5",
        "response": "250 2.1.5 OK ...",
        "transient": false,
        "ms": 214,
        "proxy": "direct"
      }
    ]
  }
}
```

### Live stream (SSE)

```bash
curl -N http://localhost:8787/api/job/9f2c1a7b4d8e0f31/stream
```

Events: `snapshot` (job + results so far), `result` (one result), `progress` (counts), `done` (final summary). The stream ends after `done`.

### Quick single check

```bash
curl -s 'http://localhost:8787/api/check?email=sundar@gmail.com'
```

Optional `proxy` and `timeout` query parameters. Returns the result synchronously.

### Other routes

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/health` | Service health and version |
| `GET` | `/api/jobs` | Recent job summaries |
| `POST` | `/api/job/:id/cancel` | Cancel a queued or running job |

## CLI

```bash
# file of addresses
node cli.js emails.txt

# inline addresses, proxies, CSV output
node cli.js -e a@gmail.com -e b@gmail.com -p proxies.txt -o results.csv

# stdin, JSON to stdout
cat emails.txt | node cli.js --json

# options
node cli.js emails.txt -c 12 -r 3 -t 20000
```

CSV columns: `email,status,code,enhanced,response,proxy,ms`. Output extension decides JSON vs CSV.

## Tests

```bash
npm test
```

The suite covers SMTP reply classification, proxy parsing and email normalization using Node's built-in test runner.

## Proxy formats

```text
host:port
host:port:user:pass
user:pass@host:port
http://host:port
http://user:pass@host:port
https://host:port
socks5://user:pass@host:port
socks4://host:port
[2001:db8::1]:1080
```

Bare `host:port` defaults to an HTTP proxy. Use the `socks5://` prefix for SOCKS5. `https://` wraps the CONNECT request in TLS to the proxy itself (self-signed certificates are accepted). Proxies are assigned round-robin across dispatched checks; retries rotate to the next proxy. With no proxies the pool runs direct.

For port-25 checking through a proxy, the proxy itself must permit outbound port 25. SOCKS5 is the safer bet.

When a proxy is used, MX hostnames are resolved locally to IPv4 and the tunnel is opened to the address. Many proxies have broken or filtered DNS, where `CONNECT host:25` hangs but `CONNECT <ip>:25` succeeds. Set `resolveLocally: false` on `probeEmail` if a proxy needs the hostname for its own routing.

## Proxy preflight (port 25)

A proxy that works on 80/443 can still refuse port 25. Test the list before running a batch:

```bash
node tools/check25.js --file proxies.txt
node tools/check25.js "socks5://user:pass@host:port"
node tools/check25.js --direct          # test the local route
node tools/check25.js --file proxies.txt --email sundar@gmail.com --json
```

Each route goes through two stages: tunnel to the MX and read the SMTP banner, then a full `RCPT` probe through the normal classifier. Output tells you whether the problem is the proxy (`BLOCK`) or Gmail (`VERIFY`, `DIE`, etc.).

```text
PROXY                          PORT25 RCPT         CODE TIME
------------------------------------------------------------------------
socks5://1.2.3.4:1080          OPEN   LIVE         250  1340ms
http://5.6.7.8:8080            BLOCK  -            -    5ms
```

Options: `-t` timeout ms, `-c` concurrency, `--json`. Exit summary separates "no port 25" from "port 25 open but Gmail throttled".

## Operational notes

- Gmail throttles by connecting IP, not by recipient. Start with 4–8 workers direct; more workers mostly buy you faster `421` replies.
- One connection per check keeps proxy rotation clean. At 4 workers and ~600–750 ms per check, expect roughly 5–8 checks/second direct.
- `MAIL FROM` is randomized per attempt to avoid sender-address throttling.
- Jobs are kept in memory. The API is stateless across restarts.
- The UI renders results incrementally; very large batches (thousands of addresses) are better consumed through the API or CLI.

## Why not the Google recovery endpoint

The recovery flow (`/v3/signin/recovery` → `MI613e`) is guarded by BotGuard. From server environments the RPC returns `rrk=46` ("browser or app may not be secure") before it ever evaluates the identifier, for existing and nonexistent accounts alike. Reproducing that path requires a full BotGuard VM, a content-bound token and a clean residential IP, and it still yields no stable status signal.

SMTP recipient verification is the actual ground truth those flows approximate: it distinguishes existing, nonexistent and disabled mailboxes without a browser, works through proxies, and scales. That is the engine shipped here.
