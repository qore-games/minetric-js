# Changelog

## 0.1.0 (2026-12-01)

- `MinetricClient`: the creators list (with its ETag), events queued and sent in batches of 500 with retries that keep
  each event's id, `flush()` / `close()`, `player()`, `claim()` (the welcome gift), `importEvents()` (history).
