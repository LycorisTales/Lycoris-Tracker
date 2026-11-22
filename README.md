# Lycoris Tracker

A live recruit tracker for Lycoris Tales. It reads the game's Data Feed (Settings → Game → Data Feed).

- `app/`: the tracker app. `cargo run --release -- --address HOST:PORT` in `app/`; without `--address` it looks
  for the game on this computer.
- `web/`: the tracker page and its data. A game serves it from a `tracker` folder placed beside it.
