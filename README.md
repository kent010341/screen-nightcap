# screen-nightcap

A small local server that lets a local job tell a web page "done". The job calls `POST /done`; every page subscribed to `/events` gets the event over SSE and can react, for example by releasing a screen wake lock so the screen can sleep again.

It binds `127.0.0.1` only and has no dependencies (Node 22+).

```
local job --POST /done--> screen-nightcap --SSE--> web page --> react (e.g. release wake lock)
```

It can also serve the page's own files (`--static`), so the page and the API share one origin: no CORS, no mixed content, no Private Network Access prompts. A page hosted elsewhere can still connect if its origin is in `allowedOrigins`. Browsers treat `http://localhost` and `http://127.0.0.1` as secure, so an HTTPS page may reach them, but Chrome may ask the user for local network access first.

## Running

```sh
node server.mjs                        # reads config.json next to server.mjs
node server.mjs --static ./my-page     # also serve a page's files from a directory
node server.mjs --config my.json --port 9000
```

If the port is already in use, the server prints an error and exits with code 1.

## Config file `config.json`

```json
{
  "port": 8787,
  "static": null,
  "heartbeatMs": 20000,
  "retryMs": 2000,
  "allowedOrigins": [],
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
- `allowedOrigins` lists other origins whose pages may read `/events` and `/status`, for example a page on GitHub Pages: `["https://example.github.io"]`. Each entry is `scheme://host[:port]` with no path or trailing slash. Those responses get `Access-Control-Allow-Origin`, and preflights also get `Access-Control-Allow-Private-Network: true`. Empty means same-origin only.
- The server refuses to start on invalid JSON, a path that does not start with `/`, duplicate paths, or an unknown key under `paths`.

## API (default paths)

| Method | Path | Description |
|---|---|---|
| GET | `/events[?job=]` | SSE. Sends the current state on connect, then pushes changes; sends `: ping` every `heartbeatMs` |
| GET | `/status[?job=]` | `{"done": false}` or `{"done": true, "at": <ms>}`, for the polling fallback |
| POST | `/done[?id=]` | Sets done=true with a new `at` and broadcasts; returns 204 |
| POST | `/reset[?id=]` | Sets done=false and broadcasts; returns 204 |
| GET | `/_test` | Built-in SSE test page (no wake lock) |
| GET | anything else | Files from `static` when set; otherwise `/` is the test page and everything else is 404 |

SSE events:

- `event: status`, `data: {"done":false}`: the initial state, or sent after a reset.
- `event: done`, `data: {"done":true,"at":1765000000000}`: the job finished. If the job is already done when a client connects, this is the first event it gets.

`at` is the time of the latest `POST /done` in epoch milliseconds, and every `POST /done` gets a new one, even when the job is already done. Because the server replays its current state to every new connection, a client should compare `at` with when it started waiting (it runs on the same machine, so the clocks agree) and ignore older signals. Then a done state left over from an earlier job does not stop a page opened later, while a job that finished during a reconnect is still caught. No `POST /reset` is needed for that.

The `job` and `id` parameters are interchangeable; when omitted the job is `default`. The done flag lives in memory only and is cleared when the server restarts.

## From the local job

```sh
curl -X POST http://127.0.0.1:8787/done
curl -X POST "http://127.0.0.1:8787/done?id=build"   # a specific job
```

## Client example

Minimal page-side code (served by this server, so relative paths work):

```js
const es = new EventSource('/events');
const onDone = () => {
  es.close();
  // release the wake lock, update the UI, ...
};
es.addEventListener('done', onDone);
```

A `status` event with `{"done":false}` arrives first when the job is not done yet; it can be ignored. When the server is down, `EventSource` keeps retrying on its own.

[screen-caffeine](https://github.com/kent010341/screen-caffeine) is one such page: serve a local clone with `--static ../screen-caffeine` and open http://127.0.0.1:8787/.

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
