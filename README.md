# Air Harp: play a harp in the air with your webcam

**Air Harp** is a free, open source browser instrument. Pinch your thumb and finger on both hands, pull apart to draw glowing strings of light, then pluck them with a fingertip to play music. It uses webcam hand tracking, runs fully in the browser, and needs no install, account or server.

**Live demo:** https://air-harp.surge.sh

Keywords: air harp, webcam instrument, hand tracking music, gesture music, virtual harp, browser musical instrument, MediaPipe hand tracking, Web Audio, Karplus-Strong, JavaScript.

## Features

- Draw strings between your hands. The longer the string, the lower the note.
- Pluck with a fingertip. Flick fast across a string for sparks.
- Three voices: Harp, Sitar, Bell (Karplus-Strong plucks and additive bell partials, via Web Audio).
- Scale lock and key choice, including Bhairav and Yaman scales.
- Tanpura-style drone on your key, plus echo.
- 8 second looper that replays your plucks.
- Visuals: light ribbons, shockwaves, particles and a sound-reactive aurora, drawn with canvas 2D additive glow.
- Privacy: hand tracking runs on your device. The camera feed is never uploaded.

## Run it locally

You need a browser with camera access (HTTPS or `localhost`) and Python 3 (or any static file server).

```sh
git clone https://github.com/weareprogeeks/air-harp.git
cd air-harp
./scripts/fetch-model.sh      # downloads vendor/hand_landmarker.task from Google
python3 -m http.server 8000
```

Open http://localhost:8000 and tap "Turn on camera". Do not open `index.html` as a file.

## URL options for testing

- `?demo` runs demo mode.
- `?fixture=URL` uses a video file instead of the camera.
- `?auto` skips the start tap.
- `?fixed` makes the visuals deterministic.

## Project layout

- `index.html`: page and controls
- `app.js`: hand tracking glue, string physics, audio engine, looper and rendering
- `vendor/`: MediaPipe Tasks Vision bundle and WASM (Apache-2.0)
- `scripts/fetch-model.sh`: downloads the hand landmarker model

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Good first ideas: new voices and scales, mobile performance, accessibility, tests, and a no-camera mouse or touch mode.

## License

MIT, see [LICENSE](LICENSE). Third-party components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Built by [ProGeeks](https://progeeks.in).
