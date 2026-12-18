# screen-nightcap

The nightcap for [screen-caffeine](https://github.com/kent010341/screen-caffeine). screen-caffeine keeps the screen awake with the Screen Wake Lock API; screen-nightcap is a small local server that tells it to stop. When a local job finishes it calls `POST /done`, the server pushes the event to the page over SSE, and the page releases its wake lock so the screen can sleep again.

It binds `127.0.0.1` only and has no dependencies (Node 22+).

```
local job --POST /done--> screen-nightcap --SSE--> screen-caffeine --> release wake lock
```

The server also serves the screen-caffeine files, so the page and the API share one origin: no CORS, no mixed content, no Private Network Access prompts. Listening for the signal is opt-in on the screen-caffeine side; without it the page behaves as before.

## Running

```sh
node server.mjs                                  # reads config.json next to server.mjs
node server.mjs --static ../screen-caffeine      # serve screen-caffeine from a local clone
node server.mjs --config my.json --port 9000
```

Then open http://127.0.0.1:8787/ instead of the hosted screen-caffeine page.

If the port is already in use, the server prints an error and exits with code 1.

## Config file `config.json`

```json
{
  "port": 8787,
  "static": null,
  "heartbeatMs": 20000,
  "retryMs": 2000,
  "paths": {
    "events": "/events",
    "status": "/status",
    "done": "/done",
    "reset": "/reset",
    "testPage": "/_test"
  }
}
```

- By default the server reads `config.json` from the directory of `server.mjs`; use `--config <path>` to pick another file. If the file does not exist, all defaults apply. `paths` may list only the entries you want to change.
- A relative `static` path is resolved against the config file's directory.
- `--port` and `--static` on the command line override the config file.
- The server refuses to start on invalid JSON, a path that does not start with `/`, duplicate paths, or an unknown key under `paths`.

## API (default paths)

| Method | Path | Description |
|---|---|---|
| GET | `/events[?job=]` | SSE. Sends the current state on connect, then pushes changes; sends `: ping` every `heartbeatMs` |
| GET | `/status[?job=]` | `{"done": bool}`, for the polling fallback |
| POST | `/done[?id=]` | Sets done=true and broadcasts; returns 204 |
| POST | `/reset[?id=]` | Sets done=false and broadcasts; returns 204 |
| GET | `/_test` | Built-in SSE test page (no wake lock) |
| GET | anything else | Files from `static` when set; otherwise `/` is the test page and everything else is 404 |

SSE events:

- `event: status`, `data: {"done":false}`: the initial state, or sent after a reset.
- `event: done`, `data: {"done":true}`: the job finished. If the job is already done when a client connects, this is the first event it gets.

The `job` and `id` parameters are interchangeable; when omitted the job is `default`. The done flag lives in memory only and is cleared when the server restarts.

## From the local job

```sh
curl -X POST http://127.0.0.1:8787/done
curl -X POST "http://127.0.0.1:8787/done?id=build"   # a specific job
```

## Security

- Binds `127.0.0.1` only.
- The Host header must be `127.0.0.1:PORT` or `localhost:PORT`, otherwise the server returns 403 (DNS rebinding protection).
- Static files: the path is decoded, then resolved and realpath'd, and must still be inside the root. `..`, `%2e%2e`, `%5c` and symlinks cannot reach files outside it. Directories are not listed.

## Tests

```sh
node test/smoke.mjs
```

## License

MIT
