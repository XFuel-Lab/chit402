# chit402-proxy

Local drop-in proxy for any OpenAI-compatible provider. Agents change only their `baseURL`. The proxy forwards every call unchanged and, in the background, uploads one metadata row per chat completion attempt to Chit402.

This is a free pilot. There is no payment, no 402 handling, no stamp, and no wallet key.

Recorded by your sidecar. Reported, not a checked payment.

The package is not published on npm yet. Run it from a local packed tarball.

## Setup

1. Get a write-only sidecar key for the agent from the Chit402 book.
2. Start the proxy:

```sh
npx --offline chit402-proxy-0.1.0.tgz --upstream https://openrouter.ai/api/v1 --agent-id 123
```

Or from this directory after packing:

```sh
npm pack
npm install --offline --prefix /tmp/chit402-proxy-install ./chit402-proxy-0.1.0.tgz
/tmp/chit402-proxy-install/node_modules/.bin/chit402-proxy --upstream https://openrouter.ai/api/v1 --agent-id 123
```

On start it prints `Sidecar listening on http://127.0.0.1:8402/v1`.

3. Set the agent's `baseURL` to `http://127.0.0.1:8402/v1`.

Set `CHIT402_SIDECAR_KEY` or paste the key when prompted. The key is not accepted as a command-line flag.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--upstream <url>` | required | Fixed API base URL. HTTP is allowed for localhost, loopback and private LAN IP addresses; every other hostname needs https. Userinfo, query, and fragment are rejected. |
| `--agent-id <id>` | saved config | Book to upload to. Also `CHIT402_AGENT_ID`. Flag wins over environment, then saved config. |
| `--host <address>` | `127.0.0.1` | Listen address. |
| `--port <port>` | `8402` | Listen port. `0` picks a free port. |
| `--data-dir <path>` | `~/.chit402/proxy` | Local config, queue, and salts. |
| `--gateway <url>` | `https://api.chit402.com` | Chit402 gateway. HTTPS, except HTTP on loopback. |
| `--queue-max-mb <n>` | `50` | Pending queue cap in MiB. |
| `--allowed-host <host>` | none | Required Host value when listening on a wildcard address. Repeatable. |
| `--help` | | Show help. |
| `--version` | | Show version. |

HTTP is allowed for localhost, loopback and private LAN IP addresses; every other hostname needs https. Private LAN means RFC 1918 IPv4 ranges, IPv6 unique local addresses, and link-local addresses. A trailing-dot name such as `localhost.` is rejected. When the upstream uses HTTP, the proxy prints a one-line warning that traffic to the upstream is unencrypted.

A non-loopback listen address needs TLS or a private network in front of the proxy.

## What is recorded

Only `POST /v1/chat/completions` is recorded, with or without a query string. Other paths are forwarded without a row.

Each uploaded row contains salted digests and metadata only: sidecar id, call id, attempt index, optional idempotency key, upstream origin, path, requested model, reported model, stream flag, terminal state, HTTP status, finish reason, reported usage, optional reported cost, upstream generation id, timestamps, and content encoding when present.

Missing usage is reported as unknown. Token counts are null when the upstream omitted them. The proxy does not estimate tokens. Chit402 accepts those null counts.

Prompts, answers, salts, provider keys, and the sidecar key value inside the row are never uploaded.

## What stays local

The data directory holds `config.json`, the pending queue, the proof archive, counters, and a lock file. Request and response bodies are not stored.

Salts stay on the machine so the holder can recompute a digest later:

```
request_digest = SHA-256( "chit402.sidecar.request.v1" || 0x00 || request_salt || request_body_bytes )
response_bytes_digest = SHA-256( "chit402.sidecar.response.v1" || 0x00 || response_salt || decompressed_response_bytes )
```

The domain is the ASCII string. The salt is 32 raw bytes. Output is lowercase hex.

If the pending queue exceeds the cap, the oldest unsynced rows and their salts are dropped. The dropped-row counter stays local. The next successful sync logs how many rows were dropped since the previous successful sync.

The proof archive keeps acknowledged rows, salts, and receipt ids so a call can be proved later. It is bounded separately to 50 MB by default, oldest records first. Archive removals are not counted as dropped unsynced rows.

## Supervisor

Run the process under a supervisor such as systemd or launchd. The proxy is meant to be restarted by that supervisor, and a restart takes well under a second. On `SIGINT` or `SIGTERM` the proxy stops accepting calls, finishes or closes active work within a short bound, waits for completed rows to persist, and exits. A second termination signal during that drain releases the store lock and exits 1. If that bound expires first, unfinished rows are counted as unrecorded and the timeout is logged once. An uncaught exception or unhandled rejection logs a fixed code, stops new connections, lets in-flight calls finish for up to 2 seconds, releases the store lock, and exits 1 so the supervisor can restart it. A successful final upload is not required.

## Fail open

If Chit402 is down, slow, or refusing rows, or if local recording fails, upstream calls still proceed and the client still receives the upstream response unchanged.
